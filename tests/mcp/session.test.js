import '../../mcp/env.mjs';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createSession } from '../../mcp/session.mjs';
import { addChild, listChildren, clearAllData } from '../../src/storage/db.js';
import { runRequest, putRecord } from '../../src/storage/dbCore.js';
import { AuthExpiredError, DriveFormatError } from '../../src/sync/driveClient.js';

const CLOUD_NOW = 'Sat, 13 Sep 2026 06:32:00 GMT';

function fakeDrive(initial = {}) {
  const files = new Map(Object.entries(initial.records || {}));
  const photos = new Map(Object.entries(initial.photos || {}));
  let nextId = 1;
  const drive = {
    files,
    ensureFolder: async () => 'folder-1',
    listCloud: vi.fn(async () => ({
      records: new Map([...files].map(([fileId, f]) => [f.uid, { store: f.store, hash: f.hash, fileId }])),
      photos,
      cloudNow: CLOUD_NOW,
    })),
    uploadRecord: async (folderId, { uid, store, hash, payload, fileId }) => {
      const id = fileId || `file-${nextId++}`;
      files.set(id, { uid, store, hash, payload });
      return { fileId: id };
    },
    downloadRecord: async fileId => files.get(fileId).payload,
    uploadPhoto: vi.fn(async () => ({ fileId: 'up' })),
    downloadPhoto: vi.fn(async () => new Blob(['x'], { type: 'image/jpeg' })),
    trashFile: vi.fn(async () => {}),
  };
  return drive;
}

const cloudChild = (name = '雲端童') => ({
  'file-a': { uid: 'cloud-child', store: 'children', hash: 'h1', payload: { uid: 'cloud-child', name, birthDate: '2024-02-02', updatedAt: '2026-09-12T00:00:00.000Z' } },
});

async function reset() {
  await clearAllData();
  await runRequest('syncState', 'readwrite', store => store.clear());
  await runRequest('tombstones', 'readwrite', store => store.clear());
  localStorage.clear();
}

