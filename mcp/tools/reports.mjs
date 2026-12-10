import { z } from 'zod';
import { findByUid } from '../records.mjs';
import { need, write, toPeriod, periodArg, tierArg, dateArg, checkDate, uidArg, defined } from './forms.mjs';
import {
  addParentReport, updateParentReport,
  addCoursePlanEntry, updateCoursePlanEntry, deleteCoursePlanEntry,
  addCourseOccurrence, updateCourseOccurrence, listCourseOccurrencesForEntry, deleteCourseOccurrence,
  addDevelopmentRecordEntry, updateDevelopmentRecordEntry, deleteDevelopmentRecordEntry,
  addBehaviorObservation, updateBehaviorObservation, deleteBehaviorObservation,
  updateHighlightEntry, updateHighlightCaptionPart,
} from '../../src/storage/parentReportDb.js';
import { normalizeIndicatorCode, getIndicator, DOMAINS } from '../../src/data/indicators.js';
import { validCaptionGroups, captionFields } from '../../src/domain/highlightCaptions.js';

const occurrenceArg = z.object({
  date: dateArg,
  status: z.enum(['developed', 'developing']).default('developed').describe('developed 已發展○／developing 未達成△'),
  absent: z.boolean().default(false).describe('請假'),
  courseChanged: z.boolean().default(false).describe('更換課程（不可與請假同時為 true）'),
  note: z.string().default(''),
}).refine(o => !(o.absent && o.courseChanged), { message: '請假和更換課程不能同時勾' });

// runTool doesn't run zod, so the exclusion rule is enforced here too.
const toOccurrence = ({ date, status = 'developed', absent = false, courseChanged = false, note = '' }) => {
  if (absent && courseChanged) throw new Error('請假和更換課程不能同時勾');
  checkDate(date);
  return { date, status, absent, courseChanged, note };
};
const occurrencesArg = z.array(occurrenceArg).describe('實施日期清單');

// Like the screen: edit matching dates in place (uid kept), delete leftovers, add only new ones.
async function replaceOccurrences(entryId, occurrences) {
  const list = occurrences.map(toOccurrence); // validate everything before touching anything
  const unused = await listCourseOccurrencesForEntry(entryId);
  for (const o of list) {
    const i = unused.findIndex(x => x.date === o.date);
    if (i < 0) { await addCourseOccurrence({ entryId, ...o }); continue; }
    const [old] = unused.splice(i, 1);
    const changes = Object.fromEntries(Object.entries(o).filter(([k, v]) => (old[k] ?? (k === 'note' ? '' : false)) !== v));
    if (Object.keys(changes).length) await updateCourseOccurrence(old.id, changes);
  }
  for (const old of unused) await deleteCourseOccurrence(old.id);
}

const entryIds = async (uids, reportId) => Promise.all((uids || []).map(async u => {
  const e = await need('coursePlanEntries', u, '課程計畫項目');
  if (e.reportId !== reportId) throw new Error(`課程計畫項目 ${u} 不屬於這份適性紀錄`);
  return e.id;
}));
const domainArg = z.coerce.number().int().refine(d => DOMAINS.some(x => x.id === d), { message: '沒有這個領域' }).describe('領域代號（數字，見 list_indicators）');
const checkDomain = d => { if (!DOMAINS.some(x => x.id === Number(d))) throw new Error(`沒有領域 ${d}`); };
const knownCode = code => {
  const c = normalizeIndicatorCode(code);
  if (!getIndicator(c)) throw new Error(`找不到指標 ${code}`);
  return c;
};

