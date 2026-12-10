import '../../mcp/env.mjs';
import { z } from 'zod';
import { describe, it, expect, beforeEach } from 'vitest';
import { readTools } from '../../mcp/tools/read.mjs';
import { runTool } from '../../mcp/runTool.mjs';
import { createUndoLog, memoryBackend } from '../../mcp/undo.mjs';
import { addChild, addForm, addEntry, clearAllData } from '../../src/storage/db.js';
import {
  addParentReport, addCoursePlanEntry, addCourseOccurrence, addDevelopmentRecordEntry, addBehaviorObservation, addHighlightEntry,
} from '../../src/storage/parentReportDb.js';
import { addMonthlyCoursePlan, getOrCreatePlanSlot, addPlanSlotItem } from '../../src/storage/monthlyPlanDb.js';

const tool = name => readTools.find(t => t.name === name);
const session = { ensureFresh: async () => ({ stale: false }), syncNow: async () => ({ ok: true, conflicts: [] }) };
const ctx = { session, undoLog: createUndoLog({ backend: memoryBackend() }) };
const call = (name, args = {}) => runTool(tool(name), args, ctx);

async function seed() {
  const child = await addChild({ name: '小花', birthDate: '2025-01-05', uid: 'c1' });
  const form = await addForm({ childId: child.id, tier: 'Ⅳ', period: '2026-11', uid: 'f1' });
  await addEntry({ formId: form.id, indicatorCode: 'Ⅳ-1-1', date: '2026-11-03', status: 'developed', note: '自己拿杯子喝水', activityName: '喝水', uid: 'e1' });
  const report = await addParentReport({ childId: child.id, tier: 'Ⅳ', period: '2026-11', uid: 'r1' });
  const ce = await addCoursePlanEntry({ reportId: report.id, indicatorCode: 'Ⅳ-1-1', activityName: '喝水', uid: 'ce1' });
  await addCourseOccurrence({ entryId: ce.id, date: '2026-11-03', status: 'developed', note: '小花穩穩拿著杯子', uid: 'o1' });
  await addDevelopmentRecordEntry({ reportId: report.id, domain: 1, courseEntryIds: [ce.id], narrative: '小花會自己喝水', uid: 'd1' });
  await addBehaviorObservation({ reportId: report.id, title: '收玩具', narrative: '主動收玩具', uid: 'b1' });
  await addHighlightEntry({ reportId: report.id, photos: [{ photoUid: 'p1', type: 'image/jpeg', bytes: new Uint8Array([1, 2]) }], caption: '玩沙', uid: 'h1' });
  const plan = await addMonthlyCoursePlan({ period: '2026-11', childIds: [child.id], childTiers: { [child.id]: 'Ⅳ' }, uid: 'm1' });
  const slot = await getOrCreatePlanSlot({ planId: plan.id, tier: 'Ⅳ', weekIndex: 0, weekday: 1, uid: 's1' });
  await addPlanSlotItem({ slotId: slot.id, indicatorCode: 'Ⅳ-1-1', activityName: '喝水', childId: child.id, uid: 'i1' });
}

describe('讀取工具', () => {
  beforeEach(async () => { await clearAllData(); await seed(); });

  it('list_children', async () => {
    expect((await call('list_children')).children).toEqual([{ uid: 'c1', name: '小花', birthDate: '2025-01-05' }]);
  });
  it('get_child_overview', async () => {
    const r = await call('get_child_overview', { uid: 'c1' });
    expect(r.assessmentForms[0].uid).toBe('f1');
    expect(r.parentReports[0].uid).toBe('r1');
    expect(r.monthlyPlans[0]).toMatchObject({ uid: 'm1', tier: 'Ⅳ' });
  });
  it('get_assessment_form', async () => {
    const r = await call('get_assessment_form', { uid: 'f1' });
    expect(r.entries[0]).toMatchObject({ indicatorCode: 'Ⅳ-1-1', status: 'developed' });
  });
  it('get_parent_report 照片只給張數', async () => {
    const r = await call('get_parent_report', { uid: 'r1' });
    expect(r.highlights[0]).toMatchObject({ caption: '玩沙', photoCount: 1 });
    expect(JSON.stringify(r)).not.toContain('bytes');
    expect(r.developmentRecords[0].indicatorCodes).toEqual(['Ⅳ-1-1']);
    expect(r.coursePlan[0].occurrences[0].note).toBe('小花穩穩拿著杯子');
  });
  it('get_monthly_plan', async () => {
    const r = await call('get_monthly_plan', { uid: 'm1' });
    expect(r.childUids).toEqual(['c1']);
    expect(r.slots[0].items[0]).toMatchObject({ uid: 'i1', childUid: 'c1' });
  });
  it('list_indicators 可篩年齡層', async () => {
    const r = await call('list_indicators', { tier: 'Ⅳ' });
    expect(r.indicators.length).toBeGreaterThan(0);
    expect(r.indicators.every(i => i.tier === 'Ⅳ')).toBe(true);
  });
  it('list_indicators 可篩領域', async () => {
    const r = await call('list_indicators', z.object(tool('list_indicators').input).parse({ domain: 1 }));
    expect(r.indicators.length).toBeGreaterThan(0);
    expect(r.indicators.every(i => i.domain === 1)).toBe(true);
  });
  it('get_indicator_progress', async () => {
    expect((await call('get_indicator_progress', { childUid: 'c1' })).progress['Ⅳ-1-1']).toBe('achieved');
  });
  it('find_writing_examples 只回文字並可依指標篩選', async () => {
    const r = await call('find_writing_examples', { indicatorCode: 'Ⅳ-1-1', childUid: 'c1' });
    expect(r.examples.map(e => e.text)).toEqual(expect.arrayContaining(['小花會自己喝水', '自己拿杯子喝水']));
    expect((await call('find_writing_examples', { indicatorCode: 'Ⅳ-9-9' })).examples).toEqual([]);
    expect((await call('find_writing_examples', { limit: 1 })).examples).toHaveLength(1);
  });
  it('get_writing_guide', async () => {
    expect((await call('get_writing_guide')).guide).toContain('尚未訂定');
  });
  it('list_recent_writes', async () => {
    await ctx.undoLog.save({ id: 'u1', time: '2026-12-01T00:00:00.000Z', tool: 'x', args: {}, changes: [] });
    expect((await call('list_recent_writes')).writes[0]).toMatchObject({ undoId: 'u1', tool: 'x' });
  });
  it('uid 在重開後仍找得到', async () => {
    await clearAllData();
    await addChild({ name: '小花', birthDate: '2025-01-05', uid: 'c1' });
    expect((await call('get_child_overview', { uid: 'c1' })).child.name).toBe('小花');
  });
});