describe('createSession', () => {
  beforeEach(reset);

  it('第一次 ensureFresh 把雲端資料下載下來', async () => {
    const session = createSession({ drive: fakeDrive({ records: cloudChild() }) });
    expect(await session.ensureFresh()).toMatchObject({ stale: false });
    expect((await listChildren()).map(c => c.name)).toEqual(['雲端童']);
  });

  it('一分鐘內不重複同步', async () => {
    const drive = fakeDrive();
    let t = 1_000_000;
    const session = createSession({ drive, now: () => t });
    await session.ensureFresh();
    t += 30_000;
    await session.ensureFresh();
    expect(drive.listCloud).toHaveBeenCalledTimes(1);
    t += 31_000;
    await session.ensureFresh();
    expect(drive.listCloud).toHaveBeenCalledTimes(2);
  });

  it('照片不下載、不上傳、不刪除', async () => {
    const drive = fakeDrive({
      records: {
        'file-c': cloudChild()['file-a'],
        'file-r': { uid: 'rep-1', store: 'parentReports', hash: 'h2', payload: { uid: 'rep-1', childId: 'cloud-child', tier: 'Ⅱ', period: '2026-09', updatedAt: '2026-09-12T00:00:00.000Z' } },
        'file-h': { uid: 'hl-1', store: 'highlightEntries', hash: 'h3', payload: { uid: 'hl-1', reportId: 'rep-1', caption: 'c', photos: [{ photoUid: 'p-1', width: 1, height: 1 }], updatedAt: '2026-09-12T00:00:00.000Z' } },
      },
      photos: { 'p-1': { fileId: 'photo-file-1' } },
    });
    const session = createSession({ drive });
    await session.syncNow();
    expect(drive.downloadPhoto).not.toHaveBeenCalled();
    expect(drive.uploadPhoto).not.toHaveBeenCalled();
    expect(drive.trashFile).not.toHaveBeenCalled();
    expect(session.photoFileIds.get('p-1')).toBe('photo-file-1');
  });

  it('衝突以雲端為準並回報', async () => {
    const drive = fakeDrive();
    const session = createSession({ drive });
    const child = await addChild({ name: '測試童', birthDate: '2024-01-01' });
    await session.syncNow();
    const [fileId, file] = [...drive.files][0];
    drive.files.set(fileId, { ...file, hash: 'changed', payload: { ...file.payload, name: '雲端改的', updatedAt: '2026-09-13T07:00:00.000Z' } });
    await putRecord('children', { ...child, name: '本機改的' });
    const result = await session.syncNow();
    expect((await listChildren())[0].name).toBe('雲端改的');
    expect(result.ok).toBe(true);
    expect(result.conflicts).toHaveLength(1);
  });

  it('同時兩個呼叫依序執行', async () => {
    const session = createSession({ drive: fakeDrive() });
    const log = [];
    const job = name => async () => { log.push(`${name}-start`); await new Promise(r => setTimeout(r, 10)); log.push(`${name}-end`); };
    await Promise.all([session.enqueue(job('a')), session.enqueue(job('b'))]);
    expect(log).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('前一個失敗不擋下一個', async () => {
    const session = createSession({ drive: fakeDrive() });
    const bad = session.enqueue(async () => { throw new Error('x'); });
    await expect(bad).rejects.toThrow('x');
    expect(await session.enqueue(async () => 7)).toBe(7);
  });

  it('同步失敗回報原因', async () => {
    const drive = fakeDrive();
    drive.listCloud.mockRejectedValueOnce(new Error('network'));
    const session = createSession({ drive });
    expect(await session.syncNow()).toMatchObject({ ok: false, reason: '無法連到 Google Drive' });
    drive.listCloud.mockRejectedValueOnce(new AuthExpiredError('AUTH_EXPIRED'));
    expect((await session.syncNow()).reason).toBe('Google 授權失效，請重新執行 google-consent');
    drive.listCloud.mockRejectedValueOnce(new DriveFormatError('bad'));
    expect((await session.syncNow()).reason).toBe('雲端資料格式不符');
  });

  it('ensureFresh 失敗時回報 stale', async () => {
    const drive = fakeDrive();
    drive.listCloud.mockRejectedValueOnce(new Error('network'));
    const r = await createSession({ drive }).ensureFresh();
    expect(r).toEqual({ stale: true, reason: '無法連到 Google Drive' });
  });

  it('部分記錄傳輸失敗不算成功，也不當作剛同步過', async () => {
    const drive = fakeDrive({ records: cloudChild() });
    drive.downloadRecord = async () => { throw new Error('boom'); };
    const session = createSession({ drive, now: () => 1 });
    expect(await session.syncNow()).toMatchObject({ ok: false, reason: '無法連到 Google Drive' });
    expect(await session.ensureFresh()).toEqual({ stale: true, reason: '無法連到 Google Drive' });
    expect(drive.listCloud).toHaveBeenCalledTimes(2);
  });
});

describe('takeStartupNotice', () => {
  it('第一次同步成功後給一次花了幾秒，之後不再給', async () => {
    let t = 0;
    const drive = { ensureFolder: async () => 'folder', listCloud: async () => { t += 42_000; return { records: new Map(), photos: new Map(), cloudNow: new Date().toUTCString() }; },
      uploadRecord: async () => ({ fileId: 'f' }), downloadRecord: async () => ({}), uploadPhoto: async () => ({}), downloadPhoto: async () => new Blob(['x']), trashFile: async () => {} };
    const session = createSession({ drive, now: () => t });
    expect(session.takeStartupNotice()).toBeNull();
    await session.syncNow();
    expect(session.takeStartupNotice()).toContain('42 秒');
    expect(session.takeStartupNotice()).toBeNull();
    await session.syncNow();
    expect(session.takeStartupNotice()).toBeNull();
  });
});
