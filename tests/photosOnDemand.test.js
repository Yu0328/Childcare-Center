import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { syncPhotos, fetchReportPhotos } from '../src/sync/photoSync.js';
import { createSyncEngine } from '../src/sync/syncEngine.js';
import { readLocalSnapshot } from '../src/sync/localSnapshot.js';
import { readSyncState, writeSyncStates } from '../src/storage/syncStateDb.js';
import { setPhotoFetcher, waitForPhotos } from '../src/storage/photoFetcher.js';
import { addChild, clearAllData } from '../src/storage/db.js';
import { addParentReport, addHighlightEntry, listHighlightEntriesForReport } from '../src/storage/parentReportDb.js';
import { runRequest, putRecord } from '../src/storage/dbCore.js';
import { findTodayWords } from '../src/domain/findTodayWords.js';
import { renderHighlightsTab } from '../src/ui/highlightsTabView.js';

globalThis.Blob = NodeBlob; // see tests/highlightsTabView.test.js

const rocPeriod = monthsAgo => {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - monthsAgo, 1);
  return `${d.getFullYear() - 1911}年${String(d.getMonth() + 1).padStart(2, '0')}月`;
};
const missing = photoUid => ({ photoUid, width: 9, height: 6, type: 'image/jpeg' });
const cloudOf = (...uids) => new Map(uids.map(uid => [uid, { fileId: `file-${uid}` }]));

async function seed(period, photos, caption = '玩水') {
  const child = await addChild({ name: '測試童', birthDate: '2024-01-01' });
  const report = await addParentReport({ childId: child.id, tier: 'Ⅳ', period });
  return { report, entry: await addHighlightEntry({ reportId: report.id, photos, caption }) };
}
const raw = id => runRequest('highlightEntries', 'readonly', store => store.get(id));

function fakeDrive({ fail = false } = {}) {
  const asked = [];
  const trashed = [];
  const drive = {
    asked, trashed, fail,
    downloadPhoto: async fileId => {
      asked.push(fileId);
      if (drive.fail) throw new Error('offline');
      return new Blob(['photo-bytes'], { type: 'image/jpeg' });
    },
    uploadPhoto: async (folder, { photoUid }) => ({ fileId: `file-${photoUid}` }),
    trashFile: async fileId => { trashed.push(fileId); },
  };
  return drive;
}
const sync = async (drive, cloudPhotos) => syncPhotos({
  drive, folderId: 'f', snapshot: await readLocalSnapshot(), cloudPhotos, state: await readSyncState(), cloudNow: '2026-01-01T00:00:00.000Z',
});

