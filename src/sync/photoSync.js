import { runRequest, withStoredPhotos, photoFromStored } from '../storage/dbCore.js';
import { writeSyncState, deleteSyncState } from '../storage/syncStateDb.js';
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

async function attachDownloadedPhoto(entry, photoUid, blob) {
  const stored = await runRequest(entry.store, 'readonly', store => store.get(entry.id));
  if (!stored) return;
  const photos = (stored.photos || []).map(photo =>
    photo.photoUid === photoUid ? { ...photo, blob } : photo
  );
  // Raw put, not putRecord: filling in bytes the cloud already has is not a local edit, and
  // bumping updatedAt here would schedule a pointless re-upload of the whole record.
  const next = await withStoredPhotos({ ...stored, photos, id: entry.id });
  await runRequest(entry.store, 'readwrite', store => store.put(next));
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
  for (const [photoUid, { entry, photo }] of localPhotos) {
    if (photo.hasContent && !state.has(photoUid)) {
      toUpload.push({ photoUid, entry });
    } else if (!photo.hasContent && cloudPhotos.has(photoUid)) {
      // Descriptor without bytes: this record arrived from the cloud and its photo has not been
      // fetched yet. Each photo is its own file, so an interrupted first sync resumes here.
      toDownload.push({ photoUid, entry, fileId: cloudPhotos.get(photoUid).fileId });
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

  return { toUpload, toDownload, toTrash };
}

export async function syncPhotos({
  drive, folderId, snapshot, cloudPhotos, state, cloudNow, concurrency = MAX_CONCURRENCY,
}) {
  const { toUpload, toDownload, toTrash } = planPhotos({ snapshot, cloudPhotos, state });

  const uploads = await mapWithConcurrency(toUpload, concurrency, async ({ photoUid, entry }) => {
    const blob = await readPhotoBlob(entry, photoUid);
    if (!blob) return; // removed since the snapshot was read
    const { fileId } = await drive.uploadPhoto(folderId, { photoUid, blob });
    await writeSyncState({ uid: photoUid, store: 'photo', hash: null, fileId, syncedAt: cloudNow });
  });

  // Downloads run in parallel, but attaching is a read-modify-write of the whole entry: two photos
  // of one entry attached at once would each write back a copy missing the other's bytes.
  let attachQueue = Promise.resolve();
  const downloads = await mapWithConcurrency(toDownload, concurrency, async ({ photoUid, entry, fileId }) => {
    const blob = await drive.downloadPhoto(fileId);
    const attached = attachQueue.then(() => attachDownloadedPhoto(entry, photoUid, blob));
    attachQueue = attached.catch(() => {});
    await attached;
    await writeSyncState({ uid: photoUid, store: 'photo', hash: null, fileId, syncedAt: cloudNow });
  });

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
