import '../../mcp/env.mjs';
import { describe, it, expect, beforeEach } from 'vitest';
import { tools } from '../../mcp/tools/index.mjs';
import { runTool } from '../../mcp/runTool.mjs';
import { createUndoLog, memoryBackend } from '../../mcp/undo.mjs';
import { clearAllData, addChild } from '../../src/storage/db.js';
import { addMonthlyCoursePlan, getOrCreatePlanSlot, addPlanSlotItem, listPlanSlotItems } from '../../src/storage/monthlyPlanDb.js';
import { findByUid } from '../../mcp/records.mjs';

const tool = name => tools.find(t => t.name === name);
const session = { ensureFresh: async () => ({ stale: false }), syncNow: async () => ({ ok: true, conflicts: [] }) };
const ctx = { session, undoLog: createUndoLog({ backend: memoryBackend() }) };
const call = (name, args = {}) => runTool(tool(name), args, ctx);
const period = { year: 115, month: 11 };
const allItems = plan => plan.slots.flatMap(s => s.items.map(i => ({ ...i, weekIndex: s.weekIndex, weekday: s.weekday, tier: s.tier })));

async function setup() {
  const a = await call('add_child', { name: '小明', birthDate: '2025-03-01' });
  const b = await call('add_child', { name: '小華', birthDate: '2025-04-01' });
  const p = await call('add_monthly_plan', { period, childUids: [a.uid, b.uid] });
  return { a, b, p };
}

