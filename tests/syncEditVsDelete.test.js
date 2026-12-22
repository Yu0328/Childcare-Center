import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSyncEngine } from '../src/sync/syncEngine.js';
import { addChild, addForm, addEntry, updateForm, listChildren, listFormsForChild, listEntriesForForm, deleteChild, deleteEntry, clearAllData } from '../src/storage/db.js';
import { addParentReport, addHighlightEntry, updateHighlightEntry, listHighlightEntriesForReport } from '../src/storage/parentReportDb.js';
import { listTombstones } from '../src/storage/syncStateDb.js';
import { runRequest, putRecord } from '../src/storage/dbCore.js';

function fakeDrive() {
  const files = new Map();
  const photos = new Map();
  let nextId = 1;
  return {
    files, photos,
    ensureFolder: async () => 'folder-1',
    listCloud: async () => ({
      records: new Map([...files].map(([fileId, f]) => [f.uid, { store: f.store, hash: f.hash, fileId }])),
      photos: new Map([...photos].map(([fileId, uid]) => [uid, { fileId }])),
      cloudNow: 'Sat, 13 Sep 2026 06:32:00 GMT',
    }),
    uploadRecord: async (folderId, { uid, store, hash, payload, fileId }) => {
      const id = fileId || `file-${nextId++}`;
      files.set(id, { uid, store, hash, payload });
      return { fileId: id };
    },
    downloadRecord: async fileId => files.get(fileId).payload,
    uploadPhoto: async (folderId, { photoUid }) => { const id = `photo-${nextId++}`; photos.set(id, photoUid); return { fileId: id }; },
    downloadPhoto: async () => new Blob(['x'], { type: 'image/jpeg' }),
    trashFile: async fileId => { files.delete(fileId); photos.delete(fileId); },
  };
}
const fileOf = (drive, uid) => [...drive.files].find(([, f]) => f.uid === uid);
const editInCloud = (drive, uid, changes) => {
  const [id, f] = fileOf(drive, uid);
  drive.files.set(id, { ...f, hash: `edited-${uid}`, payload: { ...f.payload, updatedAt: '2027-01-01T00:00:00.000Z', ...changes } });
};
const removeInCloud = (drive, ...uids) => uids.forEach(uid => drive.files.delete(fileOf(drive, uid)[0]));

describe('一台修改、另一台刪除同一筆', () => {
  let drive, engine, child, form, edited, other;
  beforeEach(async () => {
    await clearAllData();
    localStorage.clear();
    child = await addChild({ name: '測試童', birthDate: '2024-01-01' });
    form = await addForm({ childId: child.id, tier: 'Ⅴ', period: '115年01月' });
    edited = await addEntry({ formId: form.id, indicatorCode: 'Ⅴ-1-1', date: '2026-01-05', status: 'developing', note: '原本' });
    other = await addEntry({ formId: form.id, indicatorCode: 'Ⅴ-1-2', date: '2026-01-05', status: 'developing', note: '' });
    drive = fakeDrive();
    engine = createSyncEngine({ drive, resolveConflicts: async () => [] });
    await engine.runSync();
  });

  it('這台改過、別台刪掉：保留這台的修改並傳回雲端，沒改的照刪', async () => {
    await putRecord('entries', { ...edited, note: '新寫的' });
    removeInCloud(drive, edited.uid, other.uid);
    await engine.runSync();
    expect((await listEntriesForForm(form.id)).map(e => e.note)).toEqual(['新寫的']);
    expect(fileOf(drive, edited.uid)[1].payload.note).toBe('新寫的');
    expect(fileOf(drive, other.uid)).toBeUndefined();
  });

  it('別台連幼兒一起刪掉：改過的那筆連同所屬的總表和幼兒留下', async () => {
    await putRecord('entries', { ...edited, note: '新寫的' });
    removeInCloud(drive, child.uid, form.uid, edited.uid, other.uid);
    await engine.runSync();
    expect(await listChildren()).toHaveLength(1);
    expect(await listFormsForChild(child.id)).toHaveLength(1);
    expect((await listEntriesForForm(form.id)).map(e => e.note)).toEqual(['新寫的']);
    expect([...drive.files.values()].map(f => f.uid).sort()).toEqual([child.uid, form.uid, edited.uid].sort());
    await engine.runSync();
    expect(drive.files.size).toBe(3);
  });

  it('只是打開看過（清掉「新」標記）不算修改，照刪', async () => {
    await updateForm(form.id, { isNew: false });
    removeInCloud(drive, form.uid, edited.uid, other.uid);
    await engine.runSync();
    expect(await listFormsForChild(child.id)).toHaveLength(0);
  });

  it('這台刪掉、別台改過：把改過的那筆拿回來，之後不再刪', async () => {
    await deleteEntry(edited.id);
    await deleteEntry(other.id);
    editInCloud(drive, edited.uid, { note: '別台寫的' });
    await engine.runSync();
    expect((await listEntriesForForm(form.id)).map(e => e.note)).toEqual(['別台寫的']);
    expect(await listTombstones()).toEqual([]);
    expect(fileOf(drive, other.uid)).toBeUndefined();
    await engine.runSync();
    expect(fileOf(drive, edited.uid)).toBeDefined();
  });

  it('這台連幼兒一起刪掉、別台改過其中一筆：連同總表和幼兒拿回來', async () => {
    await deleteChild(child.id);
    editInCloud(drive, edited.uid, { note: '別台寫的' });
    await engine.runSync();
    const [back] = await listChildren();
    expect(back.name).toBe('測試童');
    const [backForm] = await listFormsForChild(back.id);
    expect((await listEntriesForForm(backForm.id)).map(e => e.note)).toEqual(['別台寫的']);
  });

  it('別台只清掉「新」標記時，這台的刪除照做', async () => {
    await deleteEntry(edited.id);
    editInCloud(drive, edited.uid, { isNew: false });
    await engine.runSync();
    expect(fileOf(drive, edited.uid)).toBeUndefined();
  });

  it('看不到別台改了什麼（下載失敗）時先不刪雲端，下次再處理', async () => {
    await deleteEntry(edited.id);
    editInCloud(drive, edited.uid, { note: '別台寫的' });
    const download = drive.downloadRecord;
    drive.downloadRecord = async () => { throw new Error('offline'); };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await engine.runSync()).error).toBe('NETWORK');
    expect(fileOf(drive, edited.uid)).toBeDefined();
    drive.downloadRecord = download;
    await engine.runSync();
    expect((await listEntriesForForm(form.id)).map(e => e.note)).toContain('別台寫的');
  });

  it('同步途中剛改的那筆不會被別台的刪除蓋掉', async () => {
    removeInCloud(drive, other.uid);
    const third = await addEntry({ formId: form.id, indicatorCode: 'Ⅴ-1-3', date: '2026-01-05', status: 'developing', note: '' });
    const upload = drive.uploadRecord;
    drive.uploadRecord = async (...args) => {
      drive.uploadRecord = upload;
      await new Promise(resolve => setTimeout(resolve, 2));
      await putRecord('entries', { ...other, note: '剛寫的' });
      return upload(...args);
    };
    await engine.runSync();
    await engine.runSync();
    expect((await listEntriesForForm(form.id)).map(e => e.note)).toContain('剛寫的');
    expect(fileOf(drive, other.uid)[1].payload.note).toBe('剛寫的');
    expect(fileOf(drive, third.uid)).toBeDefined();
  });

  it('保留下來的點滴分享，雲端已刪的照片會重新上傳', async () => {
    const report = await addParentReport({ childId: child.id, tier: 'Ⅴ', period: '115年01月' });
    const h = await addHighlightEntry({ reportId: report.id, caption: '舊', photos: [{ photoUid: 'p1', width: 1, height: 1, blob: new Blob(['abc'], { type: 'image/jpeg' }) }] });
    await engine.runSync();
    expect([...drive.photos.values()]).toEqual(['p1']);
    await updateHighlightEntry(h.id, { caption: '新說明' });
    removeInCloud(drive, h.uid);
    drive.photos.clear();
    await engine.runSync();
    expect([...drive.photos.values()]).toEqual(['p1']);
    const [kept] = await listHighlightEntriesForReport(report.id);
    expect(kept.caption).toBe('新說明');
    expect(kept.photos).toHaveLength(1);
  });
});

