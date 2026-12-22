import { runRequest, addSyncedRows, newUid, withStoredPhotos, withReadablePhotos, readWriteMarks, activeDbName } from '../storage/dbCore.js';
import { SYNC_STORES, serializeRecord, deserializeRecord, hashPayload, startHashGeneration, PHOTO_STORE } from './syncStores.js';

// Stores whose list views sort by createdAt (added after these stores already existed) rather
// than local id — id is a per-device autoIncrement, so it drifts out of creation order the moment
// a record arrives via sync instead of local entry. A record from before createdAt existed needs
// one backfilled, or it never sorts consistently with anything else.
const ORDERED_STORES = new Set([
  'entries', 'coursePlanEntries', 'courseOccurrences', 'developmentRecordEntries',
  'behaviorObservations', 'highlightEntries',
]);

function refKey(store, value) {
  return `${store}:${value}`;
}

// Deliberately bypasses dbCore's gates: backfilling a uid, adopting a cloud uid, and applying a
// record the cloud already has must not bump updatedAt (that would make the record look
// locally-modified and bounce straight back up as a fake change) and must not fire the write
// listener (that would schedule another sync from inside a sync).
async function rawPut(storeName, record) {
  const stored = await withStoredPhotos(record);
  return runRequest(storeName, 'readwrite', store => store.put(stored));
}

// Photo entries without the photos' bytes: a year of photos is well over 100MB, and a snapshot only
// needs to know whether each photo's content is here.
function withoutPhotoContent(row) {
  if (!Array.isArray(row.photos)) return row;
  return {
    ...row,
    photos: row.photos.map(photo => {
      if (!photo) return photo;
      const { bytes, blob, ...descriptor } = photo;
      return { ...descriptor, hasContent: Boolean(bytes || blob) };
    }),
  };
}

// Fills in what records from older versions lack.
async function repair(store, row) {
  // Records written before the uid gate existed get one now. updatedAt falls back to
  // createdAt (or the epoch) rather than "now": stamping now would claim every pre-existing
  // record was just edited, and on a first sync between two such devices that would turn
  // every single record into a two-sided conflict.
  if (!row.uid || !row.updatedAt) {
    row.uid = row.uid || newUid();
    row.updatedAt = row.updatedAt || row.createdAt || new Date(0).toISOString();
    await rawPut(store, row);
  }
  // updatedAt is guaranteed set by the block above, and — since it already travels through
  // sync and gets backfilled identically on every device when missing — is a safe, cross-
  // device-consistent stand-in for a creation time nobody recorded at the time.
  if (ORDERED_STORES.has(store) && !row.createdAt) {
    row.createdAt = row.updatedAt;
    await rawPut(store, row);
  }
  // 點滴分享 photos added before this backfill existed never got a photoUid at all (the UI
  // never assigned one) — every sync lookup keys on it, so such a photo was invisible to
  // upload/download forever. Each device mints its own fresh id here, so a photo already
  // broken on more than one device becomes two separate Drive files rather than merging into
  // one; that's a one-time cost of healing already-broken history, not an ongoing issue.
  if (store === PHOTO_STORE && (row.photos || []).some(photo => photo && !photo.photoUid)) {
    row.photos = row.photos.map(photo =>
      photo && !photo.photoUid ? { ...photo, photoUid: newUid() } : photo
    );
    await rawPut(store, row);
  }
}

const hasOldBlob = row => (row.photos || []).some(photo => photo && !photo.bytes && photo.blob);

