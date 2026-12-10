// Every AI write is recorded as { store, uid, before, after } in portable (uid) form and saved as
// one file; undo restores it only if nothing touched those records since.
import { setWriteRecorder, addRecord, putRecord, deleteRecord, newUid, runRequest } from '../src/storage/dbCore.js';
import { SYNC_STORES } from '../src/sync/syncStores.js';
import { findByUid, toPortable, fromPortable, sameContent, refValues } from './records.mjs';

const KEEP_MS = 30 * 24 * 3600 * 1000;

export function startRecording() {
  const changes = [];
  setWriteRecorder(async ({ store, before, after }) => {
    changes.push({
      store,
      uid: (after || before).uid,
      before: before && await toPortable(store, before),
      after: after && await toPortable(store, after),
    });
  });
  return {
    stop() {
      setWriteRecorder(null);
      return changes;
    },
  };
}

export function memoryBackend() {
  const entries = new Map();
  return {
    async write(entry) { entries.set(entry.id, structuredClone(entry)); },
    async index() { return [...entries.values()].map(e => ({ key: e.id, id: e.id, time: e.time })); },
    async load(key) { return structuredClone(entries.get(key)); },
    async remove(key) { entries.delete(key); },
  };
}

const SUB = '復原紀錄';
const NAME = /^undo-(\d{4}-\d\d-\d\dT[\d:.]+Z)-(.+)\.json$/;

export function driveBackend(mcpFolders) {
  return {
    async write(entry) {
      const bytes = new TextEncoder().encode(JSON.stringify(entry));
      await mcpFolders.uploadFile(SUB, `undo-${entry.time}-${entry.id}.json`, bytes, 'application/json');
    },
    async index() {
      return (await mcpFolders.listFiles(SUB)).flatMap(file => {
        const m = NAME.exec(file.name);
        return m ? [{ key: file.fileId, id: m[2], time: m[1] }] : [];
      });
    },
    load: fileId => mcpFolders.downloadJson(fileId),
    remove: fileId => mcpFolders.trash(fileId),
  };
}

export function createUndoLog({ backend }) {
  async function newestFirst() {
    return (await backend.index()).sort((a, b) => b.time.localeCompare(a.time));
  }

  return {
    async save(entry) {
      await backend.write(entry);
      return entry;
    },

    async list({ limit = 20 } = {}) {
      const items = (await newestFirst()).slice(0, limit);
      return Promise.all(items.map(item => backend.load(item.key)));
    },

    async prune(nowMs) {
      for (const item of await backend.index()) {
        if (nowMs - Date.parse(item.time) > KEEP_MS) await backend.remove(item.key);
      }
    },

    // Not recorded here; the caller wraps it in startRecording() so an undo can itself be undone.
    async undo(entryId) {
      const item = (await backend.index()).find(i => i.id === entryId);
      if (!item) throw new Error(`找不到復原紀錄 ${entryId}`);
      const { changes } = await backend.load(item.key);

      // All-or-nothing: each record must still be what the AI's last write to it left.
      const firstBefore = new Map();
      const lastAfter = new Map();
      for (const c of changes) {
        if (!firstBefore.has(c.uid)) firstBefore.set(c.uid, c.before);
        lastAfter.set(c.uid, { store: c.store, after: c.after });
      }
      const versions = [];
      const toDelete = new Set(); // `${store}:${local id}` of records this undo removes
      for (const [uid, { store, after }] of lastAfter) {
        const current = await findByUid(store, uid);
        if (current && !firstBefore.get(uid)) toDelete.add(`${store}:${current.id}`);
        const now = current && await toPortable(store, current);
        if (!sameContent(now, after)) versions.push({ store, uid, before: firstBefore.get(uid), ai: after, now });
      }
      if (versions.length) return { ok: false, reason: '後來被改過', versions };

      // A teacher may have hung records under one this undo deletes; they'd be left pointing at nothing.
      const referrers = [];
      if (toDelete.size) {
        for (const { store } of SYNC_STORES) {
          for (const row of await runRequest(store, 'readonly', s => s.getAll())) {
            if (lastAfter.has(row.uid)) continue;
            if (refValues(store, row).some(([refStore, id]) => toDelete.has(`${refStore}:${id}`))) referrers.push({ store, uid: row.uid });
          }
        }
      }
      if (referrers.length) return { ok: false, reason: '有其他紀錄掛在這筆底下，無法復原', referrers };

      // Every old version must still point at records that exist (or that this undo re-adds),
      // or the restore below would stop halfway.
      const readded = new Set(changes.filter(c => c.before && !c.after).map(c => c.uid));
      const missing = [];
      for (const c of changes) {
        if (!c.before) continue;
        for (const [refStore, refUid] of refValues(c.store, c.before)) {
          if (!readded.has(refUid) && !(await findByUid(refStore, refUid))) missing.push({ store: c.store, uid: c.uid, refStore, refUid });
        }
      }
      if (missing.length) return { ok: false, reason: '參照的資料已不存在', missing };

      // Reverse order: children are removed before parents, re-added parents come before their children.
      const alias = new Map();
      for (const c of [...changes].reverse()) {
        const uid = alias.get(c.uid) ?? c.uid;
        if (!c.before) {
          const current = await findByUid(c.store, uid);
          if (current) await deleteRecord(c.store, current.id);
          continue;
        }
        const record = await fromPortable(c.store, c.before, alias);
        if (!record) throw new Error(`復原時找不到 ${c.store} ${c.uid} 參照的紀錄`);
        if (!c.after) {
          // The old uid has a tombstone that would win in sync, so it comes back as a new record.
          const { updatedAt, ...rest } = record;
          const added = await addRecord(c.store, { ...rest, uid: newUid() });
          alias.set(c.uid, added.uid);
          continue;
        }
        const current = await findByUid(c.store, uid);
        if (record.photos && current?.photos) {
          // Keep this device's photo bytes; the portable form only has descriptors.
          const local = new Map(current.photos.map(p => [p.photoUid, p]));
          record.photos = record.photos.map(p => ({ ...local.get(p.photoUid), ...p }));
        }
        await putRecord(c.store, { ...record, uid, id: current.id });
      }
      return { ok: true, restored: changes.length };
    },
  };
}
