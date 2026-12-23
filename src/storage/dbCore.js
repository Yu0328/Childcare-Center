import { CENTER } from '../centers.js';

export const DB_NAME = CENTER.dbName;
export const DB_VERSION = 4;

// Which database this tab reads and writes. A per-tab variable, not localStorage: two tabs may
// be signed in as different accounts, and a shared key would let one tab write into the other's data.
let currentDbName = DB_NAME;
export function activeDbName() { return currentDbName; }
export function setActiveDbName(name) { currentDbName = name; }

// Runs fn against another database, then restores. For one-off reads of other accounts' data.
// shortcut: a write from elsewhere during fn lands in the wrong database; only call on the home screen with no sync running.
export async function withDatabase(name, fn) {
  const previous = currentDbName;
  currentDbName = name;
  try { return await fn(); } finally { currentDbName = previous; }
}

// A random mark in localStorage (so every tab sees it) that changes with each write of synced data,
// one for all stores and one for photo entries alone. Lets the sync skip re-reading data nobody
// touched — reading every photo again on each sync took seconds on a slow device.
const SYNC_BOOKKEEPING = new Set(['syncState', 'tombstones']);
const markKeys = dbName => ({ all: `${dbName}:written`, photos: `${dbName}:written-photos` });

function markWritten(dbName, storeName) {
  if (SYNC_BOOKKEEPING.has(storeName)) return;
  const keys = markKeys(dbName);
  try {
    localStorage.setItem(keys.all, newUid());
    if (storeName === 'highlightEntries') localStorage.setItem(keys.photos, newUid());
  } catch {
    // Storage full or blocked: without a mark, readWriteMarks never matches and everything is re-read.
    try { forgetWriteMarks(dbName); } catch { /* nothing readable either */ }
  }
}

function forgetWriteMarks(dbName) {
  for (const key of Object.values(markKeys(dbName))) localStorage.removeItem(key);
}

// A missing mark comes back as a fresh random value, so it never matches an earlier read.
export function readWriteMarks() {
  const read = key => {
    try {
      if (!localStorage.getItem(key)) localStorage.setItem(key, newUid());
      return localStorage.getItem(key);
    } catch {
      return newUid();
    }
  };
  const keys = markKeys(currentDbName);
  return { all: read(keys.all), photos: read(keys.photos) };
}

