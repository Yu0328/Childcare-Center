import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { clearAllData, addChild, addForm, addEntry, addEntries, listEntriesForForm } from '../src/storage/db.js';
import {
  addParentReport, addCoursePlanEntry, addCourseOccurrence, addCoursePlanRows,
  listCoursePlanEntriesForReport, listCourseOccurrencesForEntry,
} from '../src/storage/parentReportDb.js';
import {
  addMonthlyCoursePlan, getOrCreatePlanSlot, addPlanSlotItem, addPlanItems, listPlanSlotsForPlan, listPlanSlotItems,
} from '../src/storage/monthlyPlanDb.js';

const withoutIdentity = ({ id, uid, updatedAt, createdAt, formId, reportId, entryId, slotId, ...fields }) => fields;
const increasing = rows => rows.every((row, i) => i === 0 || rows[i - 1].createdAt < row.createdAt);

describe('新紀錄一次寫完', () => {
  let opens;
  beforeEach(async () => {
    await clearAllData();
    opens = vi.spyOn(indexedDB, 'open');
  });
  afterEach(() => vi.restoreAllMocks());

  const opensFor = async fn => {
    opens.mockClear();
    await fn();
    return opens.mock.calls.length;
  };

  it('addEntries：內容和 addEntry 相同，建立時間依序遞增，只開一次資料庫', async () => {
    const one = await addForm({ childId: 1, tier: 'Ⅴ', period: '115年06月' });
    const many = await addForm({ childId: 1, tier: 'Ⅴ', period: '115年06月' });
    const rows = Array.from({ length: 30 }, (_, i) =>
      ({ indicatorCode: 'Ⅴ-1-6', date: '2026-06-01', status: 'developed', note: `說明${i}`, activityName: undefined }));
    for (const row of rows) await addEntry({ formId: one.id, ...row });

    expect(await opensFor(() => addEntries(many.id, rows))).toBe(1);

    const saved = await listEntriesForForm(many.id);
    expect(saved.map(withoutIdentity)).toEqual((await listEntriesForForm(one.id)).map(withoutIdentity));
    expect(increasing(saved)).toBe(true);
    expect(new Set(saved.map(row => row.uid)).size).toBe(30);
  });

  it('緊接著再加一批，排在前一批後面，不會交錯', async () => {
    const form = await addForm({ childId: 1, tier: 'Ⅴ', period: '115年06月' });
    const batch = name => Array.from({ length: 200 }, (_, i) => ({ indicatorCode: 'Ⅴ-1-6', date: '2026-06-01', status: 'developed', note: name + i }));
    await addEntries(form.id, batch('甲'));
    await addEntries(form.id, batch('乙'));
    expect((await listEntriesForForm(form.id)).map(row => row.note)).toEqual([...batch('甲'), ...batch('乙')].map(row => row.note));
  });

  it('addCoursePlanRows：每個日期掛在自己的課程下，內容和逐筆新增相同，只開兩次資料庫', async () => {
    const child = await addChild({ name: '陳小安', birthDate: '2024-06-20' });
    const one = await addParentReport({ childId: child.id, tier: 'Ⅴ', period: '115年06月' });
    const many = await addParentReport({ childId: child.id, tier: 'Ⅴ', period: '115年06月' });
    const occurrence = (date, note) => ({ date, note, status: 'developing', absent: false });
    const rows = [
      { indicatorCode: 'Ⅴ-1-6', activityName: '畫畫', occurrences: [occurrence('2026-06-03', '一'), occurrence('2026-06-01', '二')] },
      { indicatorCode: 'Ⅴ-1-7', activityName: '積木', indicatorText: '能疊高', occurrences: [] },
      { indicatorCode: 'Ⅴ-1-6', activityName: '畫畫', occurrences: [occurrence('2026-06-09', '三')] },
    ];
    for (const { occurrences, ...entry } of rows) {
      const added = await addCoursePlanEntry({ reportId: one.id, ...entry });
      for (const each of occurrences) await addCourseOccurrence({ entryId: added.id, ...each });
    }

    let returned;
    expect(await opensFor(async () => { returned = await addCoursePlanRows(many.id, rows); })).toBe(2);

    const read = async reportId => Promise.all((await listCoursePlanEntriesForReport(reportId)).map(async entry =>
      [withoutIdentity(entry), (await listCourseOccurrencesForEntry(entry.id)).map(withoutIdentity)]));
    expect(await read(many.id)).toEqual(await read(one.id));
    const saved = await listCoursePlanEntriesForReport(many.id);
    expect(returned.map(entry => entry.id)).toEqual(saved.map(entry => entry.id));
    expect(increasing(saved)).toBe(true);
    expect(increasing(await listCourseOccurrencesForEntry(saved[0].id))).toBe(true);
  });

  it('addPlanItems：用已有的格子、缺的才新增，回傳照順序的項目', async () => {
    const plan = await addMonthlyCoursePlan({ period: '115年06月', childIds: [1], childTiers: { 1: 'Ⅴ' } });
    const existing = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: 1, weekday: 1 });
    const otherTier = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅳ', weekIndex: 1, weekday: 2 });
    const reference = await addPlanSlotItem({ slotId: otherTier.id, activityName: '無指標', childId: 1 });

    const added = await addPlanItems({
      planId: plan.id, tier: 'Ⅴ', childId: 1,
      rows: [
        { weekIndex: 1, weekday: 1, activityName: '無指標' },
        { weekIndex: 1, weekday: 2, activityName: '乙', indicatorCode: 'Ⅴ-1-6', indicatorText: '字' },
        { weekIndex: 1, weekday: 2, activityName: '丙' },
      ],
    });

    expect(added.map(item => item.activityName)).toEqual(['無指標', '乙', '丙']);
    expect(withoutIdentity(added[0])).toEqual(withoutIdentity(reference));
    expect(added[0].slotId).toBe(existing.id);
    expect(added[1].slotId).toBe(added[2].slotId);
    expect(added[1].slotId).not.toBe(otherTier.id);
    expect(await listPlanSlotsForPlan(plan.id)).toHaveLength(3);
    expect(await listPlanSlotItems(added[1].slotId)).toHaveLength(2);
  });
});
