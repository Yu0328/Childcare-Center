import { z } from 'zod';
import { need, write, uidArg } from './forms.mjs';
import { needPlan } from './plans.mjs';
import { planCoursePlanAggregation, applyCoursePlanAggregation } from '../../src/domain/aggregateCoursePlan.js';
import { findCopySources, copyCoursePlan } from '../../src/domain/copyCoursePlan.js';
import { copyMonthlyPlan } from '../../src/domain/copyMonthlyPlan.js';
import { parseUnifiedDocxImport } from '../../src/import/unifiedDocxImport.js';
import { findExistingChild } from '../../src/domain/findExistingChild.js';
import { addChild, listChildren, getChild, addForm, addEntry, listEntriesForForm, listFormsForChild } from '../../src/storage/db.js';
import {
  addParentReport, addCoursePlanEntry, addCourseOccurrence, addDevelopmentRecordEntry, addBehaviorObservation, addHighlightEntry,
  listCoursePlanEntriesForReport, listCourseOccurrencesForEntry, listDevelopmentRecordEntriesForReport,
  listBehaviorObservationsForReport,
} from '../../src/storage/parentReportDb.js';
import {
  addMonthlyCoursePlan, getOrCreatePlanSlot, addPlanSlotItem, setChildItemOverride,
  listPlanSlotsForPlan, listPlanSlotItems, listChildItemOverridesForPlan,
} from '../../src/storage/monthlyPlanDb.js';
import { blobToArrayBuffer, runRequest } from '../../src/storage/dbCore.js';
import { generateDocxBlob } from '../../src/export/docxExport.js';
import { generateParentReportDocxBlob } from '../../src/export/parentReportDocxExport.js';
import { generateMonthlyPlanDocxBlob } from '../../src/export/monthlyPlanDocxExport.js';
import { getIndicatorsForTier, tierFormLabel, previousTier } from '../../src/data/indicators.js';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// --- 匯入: the same writes, in the same order, as each import preview view's 確認匯入 ---

// importPreviewView.js: each entry goes into a form for its own tier.
async function importAssessment(parsed, child, tier, period) {
  const byTier = new Map();
  for (const e of parsed.entries) {
    const t = e.tier ?? tier;
    if (!byTier.has(t)) byTier.set(t, []);
    byTier.get(t).push(e);
  }
  if (byTier.size === 0) byTier.set(tier, []);
  const formUids = [];
  for (const [t, list] of byTier) {
    const form = await addForm({ childId: child.id, tier: t, period, isNew: true });
    formUids.push(form.uid);
    for (const e of list) {
      await addEntry({ formId: form.id, indicatorCode: e.indicatorCode, date: e.date, status: e.status, note: e.note, activityName: e.activityName });
    }
  }
  return { formUids };
}

// parentReportImportPreviewView.js, except 點滴分享 with photos: this server never uploads photos.
async function importParentReport(parsed, child, tier, period) {
  const report = await addParentReport({ childId: child.id, tier, period, isNew: true });
  const entryIdByIndex = new Map();
  for (const [i, src] of parsed.coursePlanEntries.entries()) {
    const created = await addCoursePlanEntry({ reportId: report.id, indicatorCode: src.indicatorCode, activityName: src.activityName, indicatorText: src.indicatorText });
    entryIdByIndex.set(i, created.id);
    for (const o of src.occurrences) await addCourseOccurrence({ entryId: created.id, ...o });
  }
  for (const src of parsed.developmentRecordBlocks) {
    const courseEntryIds = src.courseEntryIndexes.filter(i => entryIdByIndex.has(i)).map(i => entryIdByIndex.get(i));
    await addDevelopmentRecordEntry({ reportId: report.id, domain: src.domain, courseEntryIds, narrative: src.narrative });
  }
  for (const src of parsed.behaviorObservations) await addBehaviorObservation({ reportId: report.id, title: src.title, narrative: src.narrative });
  let skippedHighlights = 0;
  for (const src of parsed.highlightEntries) {
    if (src.photos.length) { skippedHighlights++; continue; }
    await addHighlightEntry({ reportId: report.id, photos: [], caption: src.caption, captionGroups: src.captionGroups });
  }
  return { reportUid: report.uid, ...(skippedHighlights && { skippedHighlights, notice: `有 ${skippedHighlights} 組含照片的點滴分享沒有匯入（主機不處理照片），請老師在畫面上補` }) };
}