export function deleteDatabase(name) {
  try { forgetWriteMarks(name); } catch { /* storage blocked: there are no marks to forget */ }
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

export function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(currentDbName, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('children')) {
        db.createObjectStore('children', { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('forms')) {
        const forms = db.createObjectStore('forms', { keyPath: 'id', autoIncrement: true });
        forms.createIndex('by_childId', 'childId');
      }
      if (!db.objectStoreNames.contains('entries')) {
        const entries = db.createObjectStore('entries', { keyPath: 'id', autoIncrement: true });
        entries.createIndex('by_formId', 'formId');
      }
      if (!db.objectStoreNames.contains('parentReports')) {
        const parentReports = db.createObjectStore('parentReports', { keyPath: 'id', autoIncrement: true });
        parentReports.createIndex('by_childId', 'childId');
      }
      if (!db.objectStoreNames.contains('coursePlanEntries')) {
        const coursePlanEntries = db.createObjectStore('coursePlanEntries', { keyPath: 'id', autoIncrement: true });
        coursePlanEntries.createIndex('by_reportId', 'reportId');
      }
      if (!db.objectStoreNames.contains('courseOccurrences')) {
        const courseOccurrences = db.createObjectStore('courseOccurrences', { keyPath: 'id', autoIncrement: true });
        courseOccurrences.createIndex('by_entryId', 'entryId');
      }
      if (!db.objectStoreNames.contains('developmentRecordEntries')) {
        const developmentRecordEntries = db.createObjectStore('developmentRecordEntries', { keyPath: 'id', autoIncrement: true });
        developmentRecordEntries.createIndex('by_reportId', 'reportId');
      }
      if (!db.objectStoreNames.contains('behaviorObservations')) {
        const behaviorObservations = db.createObjectStore('behaviorObservations', { keyPath: 'id', autoIncrement: true });
        behaviorObservations.createIndex('by_reportId', 'reportId');
      }
      if (!db.objectStoreNames.contains('highlightEntries')) {
        const highlightEntries = db.createObjectStore('highlightEntries', { keyPath: 'id', autoIncrement: true });
        highlightEntries.createIndex('by_reportId', 'reportId');
      }
      if (!db.objectStoreNames.contains('monthlyCoursePlans')) {
        db.createObjectStore('monthlyCoursePlans', { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('planSlots')) {
        const planSlots = db.createObjectStore('planSlots', { keyPath: 'id', autoIncrement: true });
        planSlots.createIndex('by_planId', 'planId');
      }
      if (!db.objectStoreNames.contains('planSlotItems')) {
        const planSlotItems = db.createObjectStore('planSlotItems', { keyPath: 'id', autoIncrement: true });
        planSlotItems.createIndex('by_slotId', 'slotId');
      }
      if (!db.objectStoreNames.contains('childItemOverrides')) {
        const childItemOverrides = db.createObjectStore('childItemOverrides', { keyPath: 'id', autoIncrement: true });
        childItemOverrides.createIndex('by_planId', 'planId');
      }
      // Sync bookkeeping. Created unconditionally so both build targets share one schema
      // version — otherwise a browser that opens the offline build after the hosted one would
      // trigger its own version bump.
      if (!db.objectStoreNames.contains('tombstones')) {
        db.createObjectStore('tombstones', { keyPath: 'uid' });
      }
      if (!db.objectStoreNames.contains('syncState')) {
        db.createObjectStore('syncState', { keyPath: 'uid' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// How often this tab has written the sync state: unchanged means a copy read earlier still holds.
let syncStateWrites = 0;
export const syncStateWriteCount = () => syncStateWrites;

export function runRequest(storeName, mode, fn) {
  if (storeName === 'syncState' && mode === 'readwrite') syncStateWrites += 1;
  return openDatabase().then(
    db =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const request = fn(store);
        let result;
        request.onsuccess = () => {
          result = request.result;
        };
        request.onerror = () => reject(request.error);
        tx.oncomplete = () => {
          db.close();
          if (mode === 'readwrite') markWritten(db.name, storeName);
          resolve(result);
        };
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      })
  );
}

// Many new records from the cloud with their sync state, all or nothing, in one transaction: opening
// the database twice per record was most of a first sync's local time. Returns the new local ids.
export async function addSyncedRows(storeName, rows) {
  syncStateWrites += 1;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName, 'syncState'], 'readwrite');
    const ids = [];
    rows.forEach(({ record, state }, index) => {
      tx.objectStore(storeName).add(record).onsuccess = event => { ids[index] = event.target.result; };
      tx.objectStore('syncState').put(state);
    });
    tx.oncomplete = () => {
      db.close();
      markWritten(db.name, storeName);
      resolve(ids);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error);
    };
  });
}

// crypto.randomUUID only landed in Safari 15.4 and this project's esbuild target is safari15,
// so fall back to getRandomValues rather than crashing the whole app on an older iPad.
export function newUid() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

// Blob.prototype.arrayBuffer() is universally supported in real browsers, but jsdom's Blob
// polyfill (used by this project's test suite) does not implement it — only FileReader works
// there. Prefer the fast native path and fall back to FileReader so this also works under jsdom.
export function blobToArrayBuffer(blob) {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

// 點滴分享 photos are stored as raw bytes (`bytes` + `type`), never as a Blob. Safari 15 can't
// be trusted with a Blob in IndexedDB: it refuses to store one IndexedDB itself handed back
// ("UnknownError: Error preparing Blob/File data..."), and it loses the file behind a stored one
// ("NotFoundError: The object can not be found here") — on a Mac stuck on Safari 15.5 even photos
// freshly downloaded by sync were unreadable after a reload. Plain bytes are kept inline and read
// back fine everywhere. Everything outside storage still sees `photo.blob`; entries saved before
// this change still hold a Blob and are converted the next time they're written.
async function photoToStored(photo) {
  if (!photo || !(photo.blob instanceof Blob)) return photo;
  const { blob, ...descriptor } = photo;
  try {
    return { ...descriptor, type: blob.type || descriptor.type, bytes: await blobToArrayBuffer(blob) };
  } catch (err) {
    // A Blob whose bytes Safari already lost can't be stored again either. Keeping the descriptor
    // without bytes lets the save (and sync) go on; the screen skips it, and photoSync re-downloads
    // it if another device ever uploaded it.
    console.warn('點滴分享照片讀取失敗，已略過照片內容：', photo.photoUid, err);
    return descriptor;
  }
}

// Throws when the bytes are gone; callers decide whether that drops the photo or just its bytes.
export async function photoFromStored(photo) {
  if (!photo) return photo;
  if (photo.bytes) {
    const { bytes, ...descriptor } = photo;
    return { ...descriptor, blob: new Blob([bytes], { type: descriptor.type || 'image/jpeg' }) };
  }
  // An old entry's Blob: read it now, before Safari's staleness window opens (see
  // listHighlightEntriesForReport), into a Blob that isn't backed by IndexedDB.
  if (photo.blob instanceof Blob) {
    const bytes = await blobToArrayBuffer(photo.blob);
    // Safari 15 can hand back a lost Blob's bytes as empty instead of failing — the Mac's sync
    // then thought those photos were fine and never re-downloaded them. No real photo is 0 bytes.
    if (bytes.byteLength === 0) throw new Error('照片內容是空的');
    return { ...photo, blob: new Blob([bytes], { type: photo.blob.type }) };
  }
  // No bytes at all (or something that isn't a Blob): nothing to show.
  const { blob, ...descriptor } = photo;
  return descriptor;
}

export async function withStoredPhotos(record) {
  if (!Array.isArray(record.photos)) return record;
  return { ...record, photos: await Promise.all(record.photos.map(photoToStored)) };
}

export async function withReadablePhotos(record) {
  if (!Array.isArray(record.photos)) return record;
  const photos = await Promise.all(record.photos.map(photo => photoFromStored(photo).catch(err => {
    console.warn('點滴分享照片讀取失敗，已略過照片內容：', photo.photoUid, err);
    const { blob, ...descriptor } = photo;
    return descriptor;
  })));
  return { ...record, photos };
}

// Every syncable record carries a `uid` (stable across devices — IndexedDB's autoIncrement `id`
// is not: the same logical child is id 3 on one phone and id 7 on another) and an `updatedAt`.
// Stamping both here, at the one place every write already passes through, is what keeps the
// sync layer out of the UI's save paths entirely.
//
// The write listener is how the sync engine learns "something changed, schedule an upload". The
// offline build never registers one, so this costs it nothing.
let writeListener = null;

export function setWriteListener(fn) {
  writeListener = fn;
}

function notifyWrite() {
  if (writeListener) writeListener();
}

// The MCP server's undo log: gets every write's { store, before, after } (before null for an add,
// after null for a delete). Awaited, so the recorder can look up related records while they exist.
// Teacher builds never set one; the extra read in putRecord only happens when one is set.
let writeRecorder = null;

export function setWriteRecorder(fn) {
  writeRecorder = fn;
}

export async function addRecord(storeName, record) {
  // uid/updatedAt are honored when supplied so restoring a backup keeps a record's sync
  // identity instead of looking like a brand-new record to every other device.
  const stamped = {
    ...record,
    uid: record.uid || newUid(),
    updatedAt: record.updatedAt || new Date().toISOString(),
  };
  const stored = await withStoredPhotos(stamped);
  const id = await runRequest(storeName, 'readwrite', store => store.add(stored));
  if (writeRecorder) await writeRecorder({ store: storeName, before: null, after: { ...stamped, id } });
  notifyWrite();
  return { ...stamped, id };
}

// addRecord for many records of one store, all or nothing, in one transaction: opening the database per
// record made a new 月計畫 take seconds.
export async function addRecords(storeName, records) {
  if (records.length === 0) return [];
  const now = new Date().toISOString();
  const stamped = records.map(record => ({ ...record, uid: record.uid || newUid(), updatedAt: record.updatedAt || now }));
  const stored = await Promise.all(stamped.map(withStoredPhotos));
  const ids = [];
  await runRequest(storeName, 'readwrite', store => stored.map((record, i) => {
    const request = store.add(record);
    request.addEventListener('success', () => { ids[i] = request.result; });
    return request;
  }).at(-1));
  const added = stamped.map((record, i) => ({ ...record, id: ids[i] }));
  if (writeRecorder) for (const after of added) await writeRecorder({ store: storeName, before: null, after });
  notifyWrite();
  return added;
}

// addRecords for stores whose lists sort by createdAt: one time for the whole batch would leave the
// order up to each device's local ids, so each record is a millisecond after the one before.
// A big batch ends a little ahead of the clock, so the next one starts after it, not inside it.
let lastOrderedAt = 0;
export async function addOrderedRecords(storeName, records) {
  const start = Math.max(Date.now(), lastOrderedAt + 1);
  lastOrderedAt = start + records.length - 1;
  return addRecords(storeName, records.map((record, i) => ({ ...record, createdAt: new Date(start + i).toISOString() })));
}

export async function putRecord(storeName, record) {
  // Unlike addRecord, updatedAt is always overwritten: callers pass a spread of the existing
  // record, which would otherwise carry the old timestamp straight back in.
  const stamped = { ...record, uid: record.uid || newUid(), updatedAt: new Date().toISOString() };
  const stored = await withStoredPhotos(stamped);
  const before = writeRecorder && record.id != null
    ? await runRequest(storeName, 'readonly', store => store.get(record.id))
    : null;
  await runRequest(storeName, 'readwrite', store => store.put(stored));
  if (writeRecorder) await writeRecorder({ store: storeName, before: before || null, after: stamped });
  notifyWrite();
  return stamped;
}

// Leaves a tombstone so a delete made here propagates to the cloud (and from there to the other
// devices) instead of the record simply reappearing on the next download — "刪了又跑出來" is
// exactly the confusion the sync design set out to avoid. Tombstones expire after 30 days (see
// syncStateDb.purgeExpiredTombstones); the deleted data itself stays recoverable for that long
// from Google Drive's own trash.
export async function deleteRecord(storeName, id) {
  const existing = await runRequest(storeName, 'readonly', store => store.get(id));
  await runRequest(storeName, 'readwrite', store => store.delete(id));
  if (existing && existing.uid) {
    await runRequest('tombstones', 'readwrite', store =>
      store.put({ uid: existing.uid, store: storeName, deletedAt: new Date().toISOString() })
    );
  }
  if (writeRecorder && existing) await writeRecorder({ store: storeName, before: existing, after: null });
  notifyWrite();
}
