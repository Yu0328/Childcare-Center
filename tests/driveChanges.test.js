import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { createDriveClient, AuthExpiredError, DriveFormatError, MANIFEST_NAME, FOLDER_NAME } from '../src/sync/driveClient.js';
import { createSyncEngine } from '../src/sync/syncEngine.js';
import { createFakeDrive } from '../video/lib/fakeDrive.mjs';
import { addChild, listChildren, clearAllData } from '../src/storage/db.js';
import { runRequest } from '../src/storage/dbCore.js';

const readBlob = blob => new Promise(resolve => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.readAsArrayBuffer(blob);
});

// Several devices (clients) on one Drive; every client keeps its own request log.
function cloud() {
  const drive = createFakeDrive();
  function device({ account = () => 'a', intercept = () => null } = {}) {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls.push(`${method} ${decodeURIComponent(url)}`);
      const replaced = intercept(method, url);
      if (replaced instanceof Error) throw replaced;
      if (replaced) return new Response(JSON.stringify(replaced.json ?? {}), { status: replaced.status });
      const body = opts.body == null ? null
        : Buffer.from(typeof opts.body === 'string' ? opts.body : await readBlob(opts.body));
      const res = drive.handle({ method, url, headers: opts.headers || {}, body });
      return new Response(res.body, { status: res.status, headers: { Date: new Date().toUTCString() } });
    };
    const client = createDriveClient({ auth: { getAccessToken: async () => 't', account }, fetchImpl });
    const sync = async () => {
      calls.length = 0;
      return client.listCloud(await client.ensureFolder());
    };
    return { client, calls, sync };
  }
  return { drive, device };
}
const record = (uid, hash = 'h1') => ({ uid, store: 'children', hash, payload: { uid } });
const byName = (drive, name) => [...drive.files.values()].find(f => f.name === name && !f.trashed);

afterEach(() => vi.useRealTimers());

