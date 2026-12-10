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

// The undo log goes to Drive and back to the AI: a long string (e.g. import_word's .docx base64, photos included) is left out.
const MAX_ARG_CHARS = 2000;
const redact = v => (typeof v === 'string' ? (v.length > MAX_ARG_CHARS ? `<已省略 ${v.length} 字元>` : v)
  : Array.isArray(v) ? v.map(redact)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x)])) : v);
const newEntry = (tool, args, changes) => ({ id: crypto.randomUUID(), time: new Date().toISOString(), tool, args: redact(args), changes });

async function runWrite(tool, args, { session, undoLog }, kind) {
  const pre = await session.syncNow();
  if (!pre.ok) return { error: pre.reason };
  // stop() happens before the post-write sync, so the sync engine's own writes never join the entry.
  const rec = startRecording();
  let result, runError;
  try {
    result = await (kind === 'undo' ? undoLog.undo(args.undoId).catch(e => ({ ok: false, reason: e.message })) : tool.run(args, { session, undoLog }));
  } catch (e) { runError = e; }
  const changes = await rec.stop();
  // Nothing written (e.g. add_child alreadyExisted, a refused undo): nothing to undo or sync.
  if (!changes.length) {
    if (runError) throw runError;
    return result;
  }
  // Records already written must stay undoable even if the tool or the sync failed afterwards.
  const entry = newEntry(kind === 'undo' ? 'undo_write' : tool.name, args, changes);
  let post, syncError;
  try { post = await session.syncNow(); } catch (e) { syncError = e; }
  const conflicts = post?.conflicts || [];
  try {
    await undoLog.save(conflicts.length ? { ...entry, conflicts } : entry);
  } finally {
    if (syncError) throw syncError;
  }
  if (runError) return { error: runError.message, undoId: entry.id };
  if (!post.ok) return { error: post.reason, undoId: entry.id };
  const out = { ...result, undoId: entry.id };
  if (conflicts.length) out.notice = `老師同時改了這些欄位，已保留老師的版本；你寫的內容在復原紀錄 ${entry.id}`;
  const hits = todayHits(changes);
  if (hits.length) out.todayWarning = `內容含有「${hits.join('、')}」，家長月底看不出是哪一天，建議改成具體日期`;
  return out;
}

// AI clients give up after about 60 s; the first full download after idling takes about that long.
const WARMUP_WAIT_MS = 40_000;
const WARMING_UP = { warmingUp: true, message: '主機剛啟動，正在從 Google Drive 下載全部資料（約 1 分鐘）。請告訴使用者稍等，約 1 分鐘後再試一次同樣的工具。' };

export async function runTool(tool, args, ctx) {
  const { session } = ctx;
  if (session.isWarm && !session.isWarm()) {
    // Queued like any call, so later calls wait for the download instead of starting another.
    const warm = serialize(session, () => session.ensureFresh());
    let timer;
    const late = new Promise(r => { timer = setTimeout(() => r(WARMING_UP), ctx.warmupWaitMs ?? WARMUP_WAIT_MS); });
    const first = await Promise.race([warm.then(() => null, () => null), late]);
    clearTimeout(timer);
    if (first) return first;
  }
  return serialize(session, async () => {
    const result = await runOne(tool, args, ctx);
    const notice = session.takeStartupNotice?.();
    return notice && result && typeof result === 'object' ? { ...result, startupNotice: notice } : result;
  });
}

async function runOne(tool, args, ctx) {
  if (tool.kind === 'read') {
    const fresh = await ctx.session.ensureFresh();
    const result = await tool.run(args, ctx);
    return fresh.stale ? { ...result, stale: true, reason: fresh.reason } : result;
  }
  return runWrite(tool, args, ctx, tool.kind);
}
