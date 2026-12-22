import { runRequest, photoFromStored, blobToArrayBuffer } from '../storage/dbCore.js';
import { todayIsoDate } from '../domain/ageTier.js';
import { periodDateBounds } from '../ui/periodFields.js';
import { writeSyncState, writeSyncStates, deleteSyncState } from '../storage/syncStateDb.js';
import { mapWithConcurrency, MAX_CONCURRENCY, AuthExpiredError } from './driveClient.js';
import { PHOTO_STORE } from './syncStores.js';

// A photo's sync state lives in the syncState store keyed by photoUid, never as a flag on the
// record itself. Writing "synced: true" back onto the 點滴分享 entry would bump its updatedAt and
// make the record look locally edited, which would bounce it back up as a fake change on every
// single sync.
function collectLocalPhotos(snapshot) {
  const descriptors = new Map();
  for (const entry of snapshot.records.values()) {
    if (entry.store !== PHOTO_STORE) continue;
    for (const photo of entry.record.photos || []) {
      if (photo && photo.photoUid) descriptors.set(photo.photoUid, { entry, photo });
    }
  }
  return descriptors;
}

// Reads and writes the entry in one transaction, so neither a caption saved meanwhile nor another
// photo of the same entry is lost. Raw put, not putRecord: filling in bytes the cloud already has is
// not a local edit, and bumping updatedAt here would schedule a pointless re-upload of the record.
async function attachDownloadedPhoto(entryId, photoUid, blob) {
  const bytes = await blobToArrayBuffer(blob);
  await runRequest(PHOTO_STORE, 'readwrite', store => {
    const request = store.get(entryId);
    request.addEventListener('success', () => {
      const stored = request.result;
      if (!stored) return;
      const photos = (stored.photos || []).map(photo =>
        photo?.photoUid === photoUid ? { ...photo, type: blob.type || photo.type, bytes } : photo
      );
      store.put({ ...stored, photos });
    });
    return request;
  });
}

// This month's and the two before it, so recent reports open without waiting; older photos are fetched when
// the report is opened (fetchReportPhotos). A year of them is hundreds of megabytes.
function isRecent(period, now = new Date()) {
  const bounds = periodDateBounds(period);
  return !bounds || bounds.max >= todayIsoDate(new Date(now.getFullYear(), now.getMonth() - 2, 1));
}

// The snapshot only says whether a photo has content; its bytes are read here, one upload at a time.
async function readPhotoBlob(entry, photoUid) {
  const stored = await runRequest(entry.store, 'readonly', store => store.get(entry.id));
  const photo = (stored?.photos || []).find(p => p && p.photoUid === photoUid);
  return photo ? (await photoFromStored(photo)).blob : undefined;
}

export function planPhotos({ snapshot, cloudPhotos, state }) {
  const localPhotos = collectLocalPhotos(snapshot);

  const toUpload = [];
  const toDownload = [];
  // Every photo the cloud has and this device lacks gets its state row before it is downloaded: that
  // is how opening its report finds the file, and how deleting its entry deletes the cloud copy too.
  const toRemember = [];
  for (const [photoUid, { entry, photo }] of localPhotos) {
    if (photo.hasContent && !state.has(photoUid)) {
      toUpload.push({ photoUid, entry });
    } else if (!photo.hasContent && cloudPhotos.has(photoUid)) {
      // Descriptor without bytes: this record arrived from the cloud and its photo has not been
      // fetched yet. Each photo is its own file, so an interrupted first sync resumes here.
      const { fileId } = cloudPhotos.get(photoUid);
      if (state.get(photoUid)?.fileId !== fileId) toRemember.push({ photoUid, fileId });
      if (isRecent(snapshot.records.get(entry.payload.reportId)?.payload.period)) toDownload.push({ photoUid, entry, fileId });
    }
  }

  // Only photos this device has synced before are candidates for deletion. A cloud photo we have
  // never seen is another device's brand-new upload, not a leftover — trashing it would be the
  // "刪了又跑出來" bug in reverse.
  const toTrash = [];
  for (const [photoUid, cloudPhoto] of cloudPhotos) {
    if (!localPhotos.has(photoUid) && state.has(photoUid)) {
      toTrash.push({ photoUid, fileId: cloudPhoto.fileId });
    }
  }

  return { toUpload, toDownload, toTrash, toRemember };
}

export async function syncPhotos({
  drive, folderId, snapshot, cloudPhotos, state, cloudNow, concurrency = MAX_CONCURRENCY,
}) {
  const { toUpload, toDownload, toTrash, toRemember } = planPhotos({ snapshot, cloudPhotos, state });
  await writeSyncStates(toRemember.map(({ photoUid, fileId }) =>
    ({ uid: photoUid, store: 'photo', hash: null, fileId, syncedAt: cloudNow })));

  const uploads = await mapWithConcurrency(toUpload, concurrency, async ({ photoUid, entry }) => {
    const blob = await readPhotoBlob(entry, photoUid);
    if (!blob) return; // removed since the snapshot was read
    const { fileId } = await drive.uploadPhoto(folderId, { photoUid, blob });
    await writeSyncState({ uid: photoUid, store: 'photo', hash: null, fileId, syncedAt: cloudNow });
  });

  const downloads = await mapWithConcurrency(toDownload, concurrency, async ({ photoUid, entry, fileId }) =>
    attachDownloadedPhoto(entry.id, photoUid, await drive.downloadPhoto(fileId)));

  const trashes = await mapWithConcurrency(toTrash, concurrency, async ({ photoUid, fileId }) => {
    await drive.trashFile(fileId);
    await deleteSyncState(photoUid);
  });

  const all = [...uploads, ...downloads, ...trashes];
  return {
    uploaded: uploads.filter(r => r.ok).length,
    downloaded: downloads.filter(r => r.ok).length,
    trashed: trashes.filter(r => r.ok).length,
    failed: all.filter(r => !r.ok).length,
    authExpired: all.some(r => r.error instanceof AuthExpiredError),
  };
}

// The photos of one report that are only in the cloud: how many, and a promise of how many are still
// missing after trying to download them.
export async function fetchReportPhotos({ drive, reportId }) {
  const entries = await runRequest(PHOTO_STORE, 'readonly', store => store.index('by_reportId').getAll(reportId));
  const targets = [];
  for (const entry of entries) {
    for (const photo of entry.photos || []) {
      if (!photo?.photoUid || photo.bytes || photo.blob) continue;
      const row = await runRequest('syncState', 'readonly', store => store.get(photo.photoUid));
      if (row) targets.push({ entryId: entry.id, photoUid: photo.photoUid, fileId: row.fileId });
    }
  }
  const done = mapWithConcurrency(targets, MAX_CONCURRENCY, async ({ entryId, photoUid, fileId }) =>
    attachDownloadedPhoto(entryId, photoUid, await drive.downloadPhoto(fileId))
  ).then(results => results.filter(result => !result.ok).length);
  return { missing: targets.length, done };
}
