import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findByUid } from '../records.mjs';
import { listChildren, listFormsForChild, listEntriesForForm } from '../../src/storage/db.js';
import {
  listParentReportsForChild, listCoursePlanEntriesForReport, listCourseOccurrencesForEntry,
  listDevelopmentRecordEntriesForReport, listBehaviorObservationsForReport, listHighlightEntriesForReport,
} from '../../src/storage/parentReportDb.js';
import { listMonthlyCoursePlans, listPlanSlotsForPlan, listPlanSlotItems, listChildItemOverridesForPlan } from '../../src/storage/monthlyPlanDb.js';
import { loadIndicatorProgress } from '../../src/domain/indicatorProgress.js';
import { INDICATORS, TIERS } from '../../src/data/indicators.js';
import { runRequest } from '../../src/storage/dbCore.js';

const uidArg = z.string().describe('紀錄的 uid（從其他讀取工具取得）');
const need = async (store, uid, what) => {
  const row = await findByUid(store, uid);
  if (!row) throw new Error(`找不到${what} ${uid}`);
  return row;
};
const uidOf = async (store, id) => (await runRequest(store, 'readonly', s => s.get(id)))?.uid;

const childSummary = c => ({ uid: c.uid, name: c.name, birthDate: c.birthDate });

async function parentReportView(report) {
  const entries = await listCoursePlanEntriesForReport(report.id);
  const codeById = new Map(entries.map(e => [e.id, e.indicatorCode]));
  return {
    uid: report.uid, tier: report.tier, period: report.period,
    coursePlan: await Promise.all(entries.map(async e => ({
      uid: e.uid, activityName: e.activityName, indicatorCode: e.indicatorCode,
      occurrences: (await listCourseOccurrencesForEntry(e.id)).map(o => ({
        uid: o.uid, date: o.date, status: o.status, note: o.note, absent: !!o.absent, courseChanged: !!o.courseChanged,
      })),
    }))),
    developmentRecords: (await listDevelopmentRecordEntriesForReport(report.id)).map(d => ({
      uid: d.uid, domain: d.domain, narrative: d.narrative,
      indicatorCodes: (d.courseEntryIds || []).map(id => codeById.get(id)).filter(Boolean),
    })),
    behaviorObservations: (await listBehaviorObservationsForReport(report.id)).map(b => ({ uid: b.uid, title: b.title, narrative: b.narrative })),
    highlights: (await listHighlightEntriesForReport(report.id)).map(h => ({
      uid: h.uid, caption: h.caption, captionGroups: h.captionGroups ?? null, photoCount: h.photos.length,
    })),
  };
}

// Narratives the teachers wrote, as plain text with the indicator they belong to.
async function collectExamples(child) {
  const out = [];
  const reports = await listParentReportsForChild(child.id);
  for (const r of reports) {
    const entries = await listCoursePlanEntriesForReport(r.id);
    const codeById = new Map(entries.map(e => [e.id, e.indicatorCode]));
    for (const e of entries) {
      for (const o of await listCourseOccurrencesForEntry(e.id)) {
        if (o.note) out.push({ source: '課程計畫說明', indicatorCode: e.indicatorCode, text: o.note });
      }
    }
    for (const d of await listDevelopmentRecordEntriesForReport(r.id)) {
      if (d.narrative) out.push({ source: '適性發展紀錄', indicatorCode: (d.courseEntryIds || []).map(id => codeById.get(id)).find(Boolean) ?? null, domain: d.domain, text: d.narrative });
    }
    for (const b of await listBehaviorObservationsForReport(r.id)) {
      if (b.narrative) out.push({ source: '行為觀察', indicatorCode: null, text: `${b.title}：${b.narrative}` });
    }
  }
  for (const f of await listFormsForChild(child.id)) {
    for (const e of await listEntriesForForm(f.id)) if (e.note) out.push({ source: '總表備註', indicatorCode: e.indicatorCode, text: e.note });
  }
  return out;
}

const read = (name, description, input, run) => ({ name, description, input, kind: 'read', run });