describe('沒變動就不重讀', () => {
  let drive, engine, report, child, reads, original;
  beforeEach(async () => {
    await clearAllData();
    localStorage.clear();
    child = await addChild({ name: '測試童', birthDate: '2024-01-01' });
    report = await addParentReport({ childId: child.id, tier: 'Ⅴ', period: '115年01月' });
    await addHighlightEntry({ reportId: report.id, caption: '玩水', photos: [{ photoUid: 'p1', width: 1, height: 1, blob: new Blob(['abc'], { type: 'image/jpeg' }) }] });
    drive = fakeDrive();
    engine = createSyncEngine({ drive, resolveConflicts: async () => [] });
    await engine.runSync();
    await engine.runSync();
    reads = [];
    original = IDBObjectStore.prototype.getAll;
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function getAll(...args) {
      reads.push(this.name);
      return original.apply(this, args);
    });
  });
  afterEach(() => vi.restoreAllMocks());
  const count = name => reads.filter(r => r === name).length;

  it('兩邊都沒變的同步不讀照片，也不重讀其他資料', async () => {
    await engine.runSync();
    expect(count('highlightEntries')).toBe(0);
    expect(count('children')).toBe(0);
  });

  it('只改文字時不讀照片，修改照樣上傳', async () => {
    await putRecord('children', { ...child, name: '改名' });
    await engine.runSync();
    expect(count('highlightEntries')).toBe(0);
    expect(fileOf(drive, child.uid)[1].payload.name).toBe('改名');
  });

  it('漏記變動（例如另一個舊版分頁寫入）時，不會拿舊資料去刪雲端', async () => {
    const h = await addHighlightEntry({ reportId: report.id, caption: '新的', photos: [{ photoUid: 'p2', width: 1, height: 1, blob: new Blob(['d'], { type: 'image/jpeg' }) }] });
    await engine.runSync();
    // 這個分頁的記錄停在舊的樣子：把標記還原成新增之前會看到的值，內容則已經多一筆。
    const keys = Object.keys(localStorage).filter(k => k.includes('written'));
    const marks = keys.map(k => [k, localStorage.getItem(k)]);
    await engine.runSync();
    const extra = await runRequest('highlightEntries', 'readonly', s => s.get(h.id));
    await runRequest('highlightEntries', 'readwrite', s => s.put({ ...extra, caption: '舊版分頁改的', updatedAt: '2027-01-01T00:00:00.000Z' }));
    marks.forEach(([k, v]) => localStorage.setItem(k, v));
    editInCloud(drive, h.uid, { caption: '別台改的' });
    await engine.runSync();
    const now = await runRequest('highlightEntries', 'readonly', s => s.get(h.id));
    expect(now.caption).toBe('舊版分頁改的'); // 衝突沒答案 → 兩邊都不動，而不是被雲端蓋掉
    expect([...drive.photos.values()].sort()).toEqual(['p1', 'p2']);
  });
});