describe('只問雲端有什麼變動', () => {
  it('第一次抓完整清單，之後沒變動只問一次', async () => {
    const { device } = cloud();
    const a = device();
    expect((await a.sync()).partial).toBe(false);
    const again = await a.sync();
    expect(again.partial).toBe(true);
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0]).toContain('/changes?');
    expect(Date.parse(again.cloudNow)).not.toBeNaN();
  });

  it('別台新增、修改、刪除的紀錄和照片都看得到', async () => {
    const { device } = cloud();
    const a = device();
    const b = device();
    const folder = await b.client.ensureFolder();
    const one = await b.client.uploadRecord(folder, record('u1'));
    const two = await b.client.uploadRecord(folder, record('u2'));
    expect([...(await a.sync()).records.keys()].sort()).toEqual(['u1', 'u2']);

    await b.client.uploadRecord(folder, { ...record('u1', 'h9'), fileId: one.fileId });
    await b.client.trashFile(two.fileId);
    const three = await b.client.uploadRecord(folder, record('u3'));
    const photo = await b.client.uploadPhoto(folder, { photoUid: 'p1', blob: new Blob(['x'], { type: 'image/jpeg' }) });
    const seen = await a.sync();
    expect(a.calls).toHaveLength(1);
    expect(seen.records).toEqual(new Map([
      ['u1', { store: 'children', hash: 'h9', fileId: one.fileId }],
      ['u3', { store: 'children', hash: 'h1', fileId: three.fileId }],
    ]));
    expect(seen.photos).toEqual(new Map([['p1', photo]]));
  });

  it('變動很多、分好幾頁時全部讀完', async () => {
    const { drive, device } = cloud();
    drive.pageSize = 2;
    const a = device();
    const b = device();
    await a.sync();
    const folder = await b.client.ensureFolder();
    for (let i = 0; i < 7; i += 1) await b.client.uploadRecord(folder, record(`u${i}`));
    expect((await a.sync()).records.size).toBe(7);
    expect(a.calls.every(call => call.includes('/changes?'))).toBe(true);
  });

  it('自己剛上傳或刪除的，不等 Google 的變動紀錄就算數', async () => {
    const { device } = cloud();
    // Google's change feed says nothing yet.
    const a = device({
      intercept: (method, url) => (url.includes('/changes?')
        ? { status: 200, json: { changes: [], newStartPageToken: '1' } } : null),
    });
    await a.sync();
    const folder = await a.client.ensureFolder();
    const { fileId } = await a.client.uploadRecord(folder, record('u1'));
    expect((await a.sync()).records.get('u1')).toEqual({ store: 'children', hash: 'h1', fileId });
    await a.client.trashFile(fileId);
    expect((await a.sync()).records.size).toBe(0);
  });

  it('別的資料夾的檔案、從資料夾移走的檔案都不算', async () => {
    const { drive, device } = cloud();
    const a = device();
    const b = device();
    const folder = await b.client.ensureFolder();
    const { fileId } = await b.client.uploadRecord(folder, record('u1'));
    await a.sync();
    await b.client.uploadRecord('other-folder', record('elsewhere'));
    drive.files.get(fileId).parents = ['other-folder'];
    drive.touch(fileId);
    expect((await a.sync()).records.size).toBe(0);
  });

  it('每小時重新核對一次完整清單', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { device } = cloud();
    const a = device();
    await a.sync();
    vi.setSystemTime(Date.now() + 59 * 60000);
    expect((await a.sync()).partial).toBe(true);
    vi.setSystemTime(Date.now() + 2 * 60000);
    expect((await a.sync()).partial).toBe(false);
  });

  it('換帳號不沿用前一個帳號的清單', async () => {
    const { device } = cloud();
    let who = 'a';
    const a = device({ account: () => who });
    await a.sync();
    who = 'b';
    expect((await a.sync()).partial).toBe(false);
  });

  it('上傳失敗（可能其實有傳到）後，下次重抓完整清單', async () => {
    const { device } = cloud();
    let broken = false;
    const a = device({ intercept: method => (broken && method === 'POST' ? new Error('offline') : null) });
    await a.sync();
    const folder = await a.client.ensureFolder();
    broken = true;
    await expect(a.client.uploadRecord(folder, record('u1'))).rejects.toThrow('offline');
    broken = false;
    expect((await a.sync()).partial).toBe(false);
  });

  it.each([400, 403, 404, 410])('變動查詢被拒絕（%i）就改回抓完整清單', async status => {
    const { device } = cloud();
    const a = device({ intercept: (method, url) => (url.includes('/changes?') ? { status } : null) });
    await a.sync();
    expect((await a.sync()).partial).toBe(false);
  });

  it('連變動代碼都拿不到時，跟以前一樣每次抓完整清單', async () => {
    const { device } = cloud();
    const a = device({ intercept: (method, url) => (url.includes('/changes/') ? { status: 403 } : null) });
    await a.sync();
    expect((await a.sync()).partial).toBe(false);
  });

  it('斷線時照樣失敗，恢復後接著問變動', async () => {
    const { device } = cloud();
    let offline = false;
    const a = device({ intercept: () => (offline ? new Error('offline') : null) });
    await a.sync();
    offline = true;
    await expect(a.sync()).rejects.toThrow('offline');
    offline = false;
    expect((await a.sync()).partial).toBe(true);
  });

  it('登入失效照樣回報登入失效', async () => {
    const { device } = cloud();
    let expired = false;
    const a = device({ intercept: () => (expired ? { status: 401 } : null) });
    await a.sync();
    expired = true;
    await expect(a.sync()).rejects.toBeInstanceOf(AuthExpiredError);
  });

  it('守門檔被刪掉時照樣停止同步', async () => {
    const { drive, device } = cloud();
    const a = device();
    await a.client.uploadRecord(await a.client.ensureFolder(), record('u1'));
    await a.sync();
    const manifest = byName(drive, MANIFEST_NAME);
    await device().client.trashFile(manifest.id);
    await expect(a.sync()).rejects.toBeInstanceOf(DriveFormatError);
  });

  it('資料夾被刪掉時重新找資料夾', async () => {
    const { drive, device } = cloud();
    const a = device();
    const first = await a.client.ensureFolder();
    await a.sync();
    await device().client.trashFile(first);
    expect((await a.sync()).partial).toBe(false);
    expect(byName(drive, FOLDER_NAME).id).not.toBe(first);
  });
});

describe('同步時用變動清單', () => {
  beforeEach(async () => {
    await clearAllData();
    for (const name of ['syncState', 'tombstones']) await runRequest(name, 'readwrite', store => store.clear());
    localStorage.clear();
  });

  it('變動清單說檔案不見了，但完整清單裡還在：這台不刪', async () => {
    const { device } = cloud();
    let lie = null;
    const a = device({ intercept: (method, url) => (lie && url.includes('/changes?') ? { status: 200, json: lie } : null) });
    const engine = createSyncEngine({ drive: a.client, resolveConflicts: async () => [] });
    await addChild({ name: '測試童', birthDate: '2024-01-01' });
    expect((await engine.runSync()).phase).toBe('done');
    const { records } = await a.client.listCloud(await a.client.ensureFolder());
    lie = { changes: [{ fileId: [...records.values()][0].fileId, removed: true }], newStartPageToken: '1' };
    expect((await engine.runSync()).phase).toBe('done');
    expect(await listChildren()).toHaveLength(1);
  });

  it('別台真的刪掉的，這台照樣刪掉', async () => {
    const { device } = cloud();
    const a = device();
    const engine = createSyncEngine({ drive: a.client, resolveConflicts: async () => [] });
    await addChild({ name: '測試童', birthDate: '2024-01-01' });
    await engine.runSync();
    const b = device();
    const { records } = await b.sync();
    await b.client.trashFile([...records.values()][0].fileId);
    await engine.runSync();
    expect(await listChildren()).toEqual([]);
  });
});
