import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createSyncEngine } from '../src/sync/syncEngine.js';
import { countUnsynced } from '../src/sync/unsynced.js';
import { hashPayload } from '../src/sync/syncStores.js';
import { readSyncState } from '../src/storage/syncStateDb.js';
import { addChild, deleteChild, listChildren, clearAllData } from '../src/storage/db.js';
import { runRequest, putRecord, activeDbName } from '../src/storage/dbCore.js';

// 同步紀錄要跟上「兩邊已經一樣」的事實，不然登出時會一直說還有資料沒同步，再同步也不會變少。
function fakeDrive() {
  const files = new Map();
  let nextId = 1;
  const drive = {
    files,
    partial: false,
    forgetListing: vi.fn(() => { drive.partial = false; }),
    ensureFolder: async () => 'folder-1',
    listCloud: async () => ({
      records: new Map([...files].map(([fileId, f]) => [f.uid, { store: f.store, hash: f.hash, fileId }])),
      photos: new Map(),
      cloudNow: 'Sat, 13 Sep 2026 06:32:00 GMT',
      partial: drive.partial,
    }),
    uploadRecord: async (folderId, { fileId = `file-${nextId++}`, ...file }) => {
      files.set(fileId, file);
      return { fileId };
    },
    downloadRecord: async fileId => files.get(fileId).payload,
    trashFile: async fileId => { files.delete(fileId); },
  };
  return drive;
}

const unsynced = () => countUnsynced(activeDbName());

describe('同步完成後沒有「沒同步」的資料', () => {
  let drive;
  let engine;
  let child;
  beforeEach(async () => {
    await clearAllData();
    for (const store of ['syncState', 'tombstones']) await runRequest(store, 'readwrite', s => s.clear());
    localStorage.clear();
    drive = fakeDrive();
    engine = createSyncEngine({ drive, resolveConflicts: async () => [] });
    child = await addChild({ name: '測試童', birthDate: '2024-01-01' });
    await engine.runSync();
  });

  it('兩台裝置各自改成一樣的內容', async () => {
    const { id, ...payload } = await putRecord('children', { ...child, name: '新名' });
    const [fileId, file] = [...drive.files][0];
    drive.files.set(fileId, { ...file, payload, hash: await hashPayload(payload) });
    expect(await unsynced()).toBe(1);

    await engine.runSync();

    expect(await unsynced()).toBe(0);
    expect((await readSyncState()).get(child.uid).base.name).toBe('新名');
  });

  it('兩台裝置都刪了同一筆：先用完整清單確認，再丟掉同步紀錄', async () => {
    await deleteChild(child.id);
    drive.files.clear();
    drive.partial = true;

    await engine.runSync();

    expect(drive.forgetListing).toHaveBeenCalledTimes(1);
    expect(await unsynced()).toBe(0);
    expect((await readSyncState()).size).toBe(0);
  });

  it('只是變動清單漏了的檔案，仍照刪除處理，不會重新下載回來', async () => {
    await deleteChild(child.id);
    const { listCloud } = drive;
    drive.partial = true;
    drive.listCloud = async () => ({ ...await listCloud(), ...(drive.partial && { records: new Map() }) });

    await engine.runSync();

    expect(drive.files.size).toBe(0);
    expect(await listChildren()).toEqual([]);
    expect(await unsynced()).toBe(0);
  });
});
