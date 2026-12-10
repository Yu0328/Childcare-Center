// Runs one tool serialized per session. Not session.enqueue: syncNow/ensureFresh enqueue themselves,
// so calling them from inside it would wait on its own tail forever.
import { startRecording } from './undo.mjs';
import { TODAY_WORDS } from '../src/domain/findTodayWords.js';

const queues = new WeakMap();
const serialize = (session, fn) => {
  const run = (queues.get(session) || Promise.resolve()).then(fn);
  queues.set(session, run.catch(() => {}));
  return run;
};

const strings = v => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
const todayHits = changes => [...new Set(changes.flatMap(c => strings(c.after)).flatMap(t => TODAY_WORDS.filter(w => t.includes(w))))];

async function record(fn) {
  const rec = startRecording();
  try { return { result: await fn(), changes: await rec.stop() }; } catch (e) { await rec.stop(); throw e; }
}

const newEntry = (tool, args, changes) => ({ id: crypto.randomUUID(), time: new Date().toISOString(), tool, args, changes });

async function runWrite(tool, args, { session, undoLog }, kind) {
  const pre = await session.syncNow();
  if (!pre.ok) return { error: pre.reason };
  // stop() happens before the post-write sync, so the sync engine's own writes never join the entry.
  const { result, changes } = await record(() => kind === 'undo' ? undoLog.undo(args.undoId).catch(e => ({ ok: false, reason: e.message })) : tool.run(args, { session, undoLog }));
  if (kind === 'undo' && !result.ok) return result;
  const entry = newEntry(kind === 'undo' ? 'undo_write' : tool.name, args, changes);
  await undoLog.save(entry);
  const post = await session.syncNow();
  const out = { ...result, undoId: entry.id };
  if (!post.ok) return { error: post.reason, undoId: entry.id };
  if (post.conflicts.length) {
    await undoLog.save({ ...entry, conflicts: post.conflicts });
    out.notice = `老師同時改了這些欄位，已保留老師的版本；你寫的內容在復原紀錄 ${entry.id}`;
  }
  const hits = todayHits(changes);
  if (hits.length) out.todayWarning = `內容含有「${hits.join('、')}」，家長月底看不出是哪一天，建議改成具體日期`;
  return out;
}

export function runTool(tool, args, ctx) {
  const { session } = ctx;
  return serialize(session, async () => {
    if (tool.kind === 'read') {
      const fresh = await session.ensureFresh();
      const result = await tool.run(args, ctx);
      return fresh.stale ? { ...result, stale: true, reason: fresh.reason } : result;
    }
    return runWrite(tool, args, ctx, tool.kind);
  });
}
