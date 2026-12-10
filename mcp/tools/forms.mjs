import { z } from 'zod';
import { findByUid } from '../records.mjs';
import { addChild, listChildren, addForm, updateForm, addEntry, updateEntry, deleteEntry } from '../../src/storage/db.js';
import { putRecord } from '../../src/storage/dbCore.js';
import { findExistingChild } from '../../src/domain/findExistingChild.js';
import { suggestTier, todayIsoDate } from '../../src/domain/ageTier.js';
import { normalizeIndicatorCode, TIERS } from '../../src/data/indicators.js';

export const need = async (store, uid, what) => {
  const row = await findByUid(store, uid);
  if (!row) throw new Error(`找不到${what} ${uid}`);
  return row;
};
export const tierArg = z.enum(TIERS.map(t => t.code)).describe('年齡層（Ⅰ–Ⅵ）');
// parsePeriod only reads a 1–3 digit 民國 year, so a 西元 year is converted (in zod and in toPeriod, since runTool skips zod).
const rocYear = y => (y > 1911 ? y - 1911 : y);
const checkYear = y => { if (!(y >= 1 && y <= 999)) throw new Error(`年份不對：${y}`); return y; };
export const periodArg = z.object({
  year: z.number().int().transform(rocYear).pipe(z.number().int().min(1).max(999)).describe('民國年（西元年會自動換算）'),
  month: z.number().int().min(1).max(12),
}).describe('紀錄月份');
export const toPeriod = ({ year, month }) => `${checkYear(rocYear(year))}年${String(month).padStart(2, '0')}月`;
const statusArg = z.enum(['developed', 'developing', 'absent', 'courseChanged']).describe('developed 已達成○／developing 未達成△／absent 請假／courseChanged 更換課程');
const realDate = s => {
  const d = new Date(`${s}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
export const checkDate = s => { if (s !== undefined && !realDate(s)) throw new Error(`日期不對：${s}（要 YYYY-MM-DD 且是真的日子）`); return s; };
export const dateArg = z.string().refine(realDate, { message: '日期要 YYYY-MM-DD 且是真的日子' }).describe('日期 YYYY-MM-DD');
export const uidArg = z.string().describe('紀錄的 uid');
export const defined = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export const write = (name, description, input, run) => ({ name, description, input, kind: 'write', run });

export const formTools = [
  write('add_child', '新增幼兒。同姓名與生日已存在時不會重複新增，直接回傳既有的並標示 alreadyExisted。',
    { name: z.string().min(1), birthDate: dateArg },
    async ({ name, birthDate }) => {
      if (birthDate === undefined) throw new Error('請給生日 birthDate');
      checkDate(birthDate);
      const existing = findExistingChild(await listChildren(), { name, birthDate });
      if (existing) return { uid: existing.uid, name: existing.name, birthDate: existing.birthDate, alreadyExisted: true };
      const c = await addChild({ name: name.trim(), birthDate });
      return { uid: c.uid, name: c.name, birthDate: c.birthDate };
    }),

  write('update_child', '修改幼兒的姓名或生日。', { uid: uidArg, name: z.string().min(1).optional(), birthDate: dateArg.optional() },
    async ({ uid, name, birthDate }) => {
      checkDate(birthDate);
      const child = await need('children', uid, '幼兒');
      const c = await putRecord('children', { ...child, ...defined({ name: name?.trim(), birthDate }) });
      return { uid, name: c.name, birthDate: c.birthDate };
    }),

  write('add_assessment_form', '為幼兒新增一份適性總表（C表）。不指定 tier 時依年齡建議。', { childUid: uidArg, tier: tierArg.optional(), period: periodArg },
    async ({ childUid, tier, period }) => {
      const child = await need('children', childUid, '幼兒');
      tier ??= suggestTier(child.birthDate, todayIsoDate());
      if (!tier) throw new Error('無法依年齡判斷年齡層，請指定 tier');
      const f = await addForm({ childId: child.id, tier, period: toPeriod(period) });
      return { uid: f.uid, tier: f.tier, period: f.period };
    }),

  write('update_assessment_form', '修改總表的年齡層或月份。', { uid: uidArg, tier: tierArg.optional(), period: periodArg.optional() },
    async ({ uid, tier, period }) => {
      const form = await need('forms', uid, '總表');
      const f = await updateForm(form.id, defined({ tier, period: period && toPeriod(period) }));
      return { uid, tier: f.tier, period: f.period };
    }),

  write('add_observation', '在總表新增一筆觀察紀錄（指標、日期、狀態、備註）。', {
    formUid: uidArg, indicatorCode: z.string(), date: dateArg, status: statusArg.default('developed'),
    note: z.string().default(''), activityName: z.string().optional(),
  }, async ({ formUid, indicatorCode, date, status = 'developed', note = '', activityName }) => {
    checkDate(date);
    const form = await need('forms', formUid, '總表');
    const e = await addEntry({ formId: form.id, indicatorCode: normalizeIndicatorCode(indicatorCode), date, status, note, activityName: activityName || undefined });
    return { uid: e.uid };
  }),

  write('update_observation', '修改總表的一筆觀察紀錄，只改有給的欄位。', {
    uid: uidArg, indicatorCode: z.string().optional(), date: dateArg.optional(), status: statusArg.optional(),
    note: z.string().optional(), activityName: z.string().optional(),
  }, async ({ uid, indicatorCode, ...rest }) => {
    checkDate(rest.date);
    const entry = await need('entries', uid, '觀察紀錄');
    await updateEntry(entry.id, defined({ ...rest, indicatorCode: indicatorCode && normalizeIndicatorCode(indicatorCode) }));
    return { uid };
  }),

  write('delete_observation', '刪除總表的一筆觀察紀錄（可用 undo_write 復原）。', { uid: uidArg },
    async ({ uid }) => {
      await deleteEntry((await need('entries', uid, '觀察紀錄')).id);
      return { uid, deleted: true };
    }),
];
