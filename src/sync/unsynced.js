import { withDatabase } from '../storage/dbCore.js';
import { readSyncState, listTombstones } from '../storage/syncStateDb.js';
import { readLocalSnapshot } from './localSnapshot.js';
import { planSync } from './diff.js';
import { hashPayload, PHOTO_STORE } from './syncStores.js';

// How many things in one database the next sync would still push. Offline: the sync records
// stand in for the cloud listing (they are what the cloud held at the last sync), so the same
// planSync that drives a real sync says what is pending.
export function countUnsynced(dbName) {
  return withDatabase(dbName, async () => {
    const { records } = await readLocalSnapshot();
    const state = await readSyncState();
    const cloud = new Map();
    for (const [uid, row] of state) if (row.store !== 'photo') cloud.set(uid, { hash: row.hash, fileId: row.fileId });
    const plan = planSync({ local: records, cloud, state, tombstones: await listTombstones() });
    let count = plan.creates.length + plan.uploads.length + plan.merges.length + plan.trashes.length;
    for (const entry of records.values()) {
      if (entry.store !== PHOTO_STORE) continue;
      for (const photo of entry.record.photos || []) {
        // Same test as photoSync's upload: a photo whose bytes never came down from the cloud has nothing to push.
        if (photo && photo.photoUid && (photo.bytes || photo.blob) && !state.has(photo.photoUid)) count += 1;
      }
    }
    return count;
  });
}

// What the guest's data looks like, and a fingerprint that changes when any record does —
// lets the UI tell "same guest data as when the user already chose" from "something new".
export function guestSummary(dbName) {
  return withDatabase(dbName, async () => {
    const { records } = await readLocalSnapshot();
    const lines = [...records].map(([uid, e]) => `${uid}:${e.hash}`).sort();
    return {
      childCount: [...records.values()].filter(e => e.store === 'children').length,
      recordCount: records.size,
      fingerprint: await hashPayload(lines.join('|')),
    };
  });
}
