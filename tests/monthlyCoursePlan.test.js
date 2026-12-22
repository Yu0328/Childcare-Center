import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clearAllData } from '../src/storage/db.js';
import { addMonthlyCoursePlan, getOrCreatePlanSlot, listPlanSlotItems, listPlanSlotsForPlan, addPlanSlotItem } from '../src/storage/monthlyPlanDb.js';
import { buildMonthlyCalendar } from '../src/domain/monthlyCalendar.js';
import { seedDefaultPlanSlots } from '../src/domain/monthlyCoursePlan.js';

describe('seedDefaultPlanSlots', () => {
  let plan, weeks;

  beforeEach(async () => {
    await clearAllData();
    plan = await addMonthlyCoursePlan({ period: '115年06月', childIds: [1], childTiers: { 1: 'Ⅴ' } });
    weeks = buildMonthlyCalendar(2026, 6); // 5 weeks, last week is Mon+Tue only (06/29-06/30)
  });

  it('fills every week\'s Monday and Friday with 大團體活動 and Tuesday with 節氣, for the given tier', async () => {
    await seedDefaultPlanSlots({ plan, weeks });

    for (const week of weeks) {
      const mondaySlot = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: week.weekIndex, weekday: 1 });
      const mondayItems = await listPlanSlotItems(mondaySlot.id);
      expect(mondayItems.map(i => i.activityName)).toEqual(['大團體活動']);

      const tuesdaySlot = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: week.weekIndex, weekday: 2 });
      const tuesdayItems = await listPlanSlotItems(tuesdaySlot.id);
      expect(tuesdayItems.map(i => i.activityName)).toEqual(['節氣']);

      if (!week.days.some(d => d.weekday === 5)) continue;
      const fridaySlot = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: week.weekIndex, weekday: 5 });
      const fridayItems = await listPlanSlotItems(fridaySlot.id);
      expect(fridayItems.map(i => i.activityName)).toEqual(['大團體活動']);
    }
  });

  it('gives every child their own copy, in their own tier', async () => {
    const twoTiers = await addMonthlyCoursePlan({ period: '115年07月', childIds: [1, 2, 3], childTiers: { 1: 'Ⅳ', 2: 'Ⅴ', 3: 'Ⅴ' } });
    await seedDefaultPlanSlots({ plan: twoTiers, weeks });

    const ivMonday = await getOrCreatePlanSlot({ planId: twoTiers.id, tier: 'Ⅳ', weekIndex: 1, weekday: 1 });
    expect((await listPlanSlotItems(ivMonday.id)).map(i => [i.activityName, i.childId])).toEqual([['大團體活動', 1]]);
    const vMonday = await getOrCreatePlanSlot({ planId: twoTiers.id, tier: 'Ⅴ', weekIndex: 1, weekday: 1 });
    expect((await listPlanSlotItems(vMonday.id)).map(i => i.childId).sort()).toEqual([2, 3]);
  });

  it('does not duplicate items when called again on an already-seeded tier', async () => {
    await seedDefaultPlanSlots({ plan, weeks });
    await seedDefaultPlanSlots({ plan, weeks });

    const mondaySlot = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: 1, weekday: 1 });
    expect(await listPlanSlotItems(mondaySlot.id)).toHaveLength(1);
  });

  it('幼兒變多，開資料庫的次數不變多', async () => {
    const opensFor = async childIds => {
      const p = await addMonthlyCoursePlan({ period: '115年08月', childIds, childTiers: Object.fromEntries(childIds.map(id => [id, 'Ⅴ'])) });
      const open = vi.spyOn(IDBFactory.prototype, 'open');
      await seedDefaultPlanSlots({ plan: p, weeks });
      const count = open.mock.calls.length;
      open.mockRestore();
      return count;
    };
    expect(await opensFor([1, 2, 3, 4, 5, 6, 7, 8])).toBe(await opensFor([1]));
  });

  it('加入新幼兒時用既有的格子；舊的共用項目也算那天已經有了', async () => {
    const slot = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: 1, weekday: 1 });
    await addPlanSlotItem({ slotId: slot.id, activityName: '共用的' });
    await seedDefaultPlanSlots({ plan: { ...plan, childIds: [2], childTiers: { 1: 'Ⅴ', 2: 'Ⅴ' } }, weeks });
    expect((await listPlanSlotItems(slot.id)).map(i => i.activityName)).toEqual(['共用的']);
    const slots = await listPlanSlotsForPlan(plan.id);
    expect(new Set(slots.map(s => `${s.weekIndex}:${s.weekday}`)).size).toBe(slots.length);
  });

  it('leaves a Monday item the teacher already edited untouched on a later call', async () => {
    const mondaySlot = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: 1, weekday: 1 });
    await addPlanSlotItem({ slotId: mondaySlot.id, activityName: '戶外教學', childId: 1 });

    await seedDefaultPlanSlots({ plan, weeks });

    expect((await listPlanSlotItems(mondaySlot.id)).map(i => i.activityName)).toEqual(['戶外教學']);
  });
});