export const reportTools = [
  write('add_parent_report', '為幼兒新增一份當月的適性紀錄（家長版）。', { childUid: uidArg, tier: tierArg, period: periodArg },
    async ({ childUid, tier, period }) => {
      const child = await need('children', childUid, '幼兒');
      const r = await addParentReport({ childId: child.id, tier, period: toPeriod(period) });
      return { uid: r.uid, tier: r.tier, period: r.period };
    }),

  write('update_parent_report', '修改適性紀錄的年齡層或月份。', { uid: uidArg, tier: tierArg.optional(), period: periodArg.optional() },
    async ({ uid, tier, period }) => {
      const r = await updateParentReport((await need('parentReports', uid, '適性紀錄')).id, defined({ tier, period: period && toPeriod(period) }));
      return { uid, tier: r.tier, period: r.period };
    }),

  write('add_course_plan_entry', '在適性紀錄的課程計畫表新增一個指標項目。活動名稱與指標內容不給時用該指標的官方文字；可一併帶入實施日期。',
    { reportUid: uidArg, indicatorCode: z.string(), activityName: z.string().optional(), indicatorText: z.string().optional(), occurrences: occurrencesArg.optional() },
    async ({ reportUid, indicatorCode, activityName, indicatorText, occurrences = [] }) => {
      const report = await need('parentReports', reportUid, '適性紀錄');
      const list = occurrences.map(toOccurrence);
      const code = knownCode(indicatorCode);
      const ind = getIndicator(code);
      const e = await addCoursePlanEntry({ reportId: report.id, indicatorCode: code, activityName: activityName ?? ind?.activityName ?? '', indicatorText: indicatorText ?? ind?.description ?? '' });
      for (const o of list) await addCourseOccurrence({ entryId: e.id, ...o });
      return { uid: e.uid };
    }),

  write('update_course_plan_entry', '修改課程計畫項目的指標、活動名稱或指標內容，只改有給的欄位。',
    { uid: uidArg, indicatorCode: z.string().optional(), activityName: z.string().optional(), indicatorText: z.string().optional() },
    async ({ uid, indicatorCode, ...rest }) => {
      await updateCoursePlanEntry((await need('coursePlanEntries', uid, '課程計畫項目')).id, defined({ ...rest, indicatorCode: indicatorCode && knownCode(indicatorCode) }));
      return { uid };
    }),

  write('delete_course_plan_entry', '刪除課程計畫項目（連同它的實施日期；可用 undo_write 復原）。', { uid: uidArg },
    async ({ uid }) => {
      await deleteCoursePlanEntry((await need('coursePlanEntries', uid, '課程計畫項目')).id);
      return { uid, deleted: true };
    }),

  write('set_course_occurrences', '整批取代一個課程計畫項目的實施日期。請假與更換課程不能同時為 true。',
    { entryUid: uidArg, occurrences: occurrencesArg },
    async ({ entryUid, occurrences }) => {
      await replaceOccurrences((await need('coursePlanEntries', entryUid, '課程計畫項目')).id, occurrences);
      return { uid: entryUid, count: occurrences.length };
    }),

  write('add_development_record', '新增一筆適性發展紀錄（某領域的敘述），可連結本份紀錄的課程計畫項目。',
    { reportUid: uidArg, domain: domainArg, courseEntryUids: z.array(uidArg).default([]), narrative: z.string() },
    async ({ reportUid, domain, courseEntryUids = [], narrative }) => {
      checkDomain(domain);
      const report = await need('parentReports', reportUid, '適性紀錄');
      const d = await addDevelopmentRecordEntry({ reportId: report.id, domain, courseEntryIds: await entryIds(courseEntryUids, report.id), narrative });
      return { uid: d.uid };
    }),

  write('update_development_record', '修改適性發展紀錄的領域、連結的項目或敘述，只改有給的欄位。',
    { uid: uidArg, domain: domainArg.optional(), courseEntryUids: z.array(uidArg).optional(), narrative: z.string().optional() },
    async ({ uid, domain, courseEntryUids, narrative }) => {
      if (domain !== undefined) checkDomain(domain);
      const d = await need('developmentRecordEntries', uid, '適性發展紀錄');
      await updateDevelopmentRecordEntry(d.id, defined({ domain, narrative, courseEntryIds: courseEntryUids && await entryIds(courseEntryUids, d.reportId) }));
      return { uid };
    }),

  write('delete_development_record', '刪除一筆適性發展紀錄（可用 undo_write 復原）。', { uid: uidArg },
    async ({ uid }) => {
      await deleteDevelopmentRecordEntry((await need('developmentRecordEntries', uid, '適性發展紀錄')).id);
      return { uid, deleted: true };
    }),

  write('add_behavior_observation', '新增一筆行為觀察（標題與敘述）。', { reportUid: uidArg, title: z.string(), narrative: z.string() },
    async ({ reportUid, title, narrative }) => {
      const report = await need('parentReports', reportUid, '適性紀錄');
      return { uid: (await addBehaviorObservation({ reportId: report.id, title, narrative })).uid };
    }),

  write('update_behavior_observation', '修改行為觀察的標題或敘述，只改有給的欄位。', { uid: uidArg, title: z.string().optional(), narrative: z.string().optional() },
    async ({ uid, ...rest }) => {
      await updateBehaviorObservation((await need('behaviorObservations', uid, '行為觀察')).id, defined(rest));
      return { uid };
    }),

  write('delete_behavior_observation', '刪除一筆行為觀察（可用 undo_write 復原）。', { uid: uidArg },
    async ({ uid }) => {
      await deleteBehaviorObservation((await need('behaviorObservations', uid, '行為觀察')).id);
      return { uid, deleted: true };
    }),

  write('update_highlight_text', '修改點滴分享的文字，照片不會動。單一描述給 caption；有分開描述的給 captionGroups（每段文字，數量須與現有段數相同）。',
    { uid: uidArg, caption: z.string().optional(), captionGroups: z.array(z.string()).optional() },
    async ({ uid, caption, captionGroups }) => {
      const h = await need('highlightEntries', uid, '點滴分享');
      const groups = validCaptionGroups(h);
      if (captionGroups) {
        if (!groups) throw new Error('這筆點滴分享沒有分開描述，請改用 caption');
        if (captionGroups.length !== groups.length) throw new Error(`captionGroups 數量不符：現有 ${groups.length} 段，收到 ${captionGroups.length} 段`);
        // photos untouched: the record is rewritten with its stored descriptors, bytes aren't needed.
        await updateHighlightEntry(h.id, captionFields(groups.map((g, i) => ({ ...g, text: captionGroups[i] }))));
      } else if (typeof caption === 'string') {
        if (groups) throw new Error('這筆點滴分享有分開描述，請改用 captionGroups');
        await updateHighlightCaptionPart(h.id, 0, caption);
      } else throw new Error('請給 caption 或 captionGroups');
      return { uid };
    }),
];
