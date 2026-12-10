import '../../mcp/env.mjs';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runTool } from '../../mcp/runTool.mjs';
import { createUndoLog, memoryBackend } from '../../mcp/undo.mjs';
import { addChild, listChildren, clearAllData } from '../../src/storage/db.js';
import { putRecord, addRecord } from '../../src/storage/dbCore.js';

function setup(syncs) {
  const syncNow = vi.fn(async () => syncs.shift() ?? { ok: true, conflicts: [] });
  const session = { syncNow, ensureFresh: async () => ({ stale: false }) };
  return { ctx: { session, undoLog: createUndoLog({ backend: memoryBackend() }) }, syncNow };
}
const ok = { ok: true, conflicts: [] };
const writer = name => ({ name: 'add_child', kind: 'write', input: {}, run: async () => { await addChild({ name, birthDate: '2025-01-01' }); return { done: true }; } });
const driveLikeBackend = () => { const items = []; return { items, write: async e => void items.push(structuredClone(e)), index: async () => items.map((e, i) => ({ key: i, id: e.id, time: e.time })), load: async k => items[k], remove: async () => {} }; };

describe('runTool 寫入', () => {
  beforeEach(clearAllData);

  it('寫入後有同步並回傳 undoId', async () => {
    const { ctx, syncNow } = setup([ok, ok]);
    const r = await runTool(writer('小明'), {}, ctx);
    expect(syncNow).toHaveBeenCalledTimes(2);
    expect(r.done).toBe(true);
    expect((await ctx.undoLog.list())[0].id).toBe(r.undoId);
  });
  it('寫入前同步失敗就不寫', async () => {
    const { ctx } = setup([{ ok: false, reason: '無法連到 Google Drive', conflicts: [] }]);
    const r = await runTool(writer('小明'), {}, ctx);
    expect(r.error).toBe('無法連到 Google Drive');
    expect(await listChildren()).toEqual([]);
  });
  it('寫入後同步失敗仍存復原紀錄', async () => {
    const { ctx } = setup([ok, { ok: false, reason: '無法連到 Google Drive', conflicts: [] }]);
    const r = await runTool(writer('小明'), {}, ctx);
    expect(r.error).toBeTruthy();
    expect((await ctx.undoLog.list())[0].id).toBe(r.undoId);
  });
  it('有今天時提醒但照寫', async () => {
    const { ctx } = setup([ok, ok]);
    const r = await runTool(writer('今天來的小明'), {}, ctx);
    expect(r.todayWarning).toContain('今天');
    expect(await listChildren()).toHaveLength(1);
  });
  it('衝突時附上說明', async () => {
    const { ctx } = setup([ok, { ok: true, conflicts: [{ uid: 'x', store: 'children', fields: ['name'] }] }]);
    const r = await runTool(writer('小明'), {}, ctx);
    expect(r.notice).toContain(r.undoId);
  });
  it('undo_write 可復原，且這次復原也能被復原', async () => {
    const { ctx } = setup([]);
    const undo = { name: 'undo_write', kind: 'undo' };
    const w = await runTool(writer('小明'), {}, ctx);
    const u = await runTool(undo, { undoId: w.undoId }, ctx);
    expect(u.ok).toBe(true);
    expect(await listChildren()).toEqual([]);
    await runTool(undo, { undoId: u.undoId }, ctx);
    expect((await listChildren()).map(c => c.name)).toEqual(['小明']);
  });
  it('undo_write 找不到紀錄時回報原因', async () => {
    const { ctx } = setup([]);
    expect(await runTool({ name: 'undo_write', kind: 'undo' }, { undoId: 'nope' }, ctx)).toMatchObject({ ok: false });
  });

  it('同時兩個呼叫依序執行', async () => {
    const { ctx } = setup([]);
    const marks = [];
    const slow = id => ({ name: 't', kind: 'read', input: {}, run: async () => { marks.push(`s${id}`); await new Promise(r => setTimeout(r, 20)); marks.push(`e${id}`); return {}; } });
    await Promise.all([runTool(slow(1), {}, ctx), runTool(slow(2), {}, ctx)]);
    expect(marks).toEqual(['s1', 'e1', 's2', 'e2']);
  });
  it('有衝突時復原紀錄只存一筆（含衝突）', async () => {
    const { ctx } = setup([ok, { ok: true, conflicts: [{ uid: 'x', store: 'children', fields: ['name'] }] }]);
    ctx.undoLog = createUndoLog({ backend: driveLikeBackend() });
    await runTool(writer('小明'), {}, ctx);
    const list = await ctx.undoLog.list();
    expect(list).toHaveLength(1);
    expect(list[0].conflicts).toHaveLength(1);
  });
  it('寫入後同步丟錯仍只存一筆', async () => {
    const { ctx, syncNow } = setup([ok]);
    syncNow.mockImplementationOnce(async () => ok).mockImplementationOnce(async () => { throw new Error('網路斷了'); });
    ctx.undoLog = createUndoLog({ backend: driveLikeBackend() });
    await expect(runTool(writer('小明'), {}, ctx)).rejects.toThrow('網路斷了');
    expect(await ctx.undoLog.list()).toHaveLength(1);
  });
  it('工具寫了一半才出錯仍存復原紀錄', async () => {
    const { ctx } = setup([]);
    const bad = { name: 'bad', kind: 'write', input: {}, run: async () => { await addChild({ name: '半途', birthDate: '2025-01-01' }); throw new Error('壞掉了'); } };
    const r = await runTool(bad, {}, ctx);
    expect(r.error).toBe('壞掉了');
    expect((await ctx.undoLog.list())[0].id).toBe(r.undoId);
  });
  it('沒寫任何東西的寫入不存復原紀錄也不再同步', async () => {
    const { ctx, syncNow } = setup([]);
    const noop = { name: 'add_child', kind: 'write', input: {}, run: async () => ({ alreadyExisted: true }) };
    const r = await runTool(noop, {}, ctx);
    expect(r).toEqual({ alreadyExisted: true });
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(await ctx.undoLog.list()).toEqual([]);
  });

});

