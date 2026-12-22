import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDriveClient } from '../src/sync/driveClient.js';
import { createSyncEngine } from '../src/sync/syncEngine.js';
import { diffListing, rebuildListing, encodePack, decodePack, PACK_NAME } from '../src/sync/syncPack.js';
import { createFakeDrive } from '../video/lib/fakeDrive.mjs';
import { createSession } from '../mcp/session.mjs';
import { addChild, listChildren, deleteChild } from '../src/storage/db.js';
import { addParentReport, addHighlightEntry, listHighlightEntriesForReport, listParentReportsForChild } from '../src/storage/parentReportDb.js';
import { putRecord, setActiveDbName, DB_NAME } from '../src/storage/dbCore.js';

const HOUR = 60 * 60 * 1000;
const readBlob = blob => new Promise(resolve => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.readAsArrayBuffer(blob);
});

// Several devices on one Drive, each with its own database. open() is one opening of the page.
let nextDb = 0;
function world() {
  const drive = createFakeDrive();
  const state = { offlineAfter: Infinity };
  function device() {
    const dbName = `pack-test-${nextDb += 1}`;
    const use = () => setActiveDbName(dbName);
    function open() {
      const calls = [];
      const fetchImpl = async (url, opts = {}) => {
        const method = opts.method || 'GET';
        const id = decodeURIComponent(url).match(/\/files\/([^/?]+)/)?.[1];
        calls.push({ method, url: decodeURIComponent(url), name: drive.files.get(id)?.name });
        if (calls.length > state.offlineAfter) throw new Error('offline');
        const body = opts.body == null ? null
          : Buffer.from(typeof opts.body === 'string' ? opts.body : await readBlob(opts.body));
        const res = drive.handle({ method, url, headers: opts.headers || {}, body });
        return new Response(res.body, { status: res.status, headers: { Date: new Date().toUTCString() } });
      };
      const client = createDriveClient({ auth: { getAccessToken: async () => 't', account: () => 'a' }, fetchImpl });
      const engine = createSyncEngine({ drive: client, resolveConflicts: async () => [], confirmMassDelete: async () => 'later' });
      const sync = async () => { use(); calls.length = 0; return engine.runSync(); };
      return {
        sync, client,
        recordDownloads: () => calls.filter(c => c.url.includes('alt=media') && c.name?.startsWith('rec-')).length,
        fullListings: () => calls.filter(c => /q='[^']+' in parents and trashed=false/.test(c.url)).length,
        uploads: () => calls.filter(c => c.method !== 'GET').length,
        requests: () => calls.length,
      };
    }
    return { use, open };
  }
  const packs = () => [...drive.files.values()].filter(f => f.name === PACK_NAME && !f.trashed);
  return { drive, device, packs, state };
}

const names = async () => (await listChildren()).map(c => c.name).sort();
async function seeded(count = 320) {
  const w = world();
  const a = w.device();
  a.use();
  for (let i = 0; i < count; i += 1) await addChild({ name: `童${String(i).padStart(3, '0')}`, birthDate: '2024-01-01' });
  const page = a.open();
  // The first sync uploads everything, and can write the pack right after.
  expect((await page.sync()).phase).toBe('done');
  return { ...w, a, page };
}

beforeEach(() => { localStorage.clear(); vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); setActiveDbName(DB_NAME); });

