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
});
