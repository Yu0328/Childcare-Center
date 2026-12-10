import 'fake-indexeddb/auto';
import '../../mcp/env.mjs';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { startRecording, createUndoLog, memoryBackend } from '../../mcp/undo.mjs';
import { findByUid, fromPortable } from '../../mcp/records.mjs';
import { addChild, getChild, listChildren, deleteChild, addForm, deleteForm, getForm, updateForm, listFormsForChild, clearAllData } from '../../src/storage/db.js';
import { addRecord, putRecord, setWriteRecorder } from '../../src/storage/dbCore.js';

const updateChild = async (id, changes) => putRecord('children', { ...(await getChild(id)), ...changes });

async function reset() {
  setWriteRecorder(null);
  await clearAllData();
}

// Runs fn as one AI write and saves it to the log, the way a write tool will.
async function recorded(log, tool, fn) {
  const rec = startRecording();
  let changes;
  try { await fn(); } finally { changes = rec.stop(); }
  return log.save({ id: `e${Math.random().toString(36).slice(2)}`, time: new Date().toISOString(), tool, args: {}, changes });
}

describe('undo log', () => {
  let log;
  beforeEach(async () => { await reset(); log = createUndoLog({ backend: memoryBackend() }); });
  afterEach(() => setWriteRecorder(null));

  it('復原新增會刪掉該筆', async () => {
    const entry = await recorded(log, 'addChild', () => addChild({ name: '小明', birthDate: '2024-01-01' }));
    expect(await listChildren()).toHaveLength(1);
    expect(await log.undo(entry.id)).toEqual({ ok: true, restored: 1 });
    expect(await listChildren()).toHaveLength(0);
  });

  it('復原修改寫回舊內容', async () => {
    const child = await addChild({ name: '小明', birthDate: '2024-01-01' });
    const entry = await recorded(log, 'updateChild', () => updateChild(child.id, { name: '小華' }));
    expect(await log.undo(entry.id)).toEqual({ ok: true, restored: 1 });
    expect(await getChild(child.id)).toMatchObject({ name: '小明', uid: child.uid });
  });

  it('復原刪除用新 uid 加回', async () => {
    const child = await addChild({ name: '小明', birthDate: '2024-01-01' });
    const entry = await recorded(log, 'deleteChild', () => deleteChild(child.id));
    expect(await log.undo(entry.id)).toEqual({ ok: true, restored: 1 });
    const [back] = await listChildren();
    expect(back).toMatchObject({ name: '小明', birthDate: '2024-01-01' });
    expect(back.uid).not.toBe(child.uid);
  });

  it('被改過就不復原並列出三個版本', async () => {
    const child = await addChild({ name: '小明', birthDate: '2024-01-01' });
    const entry = await recorded(log, 'updateChild', () => updateChild(child.id, { name: '小華' }));
    await updateChild(child.id, { name: '老師改的' });
    const result = await log.undo(entry.id);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('後來被改過');
    expect(result.versions).toHaveLength(1);
    expect(result.versions[0]).toMatchObject({
      store: 'children', uid: child.uid,
      before: { name: '小明' }, ai: { name: '小華' }, now: { name: '老師改的' },
    });
    expect(await getChild(child.id)).toMatchObject({ name: '老師改的' });
  });

  it('複合寫入一次復原全部', async () => {
    const child = await addChild({ name: '小明', birthDate: '2024-01-01' });
    const old = await addForm({ childId: child.id, tier: 'Ⅱ', period: '2026-11' });
    const entry = await recorded(log, 'compound', async () => {
      await updateChild(child.id, { name: '小華' });
      await addForm({ childId: child.id, tier: 'Ⅲ', period: '2026-12' });
      await deleteForm(old.id);
    });
    expect(entry.changes).toHaveLength(3);
    expect(await log.undo(entry.id)).toEqual({ ok: true, restored: 3 });
    expect(await getChild(child.id)).toMatchObject({ name: '小明' });
    const forms = await listFormsForChild(child.id);
    expect(forms.map(f => f.period)).toEqual(['2026-11']);
    expect(forms[0].uid).not.toBe(old.uid);
  });

  it('參照的資料不見了就整次不復原', async () => {
    const a = await addChild({ name: '甲', birthDate: '2024-01-01' });
    const b = await addChild({ name: '乙', birthDate: '2024-01-01' });
    const form = await addForm({ childId: a.id, tier: 'Ⅱ', period: '2026-11' });
    // The AI moves the form from 甲 to 乙, then renames 乙.
    const entry = await recorded(log, 'compound', async () => {
      await updateForm(form.id, { childId: b.id });
      await updateChild(b.id, { name: '乙乙' });
    });
    // Later a teacher deletes 甲; undoing the move would point the form at nothing.
    await deleteChild(a.id);
    const result = await log.undo(entry.id);
    expect(result).toEqual({
      ok: false, reason: '參照的資料已不存在',
      missing: [{ store: 'forms', uid: form.uid, refStore: 'children', refUid: a.uid }],
    });
    expect(await getChild(b.id)).toMatchObject({ name: '乙乙' });
    expect(await getForm(form.id)).toMatchObject({ childId: b.id });
  });

  it('復原紀錄用 uid 存參照', async () => {
    const child = await addChild({ name: '小明', birthDate: '2024-01-01', uid: 'child-uid' });
    const form = await addForm({ childId: child.id, tier: 'Ⅱ', period: '2026-11' });
    const entry = await recorded(log, 'updateForm', () => updateForm(form.id, { period: '2026-12' }));
    expect(entry.changes[0].after.childId).toBe('child-uid');
    expect(entry.changes[0].before.childId).toBe('child-uid');

    // A restart: local ids change, uids don't.
    await clearAllData();
    await addChild({ name: '別人', birthDate: '2023-01-01' });
    const again = await addChild({ name: '小明', birthDate: '2024-01-01', uid: 'child-uid' });
    expect(again.id).not.toBe(child.id);
    await addRecord('forms', await fromPortable('forms', entry.changes[0].after));

    expect(await log.undo(entry.id)).toEqual({ ok: true, restored: 1 });
    const restored = await findByUid('forms', form.uid);
    expect(restored).toMatchObject({ period: '2026-11', childId: again.id });
  });

  it('超過 30 天的會被清掉', async () => {
    const day = 24 * 3600 * 1000;
    const now = Date.parse('2026-12-10T00:00:00.000Z');
    await log.save({ id: 'old', time: new Date(now - 31 * day).toISOString(), tool: 't', args: {}, changes: [] });
    await log.save({ id: 'new', time: new Date(now - 29 * day).toISOString(), tool: 't', args: {}, changes: [] });
    await log.prune(now);
    expect((await log.list({ limit: 10 })).map(e => e.id)).toEqual(['new']);
  });
});
