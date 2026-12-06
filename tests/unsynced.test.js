import { describe, it, expect, beforeEach } from 'vitest';
import { countUnsynced, guestSummary } from '../src/sync/unsynced.js';
import { readLocalSnapshot } from '../src/sync/localSnapshot.js';
import { writeSyncState } from '../src/storage/syncStateDb.js';
import { addChild, deleteChild, clearAllData } from '../src/storage/db.js';
import { runRequest, activeDbName, putRecord } from '../src/storage/dbCore.js';

const DB = activeDbName();

// Records the current local state as "agreed with the cloud".
async function markAllSynced() {
  const { records } = await readLocalSnapshot();
  for (const [uid, e] of records) await writeSyncState({ uid, store: e.store, hash: e.hash, fileId: `f-${uid}`, syncedAt: 'x' });
}

beforeEach(async () => {
  await clearAllData();
  await runRequest('syncState', 'readwrite', s => s.clear());
  await runRequest('tombstones', 'readwrite', s => s.clear());
});

describe('countUnsynced', () => {
  it('剛同步完是 0', async () => {
    await addChild({ name: 'A', birthDate: '2024-01-01' });
    await markAllSynced();
    expect(await countUnsynced(DB)).toBe(0);
  });
  it('改過一筆是 1', async () => {
    const child = await addChild({ name: 'A', birthDate: '2024-01-01' });
    await markAllSynced();
    await putRecord('children', { ...child, name: 'B' });
    expect(await countUnsynced(DB)).toBe(1);
  });
  it('新增一筆是 1', async () => {
    await addChild({ name: 'A', birthDate: '2024-01-01' });
    await markAllSynced();
    await addChild({ name: 'C', birthDate: '2024-01-01' });
    expect(await countUnsynced(DB)).toBe(1);
  });
  it('刪除留下墓碑算 1', async () => {
    const child = await addChild({ name: 'A', birthDate: '2024-01-01' });
    await markAllSynced();
    await deleteChild(child.id);
    expect(await countUnsynced(DB)).toBe(1);
  });
  it('有沒上傳的照片會算進去', async () => {
    await runRequest('highlightEntries', 'readwrite', s => s.add({
      uid: 'h1', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
      photos: [{ photoUid: 'p1', bytes: new Uint8Array([1]), type: 'image/jpeg' }],
    }));
    await markAllSynced();
    expect(await countUnsynced(DB)).toBe(1);
    await writeSyncState({ uid: 'p1', store: 'photo', hash: null, fileId: 'fp', syncedAt: 'x' });
    expect(await countUnsynced(DB)).toBe(0);
  });
  it('從雲端來、還沒下載內容的照片不算沒同步', async () => {
    await runRequest('highlightEntries', 'readwrite', s => s.add({
      uid: 'h2', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
      photos: [{ photoUid: 'p2', type: 'image/jpeg' }],
    }));
    await markAllSynced();
    expect(await countUnsynced(DB)).toBe(0);
  });
  it('不影響目前分頁的 activeDbName', async () => {
    await countUnsynced('other-db');
    expect(activeDbName()).toBe(DB);
  });
});

describe('guestSummary', () => {
  it('空資料庫是 0 筆', async () => {
    const s = await guestSummary(DB);
    expect(s.childCount).toBe(0);
    expect(s.recordCount).toBe(0);
  });
  it('內容不變指紋不變，改一筆指紋就變', async () => {
    const child = await addChild({ name: 'A', birthDate: '2024-01-01' });
    const a = await guestSummary(DB);
    expect((await guestSummary(DB)).fingerprint).toBe(a.fingerprint);
    expect(a.childCount).toBe(1);
    await putRecord('children', { ...child, name: 'B' });
    expect((await guestSummary(DB)).fingerprint).not.toBe(a.fingerprint);
  });
});