describe('seedDefaultPlanSlots for a centre with its own weekly defaults', () => {
  it('uses 萬丹 defaults: Monday 戶外活動日, Tuesday 節氣 and Friday 團體課, leaving Wed/Thu for 適性', async () => {
    vi.resetModules();
    const { CENTERS } = await import('../src/centers.js');
    vi.doMock('../src/centers.js', () => ({ CENTERS, CENTER: CENTERS.find(c => c.id === 'wandan') }));
    const { seedDefaultPlanSlots: seed, PRESET_WEEKDAYS } = await import('../src/domain/monthlyCoursePlan.js');
    expect([...PRESET_WEEKDAYS]).toEqual([1, 2, 5]);
    const db = await import('../src/storage/monthlyPlanDb.js');
    await (await import('../src/storage/db.js')).clearAllData();
    const plan = await db.addMonthlyCoursePlan({ period: '115年06月', childIds: [1], childTiers: { 1: 'Ⅴ' } });

    await seed({ plan, weeks: buildMonthlyCalendar(2026, 6) });

    const names = async weekday => (await db.listPlanSlotItems(
      (await db.getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: 1, weekday })).id)).map(i => i.activityName);
    expect(await names(1)).toEqual(['戶外活動日']);
    expect(await names(2)).toEqual(['節氣']);
    expect(await names(3)).toEqual([]);
    expect(await names(4)).toEqual([]);
    expect(await names(5)).toEqual(['團體課']);
    vi.doUnmock('../src/centers.js');
  });

  it('uses 壽天 defaults: 大團體活動 on Mon/Wed/Thu, Tuesday 節氣, leaving Friday for 適性', async () => {
    vi.resetModules();
    const { CENTERS } = await import('../src/centers.js');
    vi.doMock('../src/centers.js', () => ({ CENTERS, CENTER: CENTERS.find(c => c.id === 'shoutian') }));
    const { seedDefaultPlanSlots: seed, PRESET_WEEKDAYS } = await import('../src/domain/monthlyCoursePlan.js');
    expect([...PRESET_WEEKDAYS]).toEqual([1, 2, 3, 4]);
    const db = await import('../src/storage/monthlyPlanDb.js');
    await (await import('../src/storage/db.js')).clearAllData();
    const plan = await db.addMonthlyCoursePlan({ period: '115年06月', childIds: [1], childTiers: { 1: 'Ⅴ' } });

    await seed({ plan, weeks: buildMonthlyCalendar(2026, 6) });

    const names = async weekday => (await db.listPlanSlotItems(
      (await db.getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅴ', weekIndex: 1, weekday })).id)).map(i => i.activityName);
    expect(await names(1)).toEqual(['大團體活動']);
    expect(await names(2)).toEqual(['節氣']);
    expect(await names(3)).toEqual(['大團體活動']);
    expect(await names(4)).toEqual(['大團體活動']);
    expect(await names(5)).toEqual([]);
    vi.doUnmock('../src/centers.js');
  });
});