describe('打包檔', () => {
  it('全新的裝置靠它拿到全部資料：不逐筆下載、不列完整清單；下一次同步才核對完整清單，而且沒事可做', async () => {
    const { device, packs } = await seeded();
    expect(packs()).toHaveLength(1);
    const page = device().open();
    expect(await page.sync()).toMatchObject({ phase: 'done', error: null });
    expect(await names()).toHaveLength(320);
    expect(page.recordDownloads()).toBe(0);
    expect(page.fullListings()).toBe(0);
    expect(page.requests()).toBeLessThanOrEqual(6);

    await page.sync();
    expect(page.fullListings()).toBe(1);
    expect(page.uploads()).toBe(0);
  });

  it('打包之後又改、刪、新增的，新裝置拿到的是最新的，只另外下載那幾筆', async () => {
    const { device, a, page } = await seeded();
    const [one, two] = await listChildren();
    await putRecord('children', { ...one, name: '改過' });
    await deleteChild(two.id);
    await addChild({ name: '新來的', birthDate: '2024-01-01' });
    await page.sync();
    const expected = await names();

    const b = device().open();
    await b.sync();
    expect(await names()).toEqual(expected);
    expect(b.recordDownloads()).toBe(2);
    a.use();
  });

  it('打包檔壞掉就照舊逐筆下載', async () => {
    const { device, packs } = await seeded();
    packs()[0].content = Buffer.from('not a pack');
    const b = device().open();
    expect((await b.sync()).phase).toBe('done');
    expect(b.recordDownloads()).toBe(320);
    expect(await names()).toHaveLength(320);
  });

  it('打包檔裡某一筆的內容和代號對不上：那一筆不採用，改抓原本的檔案', async () => {
    const { device, packs } = await seeded();
    const pack = await decodePack(new Uint8Array(packs()[0].content));
    pack.records[0][4].name = '被改掉的名字';
    pack.records[1].pop();
    packs()[0].content = Buffer.from(await encodePack(pack));
    const b = device().open();
    await b.sync();
    expect(b.recordDownloads()).toBe(2);
    expect(await names()).not.toContain('被改掉的名字');
    expect(await names()).toHaveLength(320);
  });

  it('瀏覽器不支援壓縮（舊 Safari）：不寫也不讀，同步照常', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const { device, packs } = await seeded();
    expect(packs()).toHaveLength(0);
    const b = device().open();
    await b.sync();
    expect(b.recordDownloads()).toBe(320);
  });

  it('資料少就不做打包檔', async () => {
    const { packs } = await seeded(20);
    expect(packs()).toHaveLength(0);
  });

  it('一天內不重做；過了一天，內容有變（例如刪除）才重做，沿用同一個檔案，刪掉的不再留著', async () => {
    const { packs, page } = await seeded();
    const before = packs()[0];
    const content = before.content;
    const [gone] = await listChildren();
    await deleteChild(gone.id);
    await page.sync();
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await page.sync();
    expect(packs()[0].content).toBe(content);

    vi.setSystemTime(Date.now() + 23 * HOUR);
    await page.sync();
    expect(packs().map(p => p.id)).toEqual([before.id]);
    const pack = await decodePack(new Uint8Array(packs()[0].content));
    expect(pack.records).toHaveLength(319);
    expect(pack.records.map(row => row[1])).not.toContain(gone.uid);

    vi.setSystemTime(Date.now() + 25 * HOUR);
    const latest = packs()[0].content;
    await page.sync();
    expect(packs()[0].content).toBe(latest);
  });

  it.each([
    ['刪到剩不多筆', 30, () => {}],
    ['只剩不支援壓縮的瀏覽器在同步', 1, () => vi.stubGlobal('CompressionStream', undefined)],
  ])('%s，不會重做：過了一天就丟掉打包檔，刪掉的資料不會一直留著', async (_, count, change) => {
    const { packs, page } = await seeded();
    change();
    for (const child of (await listChildren()).slice(0, count)) await deleteChild(child.id);
    await page.sync();
    expect(packs()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 25 * HOUR);
    await page.sync();
    expect(packs()).toHaveLength(0);
  });

  it('打包檔寫失敗不影響同步結果', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world();
    const a = w.device();
    a.use();
    for (let i = 0; i < 300; i += 1) await addChild({ name: `童${i}`, birthDate: '2024-01-01' });
    const page = a.open();
    const handle = w.drive.handle;
    w.drive.handle = req => (req.body?.includes(PACK_NAME) ? { status: 500, body: '{}' } : handle(req));
    expect(await page.sync()).toMatchObject({ phase: 'done', error: null });
    expect(w.packs()).toHaveLength(0);
  });

  it('照片：新裝置照樣下載得到，之後也不會被誤刪', async () => {
    const w = world();
    const a = w.device();
    a.use();
    for (let i = 0; i < 300; i += 1) await addChild({ name: `童${i}`, birthDate: '2024-01-01' });
    const [child] = await listChildren();
    const report = await addParentReport({ childId: child.id, tier: 'Ⅳ', period: '2026-09' });
    await addHighlightEntry({
      reportId: report.id, caption: '', photos: [{ photoUid: 'p1', width: 1, height: 1, blob: new Blob(['x'], { type: 'image/jpeg' }) }],
    });
    await a.open().sync();

    const b = w.device();
    const page = b.open();
    await page.sync();
    const shown = async () => {
      const owner = (await listChildren()).find(c => c.uid === child.uid);
      const [r] = await listParentReportsForChild(owner.id);
      return (await listHighlightEntriesForReport(r.id))[0].photos.length;
    };
    expect(await shown()).toBe(1);
    await page.sync();
    await b.open().sync();
    expect(await shown()).toBe(1);
    expect([...w.drive.files.values()].filter(f => f.name.startsWith('photo-') && !f.trashed)).toHaveLength(1);
  });

  it('MCP 用得到打包檔，但不寫（它不看照片）', async () => {
    const { drive, device, packs } = await seeded();
    const content = packs()[0].content;
    const b = device();
    b.use();
    const page = b.open();
    const session = createSession({ drive: page.client });
    expect((await session.syncNow()).ok).toBe(true);
    expect(await names()).toHaveLength(320);
    expect(page.recordDownloads()).toBe(0);
    vi.setSystemTime(Date.now() + 30 * HOUR);
    await addChild({ name: '新來的', birthDate: '2024-01-01' });
    await session.syncNow();
    expect(packs()[0].content).toBe(content);
    expect(drive.unhandled).toEqual([]);
  });
});