describe('閒置後第一次下載資料的提示', () => {
  it('有提示時附在結果上，只附一次', async () => {
    let notice = '這次先從 Google Drive 下載全部資料，花了 42 秒';
    const session = { ensureFresh: async () => ({ stale: false }), takeStartupNotice: () => { const n = notice; notice = null; return n; } };
    const read = { name: 'list_children', kind: 'read', input: {}, run: async () => ({ children: [] }) };
    const first = await runTool(read, {}, { session });
    const second = await runTool(read, {}, { session });
    expect(first.startupNotice).toContain('42 秒');
    expect(second.startupNotice).toBeUndefined();
  });
});

describe('閒置後第一次下載太久', () => {
  it('超過等待時間先回覆請稍後再試，下載完成前再問也一樣，完成後照常回覆', async () => {
    let finish, downloads = 0;
    let download = null;
    const session = {
      isWarm: () => false,
      // Like the real session: one download; once warm, ensureFresh is instant.
      ensureFresh: () => session.isWarm() ? Promise.resolve({ stale: false })
        : (download ??= (downloads++, new Promise(r => { finish = () => { session.isWarm = () => true; r({ stale: false }); }; }))),
    };
    const read = { name: 'list_children', kind: 'read', input: {}, run: async () => ({ children: [] }) };
    const first = await runTool(read, {}, { session, warmupWaitMs: 10 });
    expect(first.warmingUp).toBe(true);
    expect(first.message).toContain('再試');
    expect((await runTool(read, {}, { session, warmupWaitMs: 10 })).warmingUp).toBe(true);
    finish();
    expect((await runTool(read, {}, { session, warmupWaitMs: 10 })).children).toEqual([]);
    expect(downloads).toBe(1);
  });
  it('第一次下載在等待時間內完成就照常回覆', async () => {
    const session = { isWarm: () => false, ensureFresh: async () => { session.isWarm = () => true; return { stale: false }; } };
    const read = { name: 'list_children', kind: 'read', input: {}, run: async () => ({ children: [1] }) };
    expect((await runTool(read, {}, { session, warmupWaitMs: 1000 })).children).toEqual([1]);
  });
});
