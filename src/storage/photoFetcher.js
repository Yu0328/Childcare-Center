// How a screen gets photos that are still only in the cloud, without knowing about sync: the hosted
// build sets a fetcher while a teacher is signed in; guests and the offline file have none.
let fetcher = null;
// Reports whose photos just failed to come: every save redraws the tab, and must not wait again.
let failed = new Map();
const RETRY_AFTER_MS = 60000;

// fn(reportId) resolves to { missing, done }: how many photos the cloud has and this device lacks, and
// a promise of how many are still missing after trying.
export function setPhotoFetcher(fn) {
  fetcher = fn;
  failed = new Map();
}

// Resolves to how many of the report's photos are still not here, after at most `limitMs`.
export async function waitForPhotos(reportId, { onWait = () => {}, limitMs = 20000, retryNow = false } = {}) {
  if (!fetcher) return 0;
  const last = failed.get(reportId);
  if (last && !retryNow && Date.now() - last.at < RETRY_AFTER_MS) return last.missing;
  const { missing, done } = await fetcher(reportId);
  if (missing === 0) return 0;
  onWait(missing);
  let timer;
  const limit = new Promise(resolve => { timer = setTimeout(() => resolve(missing), limitMs); });
  const left = await Promise.race([done, limit]);
  clearTimeout(timer);
  if (left > 0) failed.set(reportId, { at: Date.now(), missing: left });
  else failed.delete(reportId);
  return left;
}