beforeEach(async () => {
  await clearAllData();
  await runRequest('syncState', 'readwrite', store => store.clear());
  localStorage.clear();
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() });
});
afterEach(() => { setPhotoFetcher(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('自動下載只抓近期的照片', () => {
  it.each([[0, true], [2, true], [3, false], [14, false]])('%i 個月前的適性紀錄：自動下載 = %s', async (ago, downloads) => {
    const { entry } = await seed(rocPeriod(ago), [missing('p1')]);
    const drive = fakeDrive();
    await sync(drive, cloudOf('p1'));
    expect(drive.asked).toEqual(downloads ? ['file-p1'] : []);
    expect(Boolean((await raw(entry.id)).photos[0].bytes)).toBe(downloads);
    // Either way the file is known, for opening it later and for deleting it with its entry.
    expect((await readSyncState()).get('p1')).toMatchObject({ store: 'photo', fileId: 'file-p1' });
  });

  it('月份看不懂的照樣下載', async () => {
    await seed('不明', [missing('p1')]);
    const drive = fakeDrive();
    await sync(drive, cloudOf('p1'));
    expect(drive.asked).toEqual(['file-p1']);
  });

  it('沒下載過的舊照片，刪掉那則點滴分享時雲端也一起刪；沒刪的不會動到', async () => {
    const { entry } = await seed(rocPeriod(6), [missing('p1')]);
    await seed(rocPeriod(6), [missing('p2')]);
    const drive = fakeDrive();
    await sync(drive, cloudOf('p1', 'p2'));
    await runRequest('highlightEntries', 'readwrite', store => store.delete(entry.id));
    await sync(drive, cloudOf('p1', 'p2'));
    expect(drive.trashed).toEqual(['file-p1']);
  });

  it('已經在這台的舊照片不重傳也不移除；雲端換了檔案編號會跟著更新', async () => {
    const { entry } = await seed(rocPeriod(6), [{ ...missing('p1'), blob: new Blob(['a'], { type: 'image/jpeg' }) }, missing('p2')]);
    const drive = fakeDrive();
    await sync(drive, cloudOf('p2'));
    await sync(drive, new Map([['p1', { fileId: 'file-p1' }], ['p2', { fileId: 'moved' }]]));
    expect((await raw(entry.id)).photos[0].bytes).toBeTruthy();
    expect((await readSyncState()).get('p2').fileId).toBe('moved');
    expect(drive.trashed).toEqual([]);
  });
});

describe('打開時才抓', () => {
  const known = (...uids) => writeSyncStates(uids.map(uid => ({ uid, store: 'photo', hash: null, fileId: `file-${uid}`, syncedAt: 'x' })));

  it('抓這份適性紀錄缺的照片，補完整、不更動修改時間', async () => {
    const { report, entry } = await seed(rocPeriod(6), [missing('p1'), missing('p2')]);
    await known('p1', 'p2');
    const { missing: count, done } = await fetchReportPhotos({ drive: fakeDrive(), reportId: report.id });
    expect(count).toBe(2);
    expect(await done).toBe(0);
    const stored = await raw(entry.id);
    expect(stored.photos.every(p => p.bytes)).toBe(true);
    expect(stored.updatedAt).toBe(entry.updatedAt);
  });

  it('下載途中老師改了說明：照片和新的說明都留著', async () => {
    const { report, entry } = await seed(rocPeriod(6), [missing('p1')]);
    await known('p1');
    const drive = fakeDrive();
    const real = drive.downloadPhoto;
    drive.downloadPhoto = async id => { await putRecord('highlightEntries', { ...await raw(entry.id), caption: '剛改的' }); return real(id); };
    await (await fetchReportPhotos({ drive, reportId: report.id })).done;
    expect(await raw(entry.id)).toMatchObject({ caption: '剛改的' });
    expect((await raw(entry.id)).photos[0].bytes).toBeTruthy();
  });

  it('雲端從來沒有的照片不算「還沒下載」，不會一直問', async () => {
    const { report } = await seed(rocPeriod(6), [missing('lost')]);
    expect((await fetchReportPhotos({ drive: fakeDrive(), reportId: report.id })).missing).toBe(0);
  });

  it('沒有雲端（訪客、離線版）時不等', async () => {
    expect(await waitForPhotos(1)).toBe(0);
  });

  it('太久沒抓完就先放行；剛失敗過的一分鐘內不再重試', async () => {
    let calls = 0;
    setPhotoFetcher(async () => { calls += 1; return { missing: 3, done: new Promise(() => {}) }; });
    const seen = [];
    expect(await waitForPhotos(7, { onWait: n => seen.push(n), limitMs: 5 })).toBe(3);
    expect(seen).toEqual([3]);
    expect(await waitForPhotos(7, { onWait: n => seen.push(n), limitMs: 5 })).toBe(3);
    expect(calls).toBe(1);
    // 匯出 asks for real every time.
    await waitForPhotos(7, { limitMs: 5, retryNow: true });
    expect(calls).toBe(2);
  });

  it('點滴分享分頁：抓完直接顯示照片；抓不到就說明還有幾張，內容照樣看得到', async () => {
    const { report } = await seed(rocPeriod(6), [missing('p1'), missing('p2')]);
    await known('p1', 'p2');
    const drive = fakeDrive({ fail: true });
    setPhotoFetcher(reportId => fetchReportPhotos({ drive, reportId }));
    const container = document.createElement('div');
    await renderHighlightsTab(container, { report, onChange: () => {} });
    expect(container.querySelector('[data-photos-missing]').textContent).toContain('2 張');
    expect(container.textContent).toContain('玩水');

    drive.fail = false;
    setPhotoFetcher(reportId => fetchReportPhotos({ drive, reportId }));
    const fresh = document.createElement('div');
    await renderHighlightsTab(fresh, { report, onChange: () => {} });
    expect(fresh.querySelector('[data-photos-missing]')).toBeNull();
    expect((await listHighlightEntriesForReport(report.id))[0].photos).toHaveLength(2);
  });
});

describe('照片沒到齊的分開描述', () => {
  const groups = [{ size: 1, text: '今天玩水' }, { size: 1, text: '吃點心' }];
  const seedSplit = async () => {
    const { report, entry } = await seed(rocPeriod(6), [{ ...missing('p1'), blob: new Blob(['a'], { type: 'image/jpeg' }) }, missing('p2')]);
    await putRecord('highlightEntries', { ...await raw(entry.id), captionGroups: groups });
    return report;
  };

  it('還在等照片時不能編輯，免得兩段描述被併成一段', async () => {
    const report = await seedSplit();
    setPhotoFetcher(async () => ({ missing: 1, done: Promise.resolve(1) }));
    const container = document.createElement('div');
    await renderHighlightsTab(container, { report, onChange: () => {} });
    expect(container.querySelector('[data-edit-highlight]').disabled).toBe(true);
  });

  it('雲端也沒有的照片不會讓那則永遠不能編輯', async () => {
    const report = await seedSplit();
    const container = document.createElement('div');
    await renderHighlightsTab(container, { report, onChange: () => {} });
    expect(container.querySelector('[data-edit-highlight]').disabled).toBe(false);
  });

  it('匯出前的「今天」檢查仍指向正確的那一段', async () => {
    const report = await seedSplit();
    const hits = findTodayWords({
      coursePlanEntries: [], courseOccurrencesByEntryId: {}, developmentRecordEntries: [], behaviorObservations: [],
      highlightEntries: await listHighlightEntriesForReport(report.id),
    });
    expect(hits).toMatchObject([{ kind: 'highlightPart', partIndex: 0, text: '今天玩水' }]);
  });
});

describe('同步讀本機資料', () => {
  it('照片一則一則讀，不一次讀進全部內容', async () => {
    await seed(rocPeriod(0), [{ ...missing('p1'), blob: new Blob(['a'], { type: 'image/jpeg' }) }, missing('p2')]);
    const getAll = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    const snapshot = await readLocalSnapshot({ fresh: true });
    expect(getAll.mock.contexts.map(store => store.name)).not.toContain('highlightEntries');
    const entry = [...snapshot.records.values()].find(e => e.store === 'highlightEntries');
    expect(entry.record.photos.map(p => p.hasContent)).toEqual([true, false]);
    expect(entry.record.photos[0].bytes).toBeUndefined();
  });

  it('沒事可做的同步只讀一次同步紀錄；有寫入才重讀', async () => {
    const drive = {
      ...fakeDrive(), ensureFolder: async () => 'f', files: new Map(),
      listCloud: async () => ({
        records: new Map([...drive.files].map(([fileId, f]) => [f.uid, { ...f, fileId }])), photos: new Map(), cloudNow: '2026-01-01T00:00:00.000Z',
      }),
      uploadRecord: async (_, { uid, store, hash }) => { drive.files.set(`f-${uid}`, { uid, store, hash }); return { fileId: `f-${uid}` }; },
    };
    await addChild({ name: '測試童', birthDate: '2024-01-01' });
    const engine = createSyncEngine({ drive, resolveConflicts: async () => [] });
    await engine.runSync();
    const getAll = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    await engine.runSync();
    expect(getAll.mock.contexts.filter(store => store.name === 'syncState')).toHaveLength(1);
  });
});