// One entry at a time, keeping none of the photos' bytes: a year of them is far more than a phone
// lets a page hold.
async function readPhotoRows() {
  const rows = [];
  const toRepair = [];
  await runRequest(PHOTO_STORE, 'readonly', store => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const row = cursor.value;
      if (!row.uid || !row.updatedAt || !row.createdAt || hasOldBlob(row)
        || (row.photos || []).some(photo => photo && !photo.photoUid)) toRepair.push(row.id);
      else rows.push(withoutPhotoContent(row));
      cursor.continue();
    };
    return store.count(); // runRequest reads the result of what it gets back; a moving cursor has none
  });
  for (const id of toRepair) {
    let row = await runRequest(PHOTO_STORE, 'readonly', store => store.get(id));
    if (!row) continue;
    // An old-format entry is read into Blobs right away: its stored Blob can stop being readable in
    // Safari once other async work has run (see listHighlightEntriesForReport). Writing it back moves
    // it to the bytes format here, instead of waiting for an edit that may never come: a readable
    // photo keeps its bytes, an unreadable one loses its dead Blob, and photoSync re-downloads it.
    if (hasOldBlob(row)) {
      row = await withReadablePhotos(row);
      await rawPut(PHOTO_STORE, row);
    }
    await repair(PHOTO_STORE, row);
    rows.push(withoutPhotoContent(row));
  }
  return rows.sort((a, b) => a.id - b.id);
}

let lastRead = null;

// `reused` says which part came from the previous read because the write marks hadn't moved: 'all',
// 'photos' (just the photo entries) or null. A mark can be missed (a tab still on an older version
// doesn't write them), so a reused snapshot may only conclude "nothing to do": before acting on
// reused records, read again with { fresh: true }.
export async function readLocalSnapshot({ fresh = false } = {}) {
  const dbName = activeDbName();
  // Taken before reading: a write landing during the read moves them, and the next call re-reads.
  const marks = readWriteMarks();
  const previous = !fresh && lastRead?.dbName === dbName ? lastRead : null;
  if (previous?.marks.all === marks.all) return { ...previous.snapshot, reused: 'all' };
  const reusedPhotoRows = previous?.marks.photos === marks.photos ? previous.photoRows : null;

  startHashGeneration();
  const records = new Map();
  const uidById = new Map();
  const idByUid = new Map();

  const rows = new Map();
  for (const { store } of SYNC_STORES) {
    const all = store !== PHOTO_STORE ? await runRequest(store, 'readonly', objectStore => objectStore.getAll())
      : reusedPhotoRows ?? await readPhotoRows();
    for (const row of all) {
      if (store !== PHOTO_STORE) await repair(store, row);
      uidById.set(refKey(store, row.id), row.uid);
      idByUid.set(refKey(store, row.uid), row.id);
    }
    rows.set(store, all);
  }

  const uidOf = (store, id) => uidById.get(refKey(store, id));

  for (const { store } of SYNC_STORES) {
    for (const row of rows.get(store)) {
      const payload = serializeRecord(store, row, uidOf);
      records.set(row.uid, { store, id: row.id, payload, hash: await hashPayload(payload), record: row });
    }
  }

  const snapshot = { records, uidById, idByUid };
  lastRead = { dbName, marks, snapshot, photoRows: rows.get(PHOTO_STORE) };
  return { ...snapshot, reused: reusedPhotoRows ? 'photos' : null };
}

// Writes one downloaded record straight to IndexedDB — one at a time, each independently
// complete, so a sync interrupted halfway (a phone that loses signal mid-download on its first
// sign-in) keeps everything it already got and only fetches the rest next time.
export async function applyRemoteRecord({ store, uid, payload }, snapshot) {
  const idOf = (refStore, refUid) => snapshot.idByUid.get(refKey(refStore, refUid));
  const existingId = snapshot.idByUid.get(refKey(store, uid));
  // Readable form, so deserializeRecord can carry this device's photo bytes over by photoUid.
  const existing = existingId === undefined
    ? undefined
    : await withReadablePhotos(await runRequest(store, 'readonly', objectStore => objectStore.get(existingId)));

  // Edited here since the snapshot was read (a save landing mid-sync): writing the cloud version
  // now would silently drop that edit, and the base written afterwards would hide it for good.
  // Left for the next sync, which sees it as a both-sides change and merges it properly.
  const inSnapshot = snapshot.records.get(uid);
  if (existing && inSnapshot && existing.updatedAt !== inSnapshot.record.updatedAt) return 'deferred';

  const record = deserializeRecord(store, payload, idOf, existing && existing.photos);
  if (record === null) return 'deferred';

  record.uid = uid;
  let finalId = existingId;
  if (existingId === undefined) {
    const stored = await withStoredPhotos(record);
    finalId = await runRequest(store, 'readwrite', objectStore => objectStore.add(stored));
  } else {
    await rawPut(store, { ...existing, ...record, id: existingId });
  }

  snapshot.uidById.set(refKey(store, finalId), uid);
  snapshot.idByUid.set(refKey(store, uid), finalId);
  snapshot.records.set(uid, {
    store,
    id: finalId,
    payload,
    hash: await hashPayload(payload),
    record: { ...record, id: finalId },
  });
  return 'written';
}

