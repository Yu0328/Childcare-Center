// Per child, how far each indicator has got across ALL their records (every 總表 and every
// 適性紀錄's 課程計畫表, any month or tier) — shown in 月計畫's 指標 picker so teachers can see
// what to plan next. 請假／更換課程 aren't observations, so they count as nothing.
import { openDatabase } from '../storage/dbCore.js';

export function progressFromStatuses(statuses) {
  if (statuses.includes('developed')) return 'achieved';
  if (statuses.includes('developing')) return 'developing';
  return 'none';
}

async function statusesByCode(childId, listBy) {
  const byCode = new Map();
  const push = (code, status) => {
    if (!code) return;
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(status);
  };
  await Promise.all([
    listBy('forms', 'by_childId', childId).then(forms => Promise.all(forms.map(async form => {
      for (const entry of await listBy('entries', 'by_formId', form.id)) push(entry.indicatorCode, entry.status);
    }))),
    listBy('parentReports', 'by_childId', childId).then(reports => Promise.all(reports.map(async report => {
      const entries = await listBy('coursePlanEntries', 'by_reportId', report.id);
      await Promise.all(entries.map(async entry => {
        for (const occ of await listBy('courseOccurrences', 'by_entryId', entry.id)) {
          if (!occ.absent && !occ.courseChanged) push(entry.indicatorCode, occ.status);
        }
      }));
    }))),
  ]);
  return byCode;
}

// Map<childId, Map<code, 'achieved' | 'developing'>> — an indicator missing from a child's map is 'none'.
// One connection and one transaction for all of it: the usual list… helpers open the database per
// call, which for a year of records is thousands of times and several seconds.
export async function loadIndicatorProgress(childIds) {
  const db = await openDatabase();
  try {
    const tx = db.transaction(['forms', 'entries', 'parentReports', 'coursePlanEntries', 'courseOccurrences'], 'readonly');
    const listBy = (store, index, key) => new Promise((resolve, reject) => {
      const request = tx.objectStore(store).index(index).getAll(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return new Map(await Promise.all(childIds.map(async childId => {
      const progress = new Map();
      for (const [code, statuses] of await statusesByCode(childId, listBy)) {
        const state = progressFromStatuses(statuses);
        if (state !== 'none') progress.set(code, state);
      }
      return [childId, progress];
    })));
  } finally {
    db.close();
  }
}
