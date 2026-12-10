import '../../mcp/env.mjs';
import { z } from 'zod';
import { describe, it, expect, beforeEach } from 'vitest';
import { tools } from '../../mcp/tools/index.mjs';
import { runTool } from '../../mcp/runTool.mjs';
import { createUndoLog, memoryBackend } from '../../mcp/undo.mjs';
import { clearAllData, listChildren } from '../../src/storage/db.js';
import { listTombstones } from '../../src/storage/syncStateDb.js';

const tool = name => tools.find(t => t.name === name);
const session = { ensureFresh: async () => ({ stale: false }), syncNow: async () => ({ ok: true, conflicts: [] }) };
const ctx = { session, undoLog: createUndoLog({ backend: memoryBackend() }) };
const call = (name, args = {}) => runTool(tool(name), args, ctx);

describe('幼兒與總表寫入工具', () => {
  beforeEach(clearAllData);

  it('add_child / update_child 往返，同名同生日不重複', async () => {
    const a = await call('add_child', { name: '小明', birthDate: '2025-03-01' });
    expect(a.alreadyExisted).toBeFalsy();
    const b = await call('add_child', { name: '小明', birthDate: '2025-03-01' });
    expect(b).toMatchObject({ uid: a.uid, alreadyExisted: true });
    expect(await listChildren()).toHaveLength(1);
    await call('update_child', { uid: a.uid, name: '小明明' });
    expect((await call('list_children')).children[0]).toMatchObject({ uid: a.uid, name: '小明明', birthDate: '2025-03-01' });
  });

  it('總表與觀察紀錄往返，代碼會正規化', async () => {
    const c = await call('add_child', { name: '小華', birthDate: '2025-03-01' });
    const f = await call('add_assessment_form', { childUid: c.uid, tier: 'Ⅳ', period: { year: 115, month: 11 } });
    expect((await call('get_child_overview', { uid: c.uid })).assessmentForms[0]).toMatchObject({ uid: f.uid, tier: 'Ⅳ', period: '115年11月' });
    await call('update_assessment_form', { uid: f.uid, tier: 'Ⅴ', period: { year: 115, month: 12 } });
    expect(await call('get_assessment_form', { uid: f.uid })).toMatchObject({ tier: 'Ⅴ', period: '115年12月' });

    const o = await call('add_observation', { formUid: f.uid, indicatorCode: 'IV-1-1', date: '2026-11-03', status: 'developing', note: '練習中' });
    let form = await call('get_assessment_form', { uid: f.uid });
    expect(form.entries[0]).toMatchObject({ uid: o.uid, indicatorCode: 'Ⅳ-1-1', status: 'developing', note: '練習中' });
    await call('update_observation', { uid: o.uid, status: 'absent' });
    form = await call('get_assessment_form', { uid: f.uid });
    expect(form.entries[0]).toMatchObject({ status: 'absent', note: '練習中', date: '2026-11-03' });
    await call('delete_observation', { uid: o.uid });
    expect((await call('get_assessment_form', { uid: f.uid })).entries).toEqual([]);
    expect((await listTombstones()).map(t => t.uid)).toContain(o.uid);
  });

  it('未給 tier 時用年齡建議', async () => {
    const c = await call('add_child', { name: '小美', birthDate: '2025-03-01' });
    const f = await call('add_assessment_form', { childUid: c.uid, period: { year: 115, month: 11 } });
    expect((await call('get_assessment_form', { uid: f.uid })).tier).toMatch(/^[ⅠⅡⅢⅣⅤⅥ]$/);
  });

  it('不合法的 status 被 zod 擋下，且沒有刪除幼兒／總表的工具', () => {
    expect(z.object(tool('add_observation').input).safeParse({ formUid: 'f', indicatorCode: 'Ⅳ-1-1', date: '2026-11-03', status: 'bad' }).success).toBe(false);
    expect(tools.some(t => /^delete_(child|assessment_form)$/.test(t.name))).toBe(false);
  });

  it('西元年自動換成民國年（zod 與直接呼叫都會）', async () => {
    const c = await call('add_child', { name: '小西', birthDate: '2025-03-01' });
    const parsed = z.object(tool('add_assessment_form').input).parse({ childUid: c.uid, tier: 'Ⅳ', period: { year: 2026, month: 11 } });
    expect(parsed.period.year).toBe(115);
    expect((await call('add_assessment_form', parsed)).period).toBe('115年11月');
    expect((await call('add_assessment_form', { childUid: c.uid, tier: 'Ⅴ', period: { year: 2026, month: 11 } })).period).toBe('115年11月');
    expect(z.object(tool('add_assessment_form').input).safeParse({ childUid: 'x', period: { year: 1000, month: 1 } }).success).toBe(false);
  });

  it('不存在的日期被擋下', async () => {
    const input = z.object(tool('add_observation').input);
    expect(input.safeParse({ formUid: 'f', indicatorCode: 'Ⅳ-1-1', date: '2026-02-31' }).success).toBe(false);
    expect(input.safeParse({ formUid: 'f', indicatorCode: 'Ⅳ-1-1', date: '2026-02-28' }).success).toBe(true);
    const c = await call('add_child', { name: '小日', birthDate: '2025-03-01' });
    const f = await call('add_assessment_form', { childUid: c.uid, tier: 'Ⅳ', period: { year: 115, month: 2 } });
    await expect(call('add_observation', { formUid: f.uid, indicatorCode: 'Ⅳ-1-1', date: '2026-02-31' })).rejects.toThrow();
  });

  it('新增幼兒一定要有生日', async () => {
    expect(z.object(tool('add_child').input).safeParse({ name: '小明' }).success).toBe(false);
    await expect(call('add_child', { name: '小明' })).rejects.toThrow();
    expect(await listChildren()).toEqual([]);
  });

});
