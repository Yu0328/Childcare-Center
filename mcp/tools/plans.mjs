import { z } from 'zod';
import { findByUid } from '../records.mjs';
import { need, write, periodArg, toPeriod, uidArg, defined } from './forms.mjs';
import { getChild } from '../../src/storage/db.js';
import {
  addMonthlyCoursePlan, updateMonthlyCoursePlan, listMonthlyCoursePlans, getMonthlyCoursePlan,
  getOrCreatePlanSlot, addPlanSlotItem, updatePlanSlotItem, deletePlanSlotItem, setChildItemOverride,
  listChildItemOverridesForPlan, deleteChildItemOverridesForChild, deleteChildOnlyItemsForChild, splitSharedItems,
} from '../../src/storage/monthlyPlanDb.js';
import { runRequest } from '../../src/storage/dbCore.js';
import { seedDefaultPlanSlots } from '../../src/domain/monthlyCoursePlan.js';
import { buildMonthlyCalendar } from '../../src/domain/monthlyCalendar.js';
import { parsePeriod } from '../../src/ui/periodFields.js';
import { suggestTier } from '../../src/domain/ageTier.js';
import { normalizeIndicatorCode, getIndicator } from '../../src/data/indicators.js';

const weeksOf = plan => {
  const { year, month } = parsePeriod(plan.period);
  if (year === null) throw new Error(`月計畫的月份讀不出來：${plan.period}`);
  return { weeks: buildMonthlyCalendar(year + 1911, month), year, month };
};

// Like the editor on open: old tier-shared items become per-child copies before anything reads or writes the plan.
async function splitPlan(plan) {
  const children = (await Promise.all(plan.childIds.filter(Boolean).map(getChild))).filter(Boolean);
  await splitSharedItems(plan, children);
}

export const needPlan = async uid => {
  const plan = await need('monthlyCoursePlans', uid, '月計畫');
  await splitPlan(plan);
  return plan;
};

// A shared item's per-child copy (`shared~child`) only exists once its plan is split, so split them all on a miss.
async function needItem(uid) {
  let item = await findByUid('planSlotItems', uid);
  if (!item && uid.includes('~')) {
    for (const p of await listMonthlyCoursePlans()) await splitPlan(p);
    item = await findByUid('planSlotItems', uid);
  }
  if (!item) throw new Error(`找不到月計畫項目 ${uid}`);
  const slot = await runRequest('planSlots', 'readonly', s => s.get(item.slotId));
  const plan = await getMonthlyCoursePlan(slot.planId);
  await splitPlan(plan);
  return { item: (await runRequest('planSlotItems', 'readonly', s => s.get(item.id))) ?? item, slot, plan };
}

const childrenByUids = async uids => {
  if (!uids.length) throw new Error('至少要有一位幼兒');
  if (new Set(uids).size !== uids.length) throw new Error('幼兒重複了');
  return Promise.all(uids.map(u => need('children', u, '幼兒')));
};
const tierAt = (child, plan) => {
  const { year, month } = parsePeriod(plan.period);
  const tier = child.birthDate && suggestTier(child.birthDate, `${year + 1911}-${String(month).padStart(2, '0')}-01`);
  if (!tier) throw new Error(`無法依年齡判斷「${child.name}」的年齡層（缺生日或超出範圍）`);
  return tier;
};

const childUidsArg = z.array(uidArg).describe('幼兒 uid，依想要的順序排列（月計畫與 Word 都照這個順序）');