describe('重新打開頁面', () => {
  it('不列完整清單，沒事時一次請求；別台的修改、新增照樣看得到', async () => {
    const { device, a } = await seeded(5);
    const again = a.open();
    await again.sync();
    expect(again.requests()).toBe(1);

    const b = device();
    const other = b.open();
    await other.sync();
    const [one] = await listChildren();
    await putRecord('children', { ...one, name: '別台改的' });
    await addChild({ name: '別台新增', birthDate: '2024-01-01' });
    await other.sync();

    const later = a.open();
    await later.sync();
    expect(later.fullListings()).toBe(0);
    expect(await names()).toEqual(expect.arrayContaining(['別台改的', '別台新增']));
  });

  it('別台刪除的：先用完整清單確認才刪', async () => {
    const { device, a } = await seeded(5);
    const other = device().open();
    await other.sync();
    await deleteChild((await listChildren())[0].id);
    await other.sync();

    const later = a.open();
    await later.sync();
    expect(later.fullListings()).toBe(1);
    expect(await names()).toHaveLength(4);
  });

  it('完整清單超過一天就重抓', async () => {
    const { a } = await seeded(5);
    vi.setSystemTime(Date.now() + 23 * HOUR);
    const soon = a.open();
    await soon.sync();
    expect(soon.fullListings()).toBe(0);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    const later = a.open();
    await later.sync();
    expect(later.fullListings()).toBe(1);
  });

  it('上次同步沒做完：下次打開列完整清單，沒抓到的補齊', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { a, device, state } = await seeded(30);
    const other = device().open();
    await other.sync();
    for (let i = 0; i < 10; i += 1) await addChild({ name: `後來${i}`, birthDate: '2024-01-01' });
    await other.sync();

    state.offlineAfter = 0;
    await a.open().sync();
    state.offlineAfter = Infinity;
    const later = a.open();
    await later.sync();
    expect(later.fullListings()).toBe(1);
    expect(await names()).toHaveLength(40);
  });
});

describe('清單與同步狀態的差異', () => {
  const state = new Map([
    ['u1', { uid: 'u1', store: 'children', hash: 'h1', fileId: 'f1' }],
    ['u2', { uid: 'u2', store: 'forms', hash: 'old', fileId: 'f2' }],
    ['gone', { uid: 'gone', store: 'forms', hash: 'h', fileId: 'f9' }],
    ['p1', { uid: 'p1', store: 'photo', hash: null, fileId: 'f3' }],
  ]);
  const files = new Map([
    ['f1', { cformUid: 'u1', cformStore: 'children', cformHash: 'h1' }],
    ['f2', { cformUid: 'u2', cformStore: 'forms', cformHash: 'new' }],
    ['f3', { cformPhotoUid: 'p1' }],
    ['manifest', {}],
  ]);

  it('重建出來和原本一模一樣', () => {
    const difference = JSON.parse(JSON.stringify(diffListing(files, state)));
    expect(difference.add.map(([id]) => id)).toEqual(['f2', 'manifest']);
    expect(difference.skip).toEqual(['gone']);
    expect(rebuildListing(state, difference)).toEqual(files);
  });

  it('差太多就不記', () => {
    const many = new Map(Array.from({ length: 501 }, (_, i) => [`x${i}`, {}]));
    expect(diffListing(many, new Map())).toBeNull();
  });
});
