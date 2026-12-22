import {
  listChildren, listFormsForChild, listEntriesForForm,
  addChild, addForm, addEntry, clearAllData,
} from './db.js';
import {
  listParentReportsForChild, listCoursePlanEntriesForReport, listCourseOccurrencesForEntry,
  listDevelopmentRecordEntriesForReport, listBehaviorObservationsForReport, listHighlightEntriesForReport,
  addParentReport, addCoursePlanEntry, addCourseOccurrence,
  addDevelopmentRecordEntry, addBehaviorObservation, addHighlightEntry,
} from './parentReportDb.js';
import {
  listMonthlyCoursePlans, listPlanSlotsForPlan, listPlanSlotItems, listChildItemOverridesForPlan,
  addMonthlyCoursePlan, getOrCreatePlanSlot, addPlanSlotItem, setChildItemOverride,
} from './monthlyPlanDb.js';

// Still 3: a v3 backup exported before sync existed simply has no uid/updatedAt on its records,
// and addRecord stamps fresh ones in that case — there is no incompatible shape to gate behind
// a new version number.
const BACKUP_VERSION = 3;

// Re-throws with a label identifying which part of the export was in flight, so a generic
// browser error (e.g. Safari's "NotFoundError: The object can not be found here", which several
// unrelated APIs can throw) can actually be traced back to what data triggered it, instead of
// needing devtools access the person hitting it may not have (especially on iOS).
async function withContext(label, fn) {
  try {
    return await fn();
  } catch (err) {
    throw new Error(`${label}：${err?.message || err}`, { cause: err });
  }
}

