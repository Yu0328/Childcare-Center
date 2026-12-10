import '../../mcp/env.mjs';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import JSZip from 'jszip';
import { tools } from '../../mcp/tools/index.mjs';
import { runTool } from '../../mcp/runTool.mjs';
import { createUndoLog, memoryBackend } from '../../mcp/undo.mjs';
import { clearAllData, listChildren, listFormsForChild, listEntriesForForm } from '../../src/storage/db.js';
import { addHighlightEntry, listCourseOccurrencesForEntry, listCoursePlanEntriesForReport } from '../../src/storage/parentReportDb.js';
import { generateDocxBlob } from '../../src/export/docxExport.js';
import { getIndicatorsForTier, tierFormLabel } from '../../src/data/indicators.js';
import { findByUid } from '../../mcp/records.mjs';
import { blobToArrayBuffer } from '../../src/storage/dbCore.js';

const tool = name => tools.find(t => t.name === name);
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
let uploads, downloadPhoto, ctx;
const call = (name, args = {}) => runTool(tool(name), args, ctx);
const period = { year: 115, month: 11 };

beforeEach(async () => {
  await clearAllData();
  uploads = [];
  downloadPhoto = vi.fn(async () => new Blob([JPEG], { type: 'image/jpeg' }));
  ctx = {
    session: {
      ensureFresh: async () => ({ stale: false }), syncNow: async () => ({ ok: true, conflicts: [] }),
      photoFileIds: new Map([['p-1', 'file-p-1']]), drive: { downloadPhoto },
    },
    undoLog: createUndoLog({ backend: memoryBackend() }),
    mcpFolders: { uploadFile: async (sub, name, bytes, mimeType) => { uploads.push({ sub, name, bytes, mimeType }); return { fileId: 'x', webViewLink: 'https://drive/x' }; } },
  };
});

async function reportWithPlan(childName) {
  const c = await call('add_child', { name: childName, birthDate: '2025-03-01' });
  const r = await call('add_parent_report', { childUid: c.uid, tier: 'Ⅳ', period });
  return { c, r };
}

const sig = e => JSON.stringify([e.indicatorCode, e.date, e.status, e.note]);