export const readTools = [
  read('list_children', '列出所有幼兒（uid、姓名、生日）。一開始先用它找到要處理的幼兒。', {},
    async () => ({ children: (await listChildren()).map(childSummary) })),

  read('get_child_overview', '看某位幼兒有哪些總表、適性紀錄（家長版）與月計畫。要找該幼兒某份紀錄的 uid 時使用。', { uid: uidArg },
    async ({ uid }) => {
      const child = await need('children', uid, '幼兒');
      const plans = (await listMonthlyCoursePlans()).filter(p => p.childIds.includes(child.id));
      return {
        child: childSummary(child),
        assessmentForms: (await listFormsForChild(child.id)).map(f => ({ uid: f.uid, tier: f.tier, period: f.period })),
        parentReports: (await listParentReportsForChild(child.id)).map(r => ({ uid: r.uid, tier: r.tier, period: r.period })),
        monthlyPlans: plans.map(p => ({ uid: p.uid, period: p.period, tier: p.childTiers[child.id] })),
      };
    }),

  read('get_assessment_form', '讀取一份適性總表（C表）的所有觀察紀錄（指標、日期、狀態、備註）。', { uid: uidArg },
    async ({ uid }) => {
      const form = await need('forms', uid, '總表');
      return {
        uid, tier: form.tier, period: form.period,
        entries: (await listEntriesForForm(form.id)).map(e => ({ uid: e.uid, indicatorCode: e.indicatorCode, date: e.date, status: e.status, note: e.note, activityName: e.activityName })),
      };
    }),

  read('get_parent_report', '讀取一份適性紀錄（家長版）：課程計畫、適性發展紀錄、行為觀察、點滴分享（只有文字與照片張數，沒有照片）。寫敘述前先讀它。', { uid: uidArg },
    async ({ uid }) => parentReportView(await need('parentReports', uid, '適性紀錄')) ),

  read('get_monthly_plan', '讀取一份月計畫：每週每天的活動項目、各項目屬於哪位幼兒，以及未達成／請假標記。', { uid: uidArg },
    async ({ uid }) => {
      const plan = await need('monthlyCoursePlans', uid, '月計畫');
      const marks = await listChildItemOverridesForPlan(plan.id);
      const slots = [];
      for (const s of await listPlanSlotsForPlan(plan.id)) {
        const items = [];
        const view = async (i, childId, itemUid) => {
          const m = marks.find(o => o.itemId === i.id && o.childId === childId);
          items.push({
            uid: itemUid, indicatorCode: i.indicatorCode, activityName: i.activityName, indicatorText: i.indicatorText,
            childUid: await uidOf('children', childId), notAchieved: !!m?.notAchieved, replaced: !!m?.replaced, replacementText: m?.replacementText ?? '',
          });
        };
        for (const i of await listPlanSlotItems(s.id)) {
          if (i.childId !== undefined) { await view(i, i.childId, i.uid); continue; }
          // Old tier-shared item: shown as the per-child copies the next write will make (a read never writes).
          for (const childId of plan.childIds.filter(id => plan.childTiers[id] === s.tier)) {
            const childUid = await uidOf('children', childId);
            await view(i, childId, `${i.uid}~${childUid}`);
          }
        }
        slots.push({ uid: s.uid, tier: s.tier, weekIndex: s.weekIndex, weekday: s.weekday, items });
      }
      return { uid, period: plan.period, childUids: await Promise.all(plan.childIds.map(id => uidOf('children', id))), slots };
    }),

  read('list_indicators', '查發展指標（代碼、說明、活動名稱）。可用年齡層（Ⅰ–Ⅵ）或領域篩選；寫紀錄要引用指標時使用。',
    { tier: z.enum(TIERS.map(t => t.code)).optional(), domain: z.coerce.number().int().optional().describe('領域代號（數字）') },
    async ({ tier, domain }) => ({
      indicators: INDICATORS.filter(i => (!tier || i.tier === tier) && (!domain || i.domain === domain))
        .map(({ code, tier, domain, domainName, description, activityName }) => ({ code, tier, domain, domainName, description, activityName })),
    })),

  read('get_indicator_progress', '看某位幼兒每個指標的進度（achieved 已達成／developing 未達成），沒列出的就是還沒做過。', { childUid: uidArg },
    async ({ childUid }) => {
      const child = await need('children', childUid, '幼兒');
      const progress = (await loadIndicatorProgress([child.id])).get(child.id);
      return { progress: Object.fromEntries(progress) };
    }),

  read('find_writing_examples', '找老師過去寫過的敘述當寫作範例（只有文字）。可指定指標代碼或某位幼兒。起草敘述前使用，模仿語氣。',
    { indicatorCode: z.string().optional(), childUid: z.string().optional(), limit: z.number().int().positive().default(10) },
    async ({ indicatorCode, childUid, limit = 10 }) => {
      const children = childUid ? [await need('children', childUid, '幼兒')] : await listChildren();
      const all = [];
      for (const c of children) all.push(...await collectExamples(c));
      return { examples: all.filter(e => !indicatorCode || e.indicatorCode === indicatorCode).slice(0, limit) };
    }),

  read('get_writing_guide', '讀取寫作規則。起草任何敘述（發展紀錄、行為觀察、說明）之前必須先讀。', {},
    async () => ({ guide: await readFile(join(import.meta.dirname, '..', '寫作規則.md'), 'utf8') })),

  read('list_recent_writes', '列出最近由 AI 寫入的紀錄（含復原紀錄編號 undoId），要復原前先看這裡。',
    { limit: z.number().int().positive().default(20) },
    async ({ limit = 20 }, { undoLog }) => ({
      writes: (await undoLog.list({ limit })).map(e => ({ undoId: e.id, time: e.time, tool: e.tool, args: e.args, changeCount: e.changes.length })),
    })),

  { name: 'undo_write', kind: 'undo', input: { undoId: z.string() },
    description: '復原一次 AI 的寫入（用 list_recent_writes 找 undoId）。若老師之後改過那些紀錄就不會復原，會回報原因。',
    run: async () => { throw new Error('由 runTool 處理'); } },
];