// monthlyPlanImportPreviewView.js: the screen preselects an existing child only on a unique name match;
// here that is required (no birthdate in a 月計畫 to create one from). Everything is resolved before any write.
async function importMonthlyPlan(parsed) {
  if (!parsed.period) throw new Error('Word 裡讀不到月計畫的月份');
  const existing = await listChildren();
  const slotsByTier = { ...parsed.slotsByTier };
  const resolved = parsed.children.map(pc => {
    const label = pc.name || '（未知姓名）';
    const matches = existing.filter(c => c.name === pc.name);
    if (matches.length !== 1) throw new Error(`「${label}」${matches.length ? '有多位同名幼兒' : '還不在系統裡'}，請先用 add_child 新增或改名後再匯入`);
    if (!pc.tier) throw new Error(`讀不出「${label}」的月齡階段`);
    if (!(pc.tier in slotsByTier) && pc.slots?.length) slotsByTier[pc.tier] = pc.slots;
    if (!(pc.tier in slotsByTier)) throw new Error(`找不到「${pc.tier}」的課程內容（${label}）`);
    return { child: matches[0], tier: pc.tier, overrides: pc.overrides };
  });
  if (!resolved.length) throw new Error('Word 裡沒有偵測到任何幼兒');
  const plan = await addMonthlyCoursePlan({
    period: parsed.period, childIds: resolved.map(r => r.child.id),
    childTiers: Object.fromEntries(resolved.map(r => [r.child.id, r.tier])), isNew: true,
  });
  const itemIdsBySlotKey = new Map();
  for (const r of resolved) {
    for (const slot of slotsByTier[r.tier] || []) {
      const s = await getOrCreatePlanSlot({ planId: plan.id, tier: r.tier, weekIndex: slot.weekIndex, weekday: slot.weekday });
      const ids = [];
      for (const item of slot.items) {
        ids.push((await addPlanSlotItem({ slotId: s.id, indicatorCode: item.indicatorCode, activityName: item.activityName, indicatorText: item.indicatorText, childId: r.child.id })).id);
      }
      itemIdsBySlotKey.set(`${r.child.id}:${slot.weekIndex}:${slot.weekday}`, ids);
    }
  }
  for (const r of resolved) {
    for (const o of r.overrides) {
      const itemId = itemIdsBySlotKey.get(`${r.child.id}:${o.weekIndex}:${o.weekday}`)?.[o.itemIndex];
      if (!itemId) continue;
      await setChildItemOverride({ planId: plan.id, childId: r.child.id, itemId, notAchieved: o.notAchieved, replaced: o.replaced, replacementText: o.replacementText });
    }
  }
  return { planUid: plan.uid, childUids: resolved.map(r => r.child.uid) };
}

// --- 匯出: the inputs each screen's 匯出 Word passes ---

// Copied from formEditorView.js (remarkEntries and its helpers aren't exported there).
const remarkKey = e => [e.indicatorCode, String(e.date ?? '').slice(5), e.status, (e.note ?? '').trim()].join('|');
async function remarkEntries(childId, tier, ownEntries, ownCodes) {
  const ownOrphaned = ownEntries.filter(e => !ownCodes.has(e.indicatorCode)).map(e => ({ ...e, isLocal: true }));
  const ownKeys = new Set(ownOrphaned.map(remarkKey));
  const prev = previousTier(tier);
  const prevForms = prev ? (await listFormsForChild(childId)).filter(f => f.tier === prev) : [];
  const prevEntries = (await Promise.all(prevForms.map(f => listEntriesForForm(f.id)))).flat()
    .filter(e => e.status === 'developing' && !ownKeys.has(remarkKey(e))).map(e => ({ ...e, isLocal: false }));
  return [...prevEntries, ...ownOrphaned];
}

