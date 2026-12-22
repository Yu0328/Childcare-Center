import { addRecords } from '../storage/dbCore.js';
import { listPlanSlotsForPlan, listPlanSlotItems, itemsOnDay } from '../storage/monthlyPlanDb.js';
import { CENTER } from '../centers.js';

// A centre can name its own fixed days (src/centers.js `monthlyPlanDefaults`); Wed/Thu stay open for 適性.
const DEFAULTS = CENTER.monthlyPlanDefaults ?? [
  [1, '大團體活動'],
  [2, '節氣'],
  [5, '大團體活動'],
];

// The editor tints these days warm as "already filled in" (src/styles.css `--preset`).
export const PRESET_WEEKDAYS = new Set(DEFAULTS.map(([weekday]) => weekday));

// A pre-filled activity the teacher hasn't touched: on its own weekday, its default name, no indicator.
export function isPresetItem(item, slot) {
  return !item.indicatorCode && DEFAULTS.some(([weekday, name]) => weekday === slot.weekday && name === item.activityName);
}

// New MonthlyCoursePlans start with 大團體活動 (Monday & Friday) and 節氣 (Tuesday) pre-filled for every
// child — each their own copy, in their own tier's slot — for every week that actually has that
// weekday (a month's first/last week may be partial — see monthlyCalendar.js). A child who already
// has something on that day is skipped, so it's safe to call again later (e.g. after 管理幼兒 adds
// a child) without duplicating or overwriting anything the teacher already edited.
export async function seedDefaultPlanSlots({ plan, weeks }) {
  const slots = await listPlanSlotsForPlan(plan.id);
  const itemsBySlotId = {};
  for (const slot of slots) itemsBySlotId[slot.id] = await listPlanSlotItems(slot.id);

  const keyOf = ({ tier, weekIndex, weekday }) => `${tier}:${weekIndex}:${weekday}`;
  const slotIds = new Map(slots.map(slot => [keyOf(slot), slot.id]).reverse()); // the first of two slots on a day wins
  const days = weeks.flatMap(week => DEFAULTS
    .filter(([weekday]) => week.days.some(d => d.weekday === weekday))
    .map(([weekday, activityName]) => ({ weekIndex: week.weekIndex, weekday, activityName })));

  const newSlots = new Map();
  const wanted = [];
  for (const childId of plan.childIds) {
    const tier = plan.childTiers[childId];
    for (const { weekIndex, weekday, activityName } of days) {
      const day = { tier, weekIndex, weekday };
      if (!slotIds.has(keyOf(day))) newSlots.set(keyOf(day), { planId: plan.id, ...day });
      if (itemsOnDay(slots, itemsBySlotId, { ...day, childId }).length > 0) continue;
      wanted.push({ key: keyOf(day), activityName, childId });
    }
  }
  for (const slot of await addRecords('planSlots', [...newSlots.values()])) slotIds.set(keyOf(slot), slot.id);
  await addRecords('planSlotItems', wanted.map(({ key, activityName, childId }) =>
    ({ slotId: slotIds.get(key), indicatorCode: null, activityName, indicatorText: '', childId })));
}
