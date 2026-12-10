import '../../mcp/env.mjs';
import { z } from 'zod';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { tools } from '../../mcp/tools/index.mjs';
import { runTool } from '../../mcp/runTool.mjs';
import { createUndoLog, memoryBackend } from '../../mcp/undo.mjs';
import { createSession } from '../../mcp/session.mjs';
import { clearAllData } from '../../src/storage/db.js';
import { addHighlightEntry } from '../../src/storage/parentReportDb.js';
import { runRequest } from '../../src/storage/dbCore.js';
import { findByUid } from '../../mcp/records.mjs';

const tool = name => tools.find(t => t.name === name);
const session = { ensureFresh: async () => ({ stale: false }), syncNow: async () => ({ ok: true, conflicts: [] }) };
const ctx = { session, undoLog: createUndoLog({ backend: memoryBackend() }) };
const call = (name, args = {}) => runTool(tool(name), args, ctx);

async function setup() {
  const c = await call('add_child', { name: '小明', birthDate: '2025-03-01' });
  const r = await call('add_parent_report', { childUid: c.uid, tier: 'Ⅳ', period: { year: 115, month: 11 } });
  return { c, r };
}

describe('適性紀錄寫入工具', () => {
  beforeEach(clearAllData);

  it('適性紀錄與課程計畫、實施日期往返', async () => {
    const { r } = await setup();
    expect((await call('get_parent_report', { uid: r.uid }))).toMatchObject({ tier: 'Ⅳ', period: '115年11月' });
    await call('update_parent_report', { uid: r.uid, tier: 'Ⅴ' });
    expect((await call('get_parent_report', { uid: r.uid })).tier).toBe('Ⅴ');

    const e = await call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'IV-1-1', occurrences: [{ date: '2026-11-03' }] });
    let rep = await call('get_parent_report', { uid: r.uid });
    expect(rep.coursePlan[0]).toMatchObject({ uid: e.uid, indicatorCode: 'Ⅳ-1-1' });
    expect(rep.coursePlan[0].activityName).toBeTruthy();
    expect(rep.coursePlan[0].occurrences).toHaveLength(1);

    await call('update_course_plan_entry', { uid: e.uid, activityName: '改名' });
    await call('set_course_occurrences', { entryUid: e.uid, occurrences: [{ date: '2026-11-04', status: 'developing' }, { date: '2026-11-05', absent: true }] });
    rep = await call('get_parent_report', { uid: r.uid });
    expect(rep.coursePlan[0].activityName).toBe('改名');
    expect(rep.coursePlan[0].occurrences.map(o => o.date).sort()).toEqual(['2026-11-04', '2026-11-05']);
    expect(rep.coursePlan[0].occurrences.find(o => o.date === '2026-11-05')).toMatchObject({ absent: true, courseChanged: false, status: 'developed' });
    expect(rep.coursePlan[0].occurrences.find(o => o.date === '2026-11-04')).toMatchObject({ absent: false, status: 'developing' });
    await call('delete_course_plan_entry', { uid: e.uid });
    expect((await call('get_parent_report', { uid: r.uid })).coursePlan).toEqual([]);
  });

  it('整批取代實施日期時沿用既有紀錄的 uid', async () => {
    const { r } = await setup();
    const e = await call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'Ⅳ-1-1', occurrences: [{ date: '2026-11-03' }, { date: '2026-11-04' }, { date: '2026-11-09' }] });
    const occ = async () => (await call('get_parent_report', { uid: r.uid })).coursePlan[0].occurrences;
    const [a, b] = await occ().then(l => ['2026-11-03', '2026-11-04'].map(d => l.find(o => o.date === d)));
    await call('set_course_occurrences', { entryUid: e.uid, occurrences: [{ date: '2026-11-03' }, { date: '2026-11-04', status: 'developing', note: '改' }, { date: '2026-11-10' }] });
    const after = await occ();
    expect(after).toHaveLength(3);
    expect(after.find(o => o.date === '2026-11-03')).toEqual(a);
    expect(after.find(o => o.date === '2026-11-04')).toMatchObject({ uid: b.uid, status: 'developing', note: '改' });
    expect(after.find(o => o.date === '2026-11-09')).toBeUndefined();
  });

  it('領域只能是畫面上有的、指標必須存在', async () => {
    const { r } = await setup();
    await expect(call('add_development_record', { reportUid: r.uid, domain: 9, narrative: 'x' })).rejects.toThrow();
    expect(z.object(tool('add_development_record').input).safeParse({ reportUid: 'x', domain: 9, narrative: 'x' }).success).toBe(false);
    await expect(call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'Ⅳ-9-99' })).rejects.toThrow();
  });

  it('請假和更換課程不能同時勾', async () => {
    const { r } = await setup();
    const e = await call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'Ⅳ-1-1' });
    await expect(call('set_course_occurrences', { entryUid: e.uid, occurrences: [{ date: '2026-11-04', absent: true, courseChanged: true }] })).rejects.toThrow();
    await expect(call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'Ⅳ-1-2', occurrences: [{ date: '2026-11-04', absent: true, courseChanged: true }] })).rejects.toThrow();
    expect(z.object(tool('set_course_occurrences').input).safeParse({ entryUid: 'x', occurrences: [{ date: '2026-11-04', absent: true, courseChanged: true }] }).success).toBe(false);
  });

  it('發展紀錄與行為觀察往返', async () => {
    const { r } = await setup();
    const e = await call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'Ⅳ-1-1' });
    const d = await call('add_development_record', { reportUid: r.uid, domain: 1, courseEntryUids: [e.uid], narrative: '寶寶很棒' });
    await call('update_development_record', { uid: d.uid, narrative: '更棒' });
    let rep = await call('get_parent_report', { uid: r.uid });
    expect(rep.developmentRecords[0]).toMatchObject({ uid: d.uid, domain: 1, narrative: '更棒' });
    await call('delete_development_record', { uid: d.uid });
    const b = await call('add_behavior_observation', { reportUid: r.uid, title: '情緒', narrative: '開心' });
    await call('update_behavior_observation', { uid: b.uid, narrative: '很開心' });
    rep = await call('get_parent_report', { uid: r.uid });
    expect(rep.developmentRecords).toEqual([]);
    expect(rep.behaviorObservations[0]).toMatchObject({ uid: b.uid, title: '情緒', narrative: '很開心' });
    await call('delete_behavior_observation', { uid: b.uid });
    expect((await call('get_parent_report', { uid: r.uid })).behaviorObservations).toEqual([]);
  });

  it('不提供刪除適性紀錄與照片的工具', () => {
    expect(tools.some(t => /delete_parent_report|photo/.test(t.name))).toBe(false);
  });

  it('captionGroups 數量不符時拒絕，相符時更新', async () => {
    const { r } = await setup();
    const rid = (await findByUid('parentReports', r.uid)).id;
    const photos = [{ photoUid: 'p1', width: 1, height: 1 }, { photoUid: 'p2', width: 1, height: 1 }];
    const h = await addHighlightEntry({ reportId: rid, photos, caption: 'a\nb', captionGroups: [{ size: 1, text: 'a' }, { size: 1, text: 'b' }] });
    await expect(call('update_highlight_text', { uid: h.uid, captionGroups: ['x'] })).rejects.toThrow();
    await expect(call('update_highlight_text', { uid: h.uid, caption: 'x' })).rejects.toThrow();
    await call('update_highlight_text', { uid: h.uid, captionGroups: ['甲', '乙'] });
    expect(await findByUid('highlightEntries', h.uid)).toMatchObject({ caption: '甲\n乙', captionGroups: [{ size: 1, text: '甲' }, { size: 1, text: '乙' }] });
  });

  it('點滴分享改文字時照片描述不變、不需要照片內容', async () => {
    const files = new Map();
    const drive = {
      ensureFolder: async () => 'folder-1',
      listCloud: async () => ({ records: new Map([...files].map(([fileId, f]) => [f.uid, { store: f.store, hash: f.hash, fileId }])), photos: new Map(), cloudNow: 'Sat, 13 Sep 2026 06:32:00 GMT' }),
      uploadRecord: async (_f, { uid, store, hash, payload, fileId }) => { const id = fileId || `file-${files.size + 1}`; files.set(id, { uid, store, hash, payload }); return { fileId: id }; },
      downloadRecord: async id => files.get(id).payload,
      uploadPhoto: vi.fn(), downloadPhoto: vi.fn(), trashFile: vi.fn(),
    };
    await runRequest('syncState', 'readwrite', s => s.clear());
    await runRequest('tombstones', 'readwrite', s => s.clear());
    localStorage.clear();
    const real = createSession({ drive });
    const { r } = await setup();
    const rid = (await findByUid('parentReports', r.uid)).id;
    const photos = [{ photoUid: 'p-1', width: 4, height: 3 }];
    const h = await addHighlightEntry({ reportId: rid, photos, caption: '舊' });
    await real.syncNow();
    const before = [...files.values()].find(f => f.uid === h.uid).payload.photos;
    expect(before).toMatchObject(photos);
    await runTool(tool('update_highlight_text'), { uid: h.uid, caption: '新' }, { session: real, undoLog: createUndoLog({ backend: memoryBackend() }) });
    const up = [...files.values()].find(f => f.uid === h.uid).payload;
    expect(up.caption).toBe('新');
    expect(up.photos).toEqual(before);
    expect(drive.trashFile).not.toHaveBeenCalled();
    expect(drive.uploadPhoto).not.toHaveBeenCalled();
  });

  it('發展紀錄不能連結別份適性紀錄的課程項目', async () => {
    const { c, r } = await setup();
    const other = await call('add_parent_report', { childUid: c.uid, tier: 'Ⅳ', period: { year: 115, month: 12 } });
    const e = await call('add_course_plan_entry', { reportUid: other.uid, indicatorCode: 'Ⅳ-1-1' });
    await expect(call('add_development_record', { reportUid: r.uid, domain: 1, courseEntryUids: [e.uid], narrative: 'x' })).rejects.toThrow();
    expect((await call('get_parent_report', { uid: r.uid })).developmentRecords).toEqual([]);
    const mine = await call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'Ⅳ-1-1' });
    const d = await call('add_development_record', { reportUid: r.uid, domain: 1, courseEntryUids: [mine.uid], narrative: 'x' });
    await expect(call('update_development_record', { uid: d.uid, courseEntryUids: [e.uid] })).rejects.toThrow();
  });

});