export const planTools = [
  write('add_monthly_plan', '新增一份月計畫，加入指定幼兒（順序即顯示順序），並預先填入每週固定的大團體活動與節氣。年齡層依幼兒當月年齡自動判斷。',
    { period: periodArg, childUids: childUidsArg },
    async ({ period, childUids }) => {
      const children = await childrenByUids(childUids);
      const p = toPeriod(period);
      const stub = { period: p };
      const childTiers = Object.fromEntries(children.map(c => [c.id, tierAt(c, stub)]));
      const plan = await addMonthlyCoursePlan({ period: p, childIds: children.map(c => c.id), childTiers });
      await seedDefaultPlanSlots({ plan, weeks: weeksOf(plan).weeks });
      return { uid: plan.uid, period: plan.period };
    }),

  write('update_monthly_plan', '設定月計畫的幼兒名單與順序：childUids 是想要的完整名單（依順序）。新加入的幼兒會得到預設項目；移出的幼兒其項目與請假標記會一併刪除（可用 undo_write 復原）。',
    { uid: uidArg, childUids: childUidsArg },
    async ({ uid, childUids }) => {
      const plan = await needPlan(uid);
      const children = await childrenByUids(childUids);
      const newIds = children.map(c => c.id);
      const removed = plan.childIds.filter(id => !newIds.includes(id));
      const childTiers = { ...plan.childTiers };
      for (const c of children) childTiers[c.id] ??= tierAt(c, plan);
      for (const id of removed) delete childTiers[id];
      const updated = await updateMonthlyCoursePlan(plan.id, { childIds: newIds, childTiers });
      // only newcomers get presets: a child already here may have deleted one on purpose
      await seedDefaultPlanSlots({ plan: { ...updated, childIds: newIds.filter(id => !plan.childIds.includes(id)) }, weeks: weeksOf(plan).weeks });
      for (const id of removed) {
        await deleteChildItemOverridesForChild(plan.id, id);
        await deleteChildOnlyItemsForChild(plan.id, id);
      }
      return { uid, childUids };
    }),

  write('add_plan_item', '在月計畫某位幼兒的某週某天新增一個活動項目。weekIndex 是第幾週（1 起算），weekday 是星期（1=一…5=五）。給 indicatorCode 時活動名稱與指標內容預設用該指標的官方文字；沒有指標則必須給 activityName。',
    { planUid: uidArg, childUid: uidArg, weekIndex: z.number().int().min(1), weekday: z.number().int().min(1).max(5),
      indicatorCode: z.string().optional(), activityName: z.string().optional(), indicatorText: z.string().optional() },
    async ({ planUid, childUid, weekIndex, weekday, indicatorCode, activityName, indicatorText }) => {
      const plan = await needPlan(planUid);
      const child = await need('children', childUid, '幼兒');
      if (!plan.childIds.includes(child.id)) throw new Error('這位幼兒不在這份月計畫裡');
      const week = weeksOf(plan).weeks.find(w => w.weekIndex === weekIndex);
      if (!week) throw new Error(`這個月沒有第 ${weekIndex} 週`);
      if (!week.days.some(d => d.weekday === weekday)) throw new Error(`第 ${weekIndex} 週沒有星期 ${weekday}（該月的第一週或最後一週可能不完整）`);
      let code = null;
      if (indicatorCode) {
        code = normalizeIndicatorCode(indicatorCode);
        if (!getIndicator(code)) throw new Error(`找不到指標 ${indicatorCode}`);
      }
      const ind = code && getIndicator(code);
      const name = activityName ?? ind?.activityName ?? '';
      if (!code && !name) throw new Error('請給活動名稱或指標');
      const slot = await getOrCreatePlanSlot({ planId: plan.id, tier: plan.childTiers[child.id], weekIndex, weekday });
      const item = await addPlanSlotItem({ slotId: slot.id, indicatorCode: code, activityName: name, indicatorText: indicatorText ?? ind?.description ?? '', childId: child.id });
      return { uid: item.uid };
    }),

  write('update_plan_item', '修改月計畫項目的活動名稱或指標內容，只改有給的欄位。', { uid: uidArg, activityName: z.string().optional(), indicatorText: z.string().optional() },
    async ({ uid, ...rest }) => {
      const { item } = await needItem(uid);
      await updatePlanSlotItem(item.id, defined(rest));
      return { uid: item.uid };
    }),

  write('delete_plan_item', '刪除月計畫項目（連同它的未達成／請假標記；可用 undo_write 復原）。', { uid: uidArg },
    async ({ uid }) => {
      const { item } = await needItem(uid);
      await deletePlanSlotItem(item.id);
      return { uid: item.uid, deleted: true };
    }),

  write('set_plan_item_status', '設定月計畫項目的狀態：notAchieved 未達成、replaced 請假／其他活動代替（replacementText 是代替的活動）。只改有給的欄位，兩者都為 false 就清除標記。',
    { itemUid: uidArg, notAchieved: z.boolean().optional(), replaced: z.boolean().optional(), replacementText: z.string().optional() },
    async ({ itemUid, notAchieved, replaced, replacementText }) => {
      const { item, plan } = await needItem(itemUid);
      if (item.childId === undefined) throw new Error('這個項目不屬於任何幼兒');
      const old = (await listChildItemOverridesForPlan(plan.id)).find(o => o.childId === item.childId && o.itemId === item.id);
      await setChildItemOverride({
        planId: plan.id, childId: item.childId, itemId: item.id,
        notAchieved: notAchieved ?? old?.notAchieved ?? false,
        replaced: replaced ?? old?.replaced ?? false,
        replacementText: replacementText ?? old?.replacementText ?? '',
      });
      return { uid: item.uid };
    }),
];