const exporters = {
  async assessment_form(uid) {
    const form = await need('forms', uid, '總表');
    const child = await getChild(form.childId);
    const indicators = getIndicatorsForTier(form.tier);
    const entries = await listEntriesForForm(form.id);
    const blob = await generateDocxBlob({
      child, form, indicators, entries,
      previousTierEntries: await remarkEntries(child.id, form.tier, entries, new Set(indicators.map(i => i.code))),
    });
    return { blob, filename: `${child.name}-${tierFormLabel(form.tier)}-${form.period}.docx` };
  },
  async parent_report(uid, session) {
    const report = await need('parentReports', uid, '適性紀錄');
    const child = await getChild(report.childId);
    const coursePlanEntries = await listCoursePlanEntriesForReport(report.id);
    const courseOccurrencesByEntryId = {};
    for (const e of coursePlanEntries) courseOccurrencesByEntryId[e.id] = await listCourseOccurrencesForEntry(e.id);
    // The server keeps photo descriptors only; fetch the bytes from Drive just for this file.
    const highlightEntries = [];
    // Raw rows: listHighlightEntriesForReport drops every photo that has no bytes, i.e. all of them here.
    const rows = await runRequest('highlightEntries', 'readonly', s => s.index('by_reportId').getAll(report.id));
    rows.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '')); // same order as listHighlightEntriesForReport
    for (const h of rows) {
      const photos = [];
      for (const p of h.photos || []) {
        const fileId = session.photoFileIds.get(p.photoUid);
        if (!fileId) throw new Error('有點滴分享照片還沒同步到雲端，請老師的裝置先同步再匯出');
        photos.push({ ...p, blob: await session.drive.downloadPhoto(fileId) });
      }
      highlightEntries.push({ ...h, photos });
    }
    const blob = await generateParentReportDocxBlob({
      child, report, coursePlanEntries, courseOccurrencesByEntryId,
      developmentRecordEntries: await listDevelopmentRecordEntriesForReport(report.id),
      behaviorObservations: await listBehaviorObservationsForReport(report.id),
      highlightEntries,
    });
    return { blob, filename: `${child.name}-適性紀錄-${report.period}.docx` };
  },
  async monthly_plan(uid) {
    // Not split first (export changes no records): the exporter shows an old tier-shared item to every child of that tier.
    const plan = await need('monthlyCoursePlans', uid, '月計畫');
    const children = (await Promise.all(plan.childIds.filter(Boolean).map(getChild))).filter(Boolean);
    const slots = await listPlanSlotsForPlan(plan.id);
    const itemsBySlotId = {};
    for (const s of slots) itemsBySlotId[s.id] = await listPlanSlotItems(s.id);
    const blob = await generateMonthlyPlanDocxBlob({ plan, children, slots, itemsBySlotId, overrides: await listChildItemOverridesForPlan(plan.id) });
    return { blob, filename: `${plan.period}課程月計畫.docx` };
  },
};

