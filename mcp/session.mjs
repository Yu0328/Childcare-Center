import { createDriveClient } from '../src/sync/driveClient.js';
import { createSyncEngine } from '../src/sync/syncEngine.js';
import { createTokenProvider } from './google.mjs';

const FRESH_MS = 60_000;
const REASONS = {
  auth: 'Google 授權失效，請重新執行 google-consent',
  format: '雲端資料格式不符',
  error: '無法連到 Google Drive',
};

export function createSession({ drive, now = Date.now, onAuthExpired = () => {} }) {
  const photoFileIds = new Map();
  let conflicts = [];
  let lastOkAt = null;
  // Set once, by the first successful sync of this process (the slow full download after idling).
  let startupNotice = null;

  // The engine sees no cloud photos, so it never downloads, uploads or trashes any. Without them it
  // must not write the pack either, and nothing here outlives the process to resume from.
  const wrapped = {
    ...drive,
    writePack: undefined,
    checkpoint: undefined,
    async listCloud(folderId, options) {
      const cloud = await drive.listCloud(folderId, options);
      photoFileIds.clear();
      for (const [uid, p] of cloud.photos) photoFileIds.set(uid, p.fileId);
      return { ...cloud, photos: new Map() };
    },
  };
  const engine = createSyncEngine({
    drive: wrapped,
    debounceMs: 0,
    resolveConflicts: async list => {
      conflicts.push(...list);
      return list.map(c => ({ uid: c.uid, choice: 'cloud' }));
    },
  });

  // Tool-time callers must go through runTool's queue (mcp/runTool.mjs), not call these directly;
  // syncNow/ensureFresh enqueue here themselves, so calling them from inside enqueue would deadlock.
  let tail = Promise.resolve();
  const enqueue = fn => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };

  const syncNow = () => enqueue(async () => {
    conflicts = [];
    const startedAt = now();
    const status = await engine.runSync();
    if (status.phase === 'done' && !status.error) {
      if (lastOkAt === null) startupNotice = `這次先從 Google Drive 下載全部資料，花了 ${Math.round((now() - startedAt) / 1000)} 秒`;
      lastOkAt = now();
      return { ok: true, conflicts: [...conflicts] };
    }
    if (status.phase === 'auth') onAuthExpired();
    return { ok: false, reason: REASONS[status.phase] || REASONS.error, conflicts: [...conflicts] };
  });

  const ensureFresh = async () => {
    if (lastOkAt !== null && now() - lastOkAt < FRESH_MS) return { stale: false };
    const r = await syncNow();
    return r.ok ? { stale: false } : { stale: true, reason: r.reason };
  };

  const takeStartupNotice = () => { const n = startupNotice; startupNotice = null; return n; };

  return { ensureFresh, syncNow, enqueue, photoFileIds, drive, takeStartupNotice, isWarm: () => lastOkAt !== null };
}

export function createRealSession(env) {
  const tokenProvider = createTokenProvider({
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    refreshToken: env.GOOGLE_REFRESH_TOKEN,
  });
  const drive = createDriveClient({ auth: { getAccessToken: tokenProvider.getAccessToken } });
  return { ...createSession({ drive, onAuthExpired: tokenProvider.invalidate }), tokenProvider };
}