describe('彙整、套用、匯入與匯出', () => {
  it('彙整後總表有對應的觀察紀錄', async () => {
    const { c, r } = await reportWithPlan('小明');
    await call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'Ⅳ-1-1', occurrences: [
      { date: '2026-11-04', status: 'developing', note: '再練習' }, { date: '2026-11-05', absent: true },
    ] });
    const out = await call('aggregate_to_assessment_form', { reportUids: [r.uid] });
    expect(out.uid).toBeTruthy();
    expect(out.written).toBe(2);
    const form = await findByUid('forms', out.uid);
    const entries = await listEntriesForForm(form.id);
    expect(entries.map(sig).sort()).toEqual([
      sig({ indicatorCode: 'Ⅳ-1-1', date: '2026-11-04', status: 'developing', note: '再練習' }),
      sig({ indicatorCode: 'Ⅳ-1-1', date: '2026-11-05', status: 'absent', note: '' }),
    ].sort());
    // merging the same report again skips the duplicates
    const again = await call('aggregate_to_assessment_form', { reportUids: [r.uid], targetFormUid: out.uid });
    expect(again).toMatchObject({ uid: out.uid, written: 0, skippedDuplicates: 2 });
  });

  it('套用課程計畫後○△重設', async () => {
    const { r: target } = await reportWithPlan('小明');
    const { r: source } = await reportWithPlan('小華');
    await call('add_course_plan_entry', { reportUid: target.uid, indicatorCode: 'Ⅳ-2-1' });
    await call('add_course_plan_entry', { reportUid: source.uid, indicatorCode: 'Ⅳ-1-1', occurrences: [
      { date: '2026-11-04', status: 'developing', note: '說明' }, { date: '2026-11-05', courseChanged: true },
    ] });
    const other = await reportWithPlan('小美');
    await call('update_parent_report', { uid: other.r.uid, period: { year: 115, month: 10 } });
    await call('add_course_plan_entry', { reportUid: other.r.uid, indicatorCode: 'Ⅳ-1-2' });
    await expect(call('copy_course_plan', { targetReportUid: target.uid, sourceReportUid: other.r.uid })).rejects.toThrow();

    await call('copy_course_plan', { targetReportUid: target.uid, sourceReportUid: source.uid });
    const entries = await listCoursePlanEntriesForReport((await findByUid('parentReports', target.uid)).id);
    expect(entries.map(e => e.indicatorCode)).toEqual(['Ⅳ-1-1']);
    const occ = await listCourseOccurrencesForEntry(entries[0].id);
    expect(occ.map(o => [o.date, o.status, o.absent, o.courseChanged, o.note]).sort()).toEqual([
      ['2026-11-04', 'developed', false, false, '說明'], ['2026-11-05', 'developed', false, false, ''],
    ]);
  });

  it('套用月計畫只換目標幼兒', async () => {
    const a = await call('add_child', { name: '小明', birthDate: '2025-03-01' });
    const b = await call('add_child', { name: '小華', birthDate: '2025-04-01' });
    const d = await call('add_child', { name: '小美', birthDate: '2025-05-01' });
    const p = await call('add_monthly_plan', { period, childUids: [a.uid, b.uid, d.uid] });
    await call('add_plan_item', { planUid: p.uid, childUid: b.uid, weekIndex: 2, weekday: 3, activityName: '小華的活動' });
    await call('add_plan_item', { planUid: p.uid, childUid: d.uid, weekIndex: 2, weekday: 3, activityName: '小美的活動' });
    const items = plan => plan.slots.flatMap(s => s.items);
    const before = items(await call('get_monthly_plan', { uid: p.uid }));
    await call('copy_monthly_plan', { planUid: p.uid, targetChildUid: a.uid, sourceChildUid: b.uid });
    const after = items(await call('get_monthly_plan', { uid: p.uid }));
    const names = (list, uid) => list.filter(i => i.childUid === uid).map(i => i.activityName).sort();
    expect(names(after, a.uid)).toEqual(names(before, b.uid));
    expect(names(after, b.uid)).toEqual(names(before, b.uid));
    expect(names(after, d.uid)).toEqual(names(before, d.uid));
    await expect(call('copy_monthly_plan', { planUid: p.uid, targetChildUid: a.uid, sourceChildUid: a.uid })).rejects.toThrow();
  });

  it('匯入自己匯出的 Word 能還原', async () => {
    const c = await call('add_child', { name: '王小明', birthDate: '2024-11-20' });
    const f = await call('add_assessment_form', { childUid: c.uid, tier: 'Ⅳ', period });
    await call('add_observation', { formUid: f.uid, indicatorCode: 'Ⅳ-1-1', date: '2026-11-04', status: 'developed', note: '自己拿湯匙' });
    await call('add_observation', { formUid: f.uid, indicatorCode: 'Ⅳ-1-1', date: '2026-11-11', status: 'developing', note: '' });
    await call('add_observation', { formUid: f.uid, indicatorCode: 'Ⅳ-2-1', date: '2026-11-12', status: 'absent', note: '' });
    const child = await findByUid('children', c.uid);
    const form = await findByUid('forms', f.uid);
    const entries = await listEntriesForForm(form.id);
    const blob = await generateDocxBlob({ child, form, indicators: getIndicatorsForTier('Ⅳ'), entries, previousTierEntries: [] });
    const base64 = Buffer.from(await blobToArrayBuffer(blob)).toString('base64');

    await clearAllData();
    const out = await call('import_word', { base64, filename: 'x.docx' });
    expect(out.type).toBe('assessment');
    const [imported] = await listChildren();
    expect(imported).toMatchObject({ name: '王小明', birthDate: '2024-11-20', uid: out.childUid });
    const forms = await listFormsForChild(imported.id);
    expect(forms.map(x => [x.tier, x.period])).toEqual([['Ⅳ', '115年11月']]);
    expect((await listEntriesForForm(forms[0].id)).map(sig).sort()).toEqual(entries.map(sig).sort());

    // the same child again is matched, not duplicated
    await call('import_word', { base64 });
    expect(await listChildren()).toHaveLength(1);
    await expect(call('import_word', { base64: Buffer.from('not a docx').toString('base64') })).rejects.toThrow();
  });

  it('匯出的 Word 用畫面上的檔名並上傳', async () => {
    const c = await call('add_child', { name: '小明', birthDate: '2025-03-01' });
    const f = await call('add_assessment_form', { childUid: c.uid, tier: 'Ⅳ', period });
    const out = await call('export_word', { kind: 'assessment_form', uid: f.uid });
    const filename = `小明-${tierFormLabel('Ⅳ')}-115年11月.docx`;
    expect(out).toEqual({ filename, webViewLink: 'https://drive/x' });
    expect(uploads[0]).toMatchObject({ sub: '匯出', name: filename, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    expect(Buffer.from(uploads[0].bytes.slice(0, 2)).toString()).toBe('PK');

    const p = await call('add_monthly_plan', { period, childUids: [c.uid] });
    expect((await call('export_word', { kind: 'monthly_plan', uid: p.uid })).filename).toBe('115年11月課程月計畫.docx');
    await expect(call('export_word', { kind: 'parent_report', uid: f.uid })).rejects.toThrow();
  });

  it('匯出含點滴分享時會抓照片', async () => {
    const { r } = await reportWithPlan('小明');
    const rid = (await findByUid('parentReports', r.uid)).id;
    await addHighlightEntry({ reportId: rid, photos: [{ photoUid: 'p-1', width: 1, height: 1 }], caption: '玩沙' });
    const out = await call('export_word', { kind: 'parent_report', uid: r.uid });
    expect(out).toEqual({ filename: '小明-適性紀錄-115年11月.docx', webViewLink: 'https://drive/x' });
    expect(downloadPhoto).toHaveBeenCalledWith('file-p-1');
    const zip = await JSZip.loadAsync(uploads[0].bytes);
    const media = await Promise.all(Object.keys(zip.files).filter(n => n.startsWith('word/media/') && !zip.files[n].dir).map(n => zip.file(n).async('nodebuffer')));
    expect(media.some(b => b.equals(JPEG))).toBe(true);
    expect(JSON.stringify(out)).not.toContain('/9j/');
  });

  it('匯入適性紀錄與月計畫：含照片的點滴分享略過、月計畫幼兒要先存在', async () => {
    const { c, r } = await reportWithPlan('小明');
    await call('add_course_plan_entry', { reportUid: r.uid, indicatorCode: 'Ⅳ-1-1', occurrences: [{ date: '2026-11-04', status: 'developing' }] });
    const rid = (await findByUid('parentReports', r.uid)).id;
    await addHighlightEntry({ reportId: rid, photos: [{ photoUid: 'p-1', width: 1, height: 1 }], caption: '玩沙' });
    await call('export_word', { kind: 'parent_report', uid: r.uid });
    const p = await call('add_monthly_plan', { period, childUids: [c.uid] });
    await call('export_word', { kind: 'monthly_plan', uid: p.uid });
    const [rep, plan] = uploads.map(u => Buffer.from(u.bytes).toString('base64'));

    await clearAllData();
    await expect(call('import_word', { base64: plan })).rejects.toThrow(/add_child/);
    const out = await call('import_word', { base64: rep });
    expect(out).toMatchObject({ type: 'parent-report', skippedHighlights: 1 });
    const entries = await listCoursePlanEntriesForReport((await findByUid('parentReports', out.reportUid)).id);
    expect(entries.map(e => e.indicatorCode)).toEqual(['Ⅳ-1-1']);
    const imported = await call('import_word', { base64: plan });
    expect(imported).toMatchObject({ type: 'monthly-plan', childUids: [out.childUid] });
  });

  it('匯入的 Word 內容不進復原紀錄', async () => {
    const c = await call('add_child', { name: '王小明', birthDate: '2024-11-20' });
    const f = await call('add_assessment_form', { childUid: c.uid, tier: 'Ⅳ', period });
    await call('add_observation', { formUid: f.uid, indicatorCode: 'Ⅳ-1-1', date: '2026-11-04' });
    await call('export_word', { kind: 'assessment_form', uid: f.uid });
    const base64 = Buffer.from(uploads[0].bytes).toString('base64');
    await clearAllData();
    const out = await call('import_word', { base64, filename: 'a.docx' });
    const [entry] = await ctx.undoLog.list({ limit: 1 });
    expect(entry.id).toBe(out.undoId);
    expect(entry.args.filename).toBe('a.docx');
    expect(JSON.stringify(entry)).not.toContain(base64.slice(0, 200));
    expect(JSON.stringify(await call('list_recent_writes', {}))).not.toContain(base64.slice(0, 200));
    await expect(call('import_word', { base64, birthDate: '2024/11/20' })).rejects.toThrow();
  });
});