// Uint8Array.prototype.toBase64/fromBase64 (added to the JS spec in 2024) are native, spread-free
// base64 conversions — much faster than a JS byte loop, and immune to the Safari call-stack/
// argument-spread limit below since they never spread bytes into String.fromCharCode at all. Not
// yet universal (this is why it's feature-detected rather than assumed), so both directions keep
// the old byte-by-byte fallback for engines that lack it.
async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (typeof bytes.toBase64 === 'function') {
    return bytes.toBase64();
  }
  // Appends one character at a time rather than spreading bytes into String.fromCharCode:
  // spreading even a chunked subarray (this used to chunk at 0x8000) can exceed Safari's
  // call-stack/argument-spread limit, which is lower than Chrome's, for a real (non-trivial)
  // photo. One argument per call has no such limit on any engine.
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBlob(base64, type) {
  if (typeof Uint8Array.fromBase64 === 'function') {
    return new Blob([Uint8Array.fromBase64(base64)], { type });
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

export async function exportBackup(onProgress) {
  const children = await listChildren();
  onProgress?.(0, children.length);
  const forms = [];
  const entries = [];
  const parentReports = [];
  const coursePlanEntries = [];
  const courseOccurrences = [];
  const developmentRecordEntries = [];
  const behaviorObservations = [];
  const highlightEntries = [];

  for (const [childIndex, child] of children.entries()) {
    const childForms = await withContext(`讀取「${child.name}」的適性總表`, () => listFormsForChild(child.id));
    forms.push(...childForms);
    for (const form of childForms) {
      const formEntries = await withContext(`讀取「${child.name}」${form.period}總表的觀察紀錄`, () => listEntriesForForm(form.id));
      entries.push(...formEntries);
    }

    const childReports = await withContext(`讀取「${child.name}」的適性紀錄`, () => listParentReportsForChild(child.id));
    parentReports.push(...childReports);
    for (const report of childReports) {
      const reportEntries = await withContext(
        `讀取「${child.name}」${report.period}適性紀錄的課程計畫表`,
        () => listCoursePlanEntriesForReport(report.id)
      );
      coursePlanEntries.push(...reportEntries);
      for (const entry of reportEntries) {
        const occurrences = await withContext(
          `讀取「${child.name}」${report.period}課程計畫表「${entry.indicatorCode}」的實施紀錄`,
          () => listCourseOccurrencesForEntry(entry.id)
        );
        courseOccurrences.push(...occurrences);
      }
      developmentRecordEntries.push(
        ...(await withContext(
          `讀取「${child.name}」${report.period}適性紀錄的適性發展紀錄表`,
          () => listDevelopmentRecordEntriesForReport(report.id)
        ))
      );
      behaviorObservations.push(
        ...(await withContext(
          `讀取「${child.name}」${report.period}適性紀錄的行為觀察`,
          () => listBehaviorObservationsForReport(report.id)
        ))
      );

      const reportHighlights = await withContext(
        `讀取「${child.name}」${report.period}適性紀錄的點滴分享`,
        () => listHighlightEntriesForReport(report.id)
      );
      for (const highlight of reportHighlights) {
        const photos = await withContext(
          `轉換「${child.name}」${report.period}點滴分享「${highlight.caption}」的照片`,
          () =>
            Promise.all(
              highlight.photos.map(async photo => ({
                photoUid: photo.photoUid,
                base64: await blobToBase64(photo.blob),
                type: photo.blob.type,
                width: photo.width,
                height: photo.height,
              }))
            )
        );
        highlightEntries.push({ ...highlight, photos });
      }
    }
    // Per-child granularity: the slow part (converting every 點滴分享 photo to base64) happens
    // inside this loop, and a childcare center's data grows per-child over time, so this stays
    // a reasonable progress proxy without a separate up-front pass to count every photo.
    onProgress?.(childIndex + 1, children.length);
  }

  const monthlyCoursePlans = await withContext('讀取課程月計畫', () => listMonthlyCoursePlans());
  const planSlots = [];
  const planSlotItems = [];
  for (const plan of monthlyCoursePlans) {
    const slots = await withContext(`讀取課程月計畫「${plan.period}」的日曆格`, () => listPlanSlotsForPlan(plan.id));
    planSlots.push(...slots);
    for (const slot of slots) {
      planSlotItems.push(...(await withContext(`讀取課程月計畫「${plan.period}」的項目`, () => listPlanSlotItems(slot.id))));
    }
  }
  const childItemOverrides = [];
  for (const plan of monthlyCoursePlans) {
    childItemOverrides.push(
      ...(await withContext(`讀取課程月計畫「${plan.period}」的個別調整`, () => listChildItemOverridesForPlan(plan.id)))
    );
  }

  // Returns an array of string parts (for `new Blob(parts)`) rather than one JSON.stringify'd
  // string: once accumulated 點滴分享 photos push the combined base64 payload past ~536 million
  // characters, a single JSON.stringify over everything throws "RangeError: Invalid string
  // length" on V8 (Chrome/Edge/Brave — reported on Windows) even though Safari's higher
  // string-length ceiling lets the exact same data through (reported working on iPhone/Mac).
  // highlightEntries carries all the photo base64 data, so it's serialized entry-by-entry into
  // separate parts instead of being embedded in the one shell JSON.stringify call.
  const shellJson = JSON.stringify({
    version: BACKUP_VERSION,
    children, forms, entries,
    parentReports, coursePlanEntries, courseOccurrences,
    developmentRecordEntries, behaviorObservations,
    monthlyCoursePlans, planSlots, planSlotItems, childItemOverrides,
  });
  const parts = [shellJson.slice(0, -1), ',"highlightEntries":['];
  highlightEntries.forEach((entry, i) => {
    if (i > 0) parts.push(',');
    parts.push(JSON.stringify(entry));
  });
  parts.push(']}');
  return parts;
}

// The importers below skip any record whose parent isn't in the file: it would show nowhere in the
// app, and sync could never place it on another device.
async function importV1Or2Children(data) {
  const childIdMap = new Map();
  for (const child of data.children) {
    const created = await addChild({
      name: child.name, birthDate: child.birthDate, uid: child.uid, updatedAt: child.updatedAt,
    });
    childIdMap.set(child.id, created.id);
  }

  const formIdMap = new Map();
  for (const form of data.forms) {
    if (!childIdMap.has(form.childId)) continue;
    const created = await addForm({
      childId: childIdMap.get(form.childId), tier: form.tier, period: form.period,
      uid: form.uid, updatedAt: form.updatedAt,
    });
    formIdMap.set(form.id, created.id);
  }

  for (const entry of data.entries) {
    if (!formIdMap.has(entry.formId)) continue;
    await addEntry({
      formId: formIdMap.get(entry.formId),
      indicatorCode: entry.indicatorCode,
      date: entry.date,
      status: entry.status ?? (entry.achieved ? 'developed' : 'developing'),
      note: entry.note,
      activityName: entry.activityName,
      uid: entry.uid,
      updatedAt: entry.updatedAt,
      createdAt: entry.createdAt,
    });
  }

  return childIdMap;
}

async function importParentReports(data, childIdMap) {
  const reportIdMap = new Map();
  for (const report of data.parentReports ?? []) {
    if (!childIdMap.has(report.childId)) continue;
    const created = await addParentReport({
      childId: childIdMap.get(report.childId), tier: report.tier, period: report.period,
      uid: report.uid, updatedAt: report.updatedAt,
    });
    reportIdMap.set(report.id, created.id);
  }

  const entryIdMap = new Map();
  for (const entry of data.coursePlanEntries ?? []) {
    if (!reportIdMap.has(entry.reportId)) continue;
    const created = await addCoursePlanEntry({
      reportId: reportIdMap.get(entry.reportId),
      indicatorCode: entry.indicatorCode,
      activityName: entry.activityName,
      indicatorText: entry.indicatorText,
      uid: entry.uid,
      updatedAt: entry.updatedAt,
      createdAt: entry.createdAt,
    });
    entryIdMap.set(entry.id, created.id);
  }

  for (const occurrence of data.courseOccurrences ?? []) {
    if (!entryIdMap.has(occurrence.entryId)) continue;
    await addCourseOccurrence({
      entryId: entryIdMap.get(occurrence.entryId),
      date: occurrence.date,
      status: occurrence.status,
      absent: occurrence.absent,
      courseChanged: occurrence.courseChanged,
      note: occurrence.note,
      uid: occurrence.uid,
      updatedAt: occurrence.updatedAt,
      createdAt: occurrence.createdAt,
    });
  }

  for (const record of data.developmentRecordEntries ?? []) {
    if (!reportIdMap.has(record.reportId)) continue;
    await addDevelopmentRecordEntry({
      reportId: reportIdMap.get(record.reportId),
      domain: record.domain,
      courseEntryIds: record.courseEntryIds.map(id => entryIdMap.get(id)).filter(id => id !== undefined),
      narrative: record.narrative,
      uid: record.uid,
      updatedAt: record.updatedAt,
      createdAt: record.createdAt,
    });
  }

  for (const observation of data.behaviorObservations ?? []) {
    if (!reportIdMap.has(observation.reportId)) continue;
    await addBehaviorObservation({
      reportId: reportIdMap.get(observation.reportId),
      title: observation.title,
      narrative: observation.narrative,
      uid: observation.uid,
      updatedAt: observation.updatedAt,
      createdAt: observation.createdAt,
    });
  }

  for (const highlight of data.highlightEntries ?? []) {
    if (!reportIdMap.has(highlight.reportId)) continue;
    const photos = highlight.photos.map(photo => ({
      photoUid: photo.photoUid,
      blob: base64ToBlob(photo.base64, photo.type),
      width: photo.width,
      height: photo.height,
    }));
    await addHighlightEntry({
      reportId: reportIdMap.get(highlight.reportId), photos, caption: highlight.caption, captionGroups: highlight.captionGroups,
      uid: highlight.uid, updatedAt: highlight.updatedAt, createdAt: highlight.createdAt,
    });
  }
}

async function importMonthlyCoursePlans(data, childIdMap) {
  const planIdMap = new Map();
  for (const plan of data.monthlyCoursePlans ?? []) {
    // A childId with no matching entry in childIdMap belongs to a child missing from this
    // backup's `children` (e.g. a dead reference written before deleteChild cascaded to plans —
    // see db.js). Drop it here rather than restoring a null/undefined child reference that would
    // later crash the editor view's per-child IndexedDB lookups.
    const childIds = plan.childIds.map(id => childIdMap.get(id)).filter(id => id !== undefined);
    const childTiers = Object.fromEntries(
      Object.entries(plan.childTiers)
        .map(([oldChildId, tier]) => [childIdMap.get(Number(oldChildId)), tier])
        .filter(([newChildId]) => newChildId !== undefined)
    );
    const created = await addMonthlyCoursePlan({
      period: plan.period, childIds, childTiers, uid: plan.uid, updatedAt: plan.updatedAt,
    });
    planIdMap.set(plan.id, created.id);
  }

  const slotIdMap = new Map();
  for (const slot of data.planSlots ?? []) {
    if (!planIdMap.has(slot.planId)) continue;
    const created = await getOrCreatePlanSlot({
      planId: planIdMap.get(slot.planId), tier: slot.tier, weekIndex: slot.weekIndex, weekday: slot.weekday,
      uid: slot.uid, updatedAt: slot.updatedAt,
    });
    slotIdMap.set(slot.id, created.id);
  }

  const itemIdMap = new Map();
  for (const item of data.planSlotItems ?? []) {
    // A 個別項目 whose child isn't in this backup belongs to nobody — drop it (same dead-child
    // guard as childIds/childTiers above). A shared item has no childId and passes straight through.
    const childId = item.childId === undefined ? undefined : childIdMap.get(item.childId);
    if (item.childId !== undefined && childId === undefined) continue;
    if (!slotIdMap.has(item.slotId)) continue;
    const created = await addPlanSlotItem({
      slotId: slotIdMap.get(item.slotId), indicatorCode: item.indicatorCode, activityName: item.activityName, indicatorText: item.indicatorText,
      childId, uid: item.uid, updatedAt: item.updatedAt,
    });
    itemIdMap.set(item.id, created.id);
  }

  for (const override of data.childItemOverrides ?? []) {
    const childId = childIdMap.get(override.childId);
    if (childId === undefined) continue; // same dead-child guard as childIds/childTiers above
    if (!itemIdMap.has(override.itemId) || !planIdMap.has(override.planId)) continue; // its item or plan isn't here
    await setChildItemOverride({
      planId: planIdMap.get(override.planId),
      childId,
      itemId: itemIdMap.get(override.itemId),
      notAchieved: override.notAchieved,
      replaced: override.replaced,
      replacementText: override.replacementText,
      uid: override.uid,
      updatedAt: override.updatedAt,
    });
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

// Import clears every store before writing, so anything that would only throw mid-write (a missing
// array, a non-array where .map runs, a photo that won't decode) is caught here, while the old
// data is still there. Dangling foreign keys are deliberately not checked: the importers skip
// those records, and rejecting them would block restoring older backups that import fine today.
function validateBackupShape(data) {
  const fail = key => { throw new Error(`備份檔內容不完整（${key}），目前資料沒有被動到`); };
  const records = (key, required = false) => {
    const value = data[key] ?? (required ? undefined : []);
    if (!Array.isArray(value) || value.some(record => record === null || typeof record !== 'object')) fail(key);
    return value;
  };

  for (const key of ['children', 'forms', 'entries']) records(key, true);
  for (const key of ['parentReports', 'coursePlanEntries', 'courseOccurrences', 'behaviorObservations',
    'planSlots', 'planSlotItems', 'childItemOverrides']) records(key);
  for (const record of records('developmentRecordEntries')) {
    if (!Array.isArray(record.courseEntryIds)) fail('developmentRecordEntries');
  }
  for (const record of records('highlightEntries')) {
    if (!Array.isArray(record.photos)
      || record.photos.some(photo => !photo || typeof photo.base64 !== 'string' || !BASE64.test(photo.base64))) {
      fail('highlightEntries');
    }
  }
  for (const record of records('monthlyCoursePlans')) {
    if (!Array.isArray(record.childIds) || !record.childTiers || typeof record.childTiers !== 'object') {
      fail('monthlyCoursePlans');
    }
  }
}

// Thrown when the caller's canClear says no right before the wipe (another tab took over this database).
export class ImportRefusedError extends Error {}

async function importParsedBackup(data, canClear = () => true) {
  if (data.version !== 1 && data.version !== 2 && data.version !== 3) {
    throw new Error(`Unsupported backup version: ${data.version}`);
  }
  validateBackupShape(data);

  if (!canClear()) throw new ImportRefusedError('IMPORT_REFUSED');
  await clearAllData();

  const childIdMap = await importV1Or2Children(data);
  if (data.version === 2 || data.version === 3) {
    await importParentReports(data, childIdMap);
  }
  if (data.version === 3) {
    await importMonthlyCoursePlans(data, childIdMap);
  }
}

export async function importBackup(json, { canClear } = {}) {
  const data = JSON.parse(json);
  await importParsedBackup(data, canClear);
}

// Reading a huge backup file the normal way (`file.text()` then `JSON.parse`) hits the same V8
// string-length ceiling that exportBackup() used to hit before the fix above — once the file's
// own text is big enough, `file.text()` itself throws. This streams the file instead, splitting
// the base64-heavy "highlightEntries" array into individually-parsed elements so no single JS
// string ever needs to hold more than one element (or one stream chunk). It only understands the
// exact layout the current exportBackup() produces (no extra whitespace, "highlightEntries" as
// the last key) — a pre-fix backup large enough to need this could never have been exported
// successfully in the first place, so there's no old-format case to support here.
export const HUGE_IMPORT_THRESHOLD_BYTES = 400 * 1024 * 1024;

export async function importHugeBackupFile(file, { canClear } = {}) {
  const marker = ',"highlightEntries":[';
  const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();

  let buffer = '';
  let prefix = null;
  let suffix = '';
  let mode = 'seeking-marker'; // -> 'between-elements' -> 'in-element' -> 'done'
  let elementBuf = '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  const highlightEntries = [];

  // Scans `buffer` for complete top-level array elements, JSON-string- and escape-aware so a
  // caption/note containing literal {, }, [, ], or " doesn't miscount bracket depth.
  function consumeBuffer() {
    let i = 0;
    while (i < buffer.length) {
      const ch = buffer[i];
      if (mode === 'between-elements') {
        if (ch === ']') {
          suffix += buffer.slice(i + 1);
          mode = 'done';
          buffer = '';
          return;
        }
        if (ch === ',') { i += 1; continue; }
        mode = 'in-element';
        depth = 0;
        inString = false;
        escaped = false;
        elementBuf = '';
        continue; // reprocess this char as the start of the element
      }
      elementBuf += ch;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{' || ch === '[') {
        depth += 1;
      } else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) {
          highlightEntries.push(JSON.parse(elementBuf));
          elementBuf = '';
          mode = 'between-elements';
        }
      }
      i += 1;
    }
    buffer = '';
  }

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (mode === 'done') { suffix += value; continue; }
    buffer += value;
    if (mode === 'seeking-marker') {
      const idx = buffer.indexOf(marker);
      if (idx === -1) continue; // keep accumulating; the shell (no photos) stays small regardless of file size
      prefix = buffer.slice(0, idx);
      buffer = buffer.slice(idx + marker.length);
      mode = 'between-elements';
    }
    if (mode !== 'done') consumeBuffer();
  }

  if (prefix === null) {
    throw new Error('找不到 highlightEntries 區塊，這份備份檔可能已損毀或格式不支援分段匯入');
  }

  const data = { ...JSON.parse(prefix + suffix), highlightEntries };
  await importParsedBackup(data, canClear);
}