describe('月計畫寫入工具', () => {
  beforeEach(clearAllData);

  it('新增月計畫、順序與預設項目往返', async () => {
    const { a, b, p } = await setup();
    let plan = await call('get_monthly_plan', { uid: p.uid });
    expect(plan.childUids).toEqual([a.uid, b.uid]);
    const items = allItems(plan);
    expect(items.length).toBeGreaterThan(0);
    expect(items.every(i => i.childUid === a.uid || i.childUid === b.uid)).toBe(true);

    await call('update_monthly_plan', { uid: p.uid, childUids: [b.uid, a.uid] });
    expect((await call('get_monthly_plan', { uid: p.uid })).childUids).toEqual([b.uid, a.uid]);

    await call('update_monthly_plan', { uid: p.uid, childUids: [b.uid] });
    plan = await call('get_monthly_plan', { uid: p.uid });
    expect(plan.childUids).toEqual([b.uid]);
    expect(allItems(plan).every(i => i.childUid === b.uid)).toBe(true);
  });

  it('項目新增、修改、刪除與狀態往返', async () => {
    const { a, p } = await setup();
    const it1 = await call('add_plan_item', { planUid: p.uid, childUid: a.uid, weekIndex: 1, weekday: 3, indicatorCode: 'IV-1-1' });
    let item = allItems(await call('get_monthly_plan', { uid: p.uid })).find(i => i.uid === it1.uid);
    expect(item).toMatchObject({ indicatorCode: 'Ⅳ-1-1', childUid: a.uid, weekIndex: 1, weekday: 3, tier: 'Ⅴ' });
    expect(item.activityName).toBeTruthy();

    await call('update_plan_item', { uid: it1.uid, activityName: '改名' });
    await call('set_plan_item_status', { itemUid: it1.uid, notAchieved: true });
    item = allItems(await call('get_monthly_plan', { uid: p.uid })).find(i => i.uid === it1.uid);
    expect(item).toMatchObject({ activityName: '改名', notAchieved: true, replaced: false });
    await call('set_plan_item_status', { itemUid: it1.uid, replaced: true, replacementText: '戶外活動' });
    item = allItems(await call('get_monthly_plan', { uid: p.uid })).find(i => i.uid === it1.uid);
    expect(item).toMatchObject({ notAchieved: true, replaced: true, replacementText: '戶外活動' });
    await call('set_plan_item_status', { itemUid: it1.uid, notAchieved: false, replaced: false });
    item = allItems(await call('get_monthly_plan', { uid: p.uid })).find(i => i.uid === it1.uid);
    expect(item).toMatchObject({ notAchieved: false, replaced: false });

    await call('delete_plan_item', { uid: it1.uid });
    expect(allItems(await call('get_monthly_plan', { uid: p.uid })).find(i => i.uid === it1.uid)).toBeUndefined();
  });

  it('新增的項目一定有 childId', async () => {
    const { a, p } = await setup();
    const r = await call('add_plan_item', { planUid: p.uid, childUid: a.uid, weekIndex: 1, weekday: 4, activityName: '玩水' });
    const row = await findByUid('planSlotItems', r.uid);
    const child = await findByUid('children', a.uid);
    expect(row.childId).toBe(child.id);
    expect(row.indicatorCode).toBeNull();
  });

  it('舊的共用項目在讀取時被分開', async () => {
    const a = await addChild({ name: '小明', birthDate: '2025-03-01', uid: 'ca' });
    const b = await addChild({ name: '小華', birthDate: '2025-04-01', uid: 'cb' });
    const plan = await addMonthlyCoursePlan({ period: '115年11月', childIds: [a.id, b.id], childTiers: { [a.id]: 'Ⅳ', [b.id]: 'Ⅳ' }, uid: 'm1' });
    const slot = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅳ', weekIndex: 1, weekday: 3, uid: 's1' });
    await addPlanSlotItem({ slotId: slot.id, indicatorCode: 'Ⅳ-1-1', activityName: '喝水', uid: 'shared' });

    const view = await call('get_monthly_plan', { uid: 'm1' });
    expect(allItems(view).map(i => [i.uid, i.childUid]).sort()).toEqual([['shared~ca', 'ca'], ['shared~cb', 'cb']]);
    // reading wrote nothing
    expect((await listPlanSlotItems(slot.id)).map(i => i.uid)).toEqual(['shared']);

    // a write against a plan splits it for real, and the shown uids are the real ones
    await call('update_plan_item', { uid: 'shared~ca', activityName: '改' });
    expect((await listPlanSlotItems(slot.id)).map(i => i.uid).sort()).toEqual(['shared~ca', 'shared~cb']);
    const after = allItems(await call('get_monthly_plan', { uid: 'm1' }));
    expect(after.find(i => i.uid === 'shared~ca').activityName).toBe('改');
    expect(after.find(i => i.uid === 'shared~cb').activityName).toBe('喝水');
  });

  it('不合理的輸入在寫入前就被擋下', async () => {
    const { a, p } = await setup();
    const before = allItems(await call('get_monthly_plan', { uid: p.uid })).length;
    await expect(call('add_plan_item', { planUid: p.uid, childUid: a.uid, weekIndex: 1, weekday: 3 })).rejects.toThrow(/活動名稱|指標/);
    await expect(call('add_plan_item', { planUid: p.uid, childUid: a.uid, weekIndex: 1, weekday: 3, indicatorCode: 'Ⅳ-9-9' })).rejects.toThrow(/指標/);
    await expect(call('add_plan_item', { planUid: p.uid, childUid: a.uid, weekIndex: 9, weekday: 3, activityName: 'x' })).rejects.toThrow(/週/);
    await expect(call('add_plan_item', { planUid: p.uid, childUid: a.uid, weekIndex: 1, weekday: 7, activityName: 'x' })).rejects.toThrow(/星期|天/);
    const other = await call('add_child', { name: '小美', birthDate: '2025-03-01' });
    await expect(call('add_plan_item', { planUid: p.uid, childUid: other.uid, weekIndex: 1, weekday: 3, activityName: 'x' })).rejects.toThrow(/不在/);
    await expect(call('update_monthly_plan', { uid: p.uid, childUids: [] })).rejects.toThrow();
    await expect(call('add_monthly_plan', { period, childUids: [] })).rejects.toThrow();
    expect(allItems(await call('get_monthly_plan', { uid: p.uid })).length).toBe(before);
  });
});