// The same for records this device doesn't have at all, a whole batch at once. `items` are in
// dependency order; one whose parent isn't here is left out, for the next sync.
export async function addRemoteRecords(items, snapshot, syncedAt) {
  const idOf = (refStore, refUid) => snapshot.idByUid.get(refKey(refStore, refUid));
  for (const { store } of SYNC_STORES) {
    const rows = [];
    for (const { uid, payload, fileId } of items.filter(item => item.store === store)) {
      const record = deserializeRecord(store, payload, idOf);
      if (record === null) continue;
      record.uid = uid;
      rows.push({ record, state: { uid, store, hash: await hashPayload(payload), base: payload, fileId, syncedAt } });
    }
    if (rows.length === 0) continue;
    const ids = await addSyncedRows(store, rows);
    rows.forEach(({ record, state: { uid, hash, base } }, index) => {
      const id = ids[index];
      snapshot.uidById.set(refKey(store, id), uid);
      snapshot.idByUid.set(refKey(store, uid), id);
      snapshot.records.set(uid, { store, id, payload: base, hash, record: { ...record, id } });
    });
  }
}

// No tombstone: this delete is us carrying out a delete another device already recorded, and a
// tombstone here would race back as a fresh instruction to delete on that device too.
// False when the record was edited since the snapshot was read: it stays, and the next sync sees
// an edit against a delete and keeps the edit.
export async function deleteLocalByUid(store, uid, snapshot) {
  const id = snapshot.idByUid.get(refKey(store, uid));
  if (id === undefined) return true;
  const existing = await runRequest(store, 'readonly', objectStore => objectStore.get(id));
  const inSnapshot = snapshot.records.get(uid);
  if (existing && inSnapshot && existing.updatedAt !== inSnapshot.record.updatedAt) return false;
  await runRequest(store, 'readwrite', objectStore => objectStore.delete(id));
  snapshot.idByUid.delete(refKey(store, uid));
  snapshot.uidById.delete(refKey(store, id));
  snapshot.records.delete(uid);
  return true;
}

// First sign-in only: this device and the cloud each invented their own uid for what is really
// the same record (both were kept in step by hand-carried backups). Swapping the local uid for
// the cloud one is all it takes — every local foreign key points at the local integer id, not
// the uid, so nothing downstream needs rewriting.
export async function adoptUid(store, id, cloudUid, snapshot) {
  const existing = await runRequest(store, 'readonly', objectStore => objectStore.get(id));
  if (!existing) return;
  const oldUid = existing.uid;
  await rawPut(store, { ...existing, uid: cloudUid });

  const entry = snapshot.records.get(oldUid);
  snapshot.records.delete(oldUid);
  snapshot.idByUid.delete(refKey(store, oldUid));
  if (entry) {
    entry.payload = { ...entry.payload, uid: cloudUid };
    entry.hash = await hashPayload(entry.payload);
    entry.record = { ...entry.record, uid: cloudUid };
    snapshot.records.set(cloudUid, entry);
  }
  snapshot.uidById.set(refKey(store, id), cloudUid);
  snapshot.idByUid.set(refKey(store, cloudUid), id);
}

export { PHOTO_STORE };
