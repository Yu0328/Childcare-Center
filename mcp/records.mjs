// Converts records between local form (IndexedDB int ids) and portable form (uids, as sync
// uploads them), so the undo log still means something after a restart renumbers every id.
import { runRequest } from '../src/storage/dbCore.js';
import { storeSpec, serializeRecord, deserializeRecord, canonicalJson } from '../src/sync/syncStores.js';

// shortcut: scans the whole store (no uid index); fine at one centre's size, add an index if it gets slow.
export async function findByUid(store, uid) {
  const all = await runRequest(store, 'readonly', s => s.getAll());
  return all.find(row => row.uid === uid) || null;
}

// The ref values a record holds: ids in local form, uids in portable form (idKeyObject keys are strings either way).
export function refValues(store, record) {
  const out = [];
  for (const [key, ref] of Object.entries(storeSpec(store).refs)) {
    const value = record[key];
    if (value == null) continue;
    const values = ref.kind === 'id' ? [value] : ref.kind === 'idArray' ? value : Object.keys(value);
    for (const v of values) out.push([ref.store, v]);
  }
  return out;
}

async function resolveRefs(store, record, lookup) {
  const map = new Map();
  for (const [refStore, value] of refValues(store, record)) {
    const found = await lookup(refStore, value);
    if (found !== undefined) map.set(`${refStore}:${value}`, found);
  }
  return (refStore, value) => map.get(`${refStore}:${value}`);
}

export async function toPortable(store, record) {
  const uidOf = await resolveRefs(store, record, async (refStore, id) =>
    (await runRequest(refStore, 'readonly', s => s.get(Number(id))))?.uid);
  // serializeRecord already reduces photos to descriptors (no bytes, no blob).
  return serializeRecord(store, record, uidOf);
}

// null when a referenced record isn't here. `alias` maps an old uid to the one it was re-added under.
export async function fromPortable(store, payload, alias = new Map()) {
  const idOf = await resolveRefs(store, payload, async (refStore, uid) =>
    (await findByUid(refStore, alias.get(uid) ?? uid))?.id);
  const record = deserializeRecord(store, payload, idOf);
  if (record && record.photos) record.photos = record.photos.map(({ blob, ...descriptor }) => descriptor);
  return record;
}

const content = ({ id, updatedAt, ...rest }) => canonicalJson(rest);

export function sameContent(a, b) {
  if (!a || !b) return a === b;
  return content(a) === content(b);
}