export const compoundTools = [
  write('aggregate_to_assessment_form', '彙整：把同一位幼兒、同一年齡層的幾份適性紀錄課程計畫，寫成一份新的總表，或合併進既有的總表（targetFormUid）。請假／更換課程會帶過去，完全相同的紀錄會略過。回傳寫入筆數與對不到本年齡層指標、會列在備註的紀錄。',
    { reportUids: z.array(uidArg).min(1).describe('要彙整的適性紀錄 uid'), targetFormUid: uidArg.optional().describe('要合併進去的總表；不給就新建一份') },
    async ({ reportUids, targetFormUid }) => {
      if (!reportUids?.length) throw new Error('請至少給一份適性紀錄');
      const reports = await Promise.all(reportUids.map(u => need('parentReports', u, '適性紀錄')));
      const { childId, tier } = reports[0];
      if (reports.some(r => r.childId !== childId || r.tier !== tier)) throw new Error('適性紀錄必須是同一位幼兒、同一年齡層');
      let targetFormId = null;
      if (targetFormUid) {
        const form = await need('forms', targetFormUid, '總表');
        if (form.childId !== childId || form.tier !== tier) throw new Error('總表必須是同一位幼兒、同一年齡層');
        targetFormId = form.id;
      }
      const plan = await planCoursePlanAggregation({ childId, tier, reportIds: reports.map(r => r.id), targetFormId });
      const { form } = await applyCoursePlanAggregation(plan);
      return {
        uid: form.uid, tier: form.tier, period: form.period,
        written: plan.targetRowsToWrite.length, skippedDuplicates: plan.totalSkippedDuplicates,
        remarks: plan.unresolved.map(r => ({ indicatorCode: r.indicatorCode, date: r.date })),
      };
    }),

  write('copy_course_plan', '套用其他幼兒課程計畫：把目標適性紀錄的課程計畫整個換成來源的複本（日期與說明照抄，○△重設為○，請假／更換課程取消）。來源必須是別位幼兒同年齡層、同月份的適性紀錄。可用 undo_write 復原。',
    { targetReportUid: uidArg, sourceReportUid: uidArg },
    async ({ targetReportUid, sourceReportUid }) => {
      const target = await need('parentReports', targetReportUid, '適性紀錄');
      const source = (await findCopySources(target)).find(s => s.report.uid === sourceReportUid);
      if (!source) throw new Error('來源必須是別位幼兒同年齡層、同月份、有課程計畫的適性紀錄');
      await copyCoursePlan({ targetReportId: target.id, sourceReportId: source.report.id });
      return { uid: targetReportUid, copiedEntries: source.entryCount };
    }),

  write('copy_monthly_plan', '套用其他幼兒月計畫：把月計畫裡目標幼兒整個月的項目換成來源幼兒的複本（未達成／請假不複製）。其他幼兒不受影響。可用 undo_write 復原。',
    { planUid: uidArg, targetChildUid: uidArg, sourceChildUid: uidArg },
    async ({ planUid, targetChildUid, sourceChildUid }) => {
      if (targetChildUid === sourceChildUid) throw new Error('目標和來源是同一位幼兒');
      const plan = await needPlan(planUid);
      const target = await need('children', targetChildUid, '幼兒');
      const source = await need('children', sourceChildUid, '幼兒');
      if (!plan.childIds.includes(target.id) || !plan.childIds.includes(source.id)) throw new Error('兩位幼兒都必須在這份月計畫裡');
      await copyMonthlyPlan({ plan, targetChildId: target.id, sourceChildId: source.id });
      return { uid: planUid, targetChildUid, sourceChildUid };
    }),

  write('import_word', '匯入本系統格式的 Word（總表、適性紀錄或月計畫，自動判斷）。只接受 base64 的檔案內容（讀不到使用者自己放在 Drive 的檔案）。同姓名同生日的幼兒會沿用既有的；Word 裡缺姓名或生日時用 name／birthDate 補。月計畫的幼兒必須已在系統裡且姓名唯一。含照片的點滴分享不會匯入。',
    { base64: z.string().min(1).describe('.docx 檔案的 base64'), filename: z.string().optional(), name: z.string().optional().describe('覆蓋 Word 裡的幼兒姓名'), birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('覆蓋 Word 裡的生日 YYYY-MM-DD') },
    async ({ base64, filename = '匯入.docx', name, birthDate }) => {
      if (birthDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) throw new Error('birthDate 要是 YYYY-MM-DD');
      const file = new File([Buffer.from(base64, 'base64')], filename, { type: DOCX });
      const { type, parsed } = await parseUnifiedDocxImport(file);
      const warnings = parsed.warnings?.length ? { warnings: parsed.warnings } : {};
      if (type === 'monthly-plan') return { type, ...(await importMonthlyPlan(parsed)), ...warnings };
      name = (name ?? parsed.child.name ?? '').trim();
      birthDate ??= parsed.child.birthDate;
      if (!name || !birthDate) throw new Error('Word 裡讀不到幼兒姓名或生日，請用 name／birthDate 補上');
      if (!parsed.tier) throw new Error('Word 裡讀不出月齡階段');
      if (!parsed.period) throw new Error('Word 裡讀不出紀錄月份');
      const child = findExistingChild(await listChildren(), { name, birthDate }) ?? (await addChild({ name, birthDate }));
      const saved = type === 'parent-report'
        ? await importParentReport(parsed, child, parsed.tier, parsed.period)
        : await importAssessment(parsed, child, parsed.tier, parsed.period);
      return { type, childUid: child.uid, ...saved, ...warnings };
    }),

  {
    name: 'export_word', kind: 'read',
    description: '匯出 Word（跟畫面上的「匯出 Word」同樣內容與檔名），上傳到 Drive 的「育英MCP/匯出」資料夾，回傳檔名與連結。不會改動任何紀錄；適性紀錄不會先檢查「今天」字樣。',
    input: { kind: z.enum(['assessment_form', 'parent_report', 'monthly_plan']).describe('assessment_form 總表／parent_report 適性紀錄／monthly_plan 月計畫'), uid: uidArg },
    async run({ kind, uid }, { session, mcpFolders }) {
      const exporter = exporters[kind];
      if (!exporter) throw new Error(`不支援的匯出種類 ${kind}`);
      const { blob, filename } = await exporter(uid, session);
      const bytes = new Uint8Array(await blobToArrayBuffer(blob));
      const { webViewLink } = await mcpFolders.uploadFile('匯出', filename, bytes, DOCX);
      return { filename, webViewLink };
    },
  },
];
