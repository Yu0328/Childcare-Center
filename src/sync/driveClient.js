import { CENTER } from '../centers.js';
import { PACK_NAME, canPack, encodePack, decodePack, recordProps, photoProps } from './syncPack.js';
import { hashPayload } from './syncStores.js';

// A plain, visible folder in My Drive rather than appDataFolder: the design asks for a folder the
// teacher can open in the Drive web UI and copy for herself. The drive.file scope still limits
// this app to files it created, so nothing else in her Drive is reachable.
export const FOLDER_NAME = CENTER.driveFolderName;
export const MANIFEST_NAME = 'sync-manifest.json';
export const FORMAT_VERSION = 1;
// An everyday sync stays far below Google's quota. A large first sync does not: a download costs 200
// of the 325,000 units a user gets per minute, so about 1,600 files a minute whatever the
// concurrency — request() below waits when Google says so.
// Kept as the steady-state value: the everyday sync after the first one only has a handful of
// changed records, so there's little to gain from more parallelism and no reason to carry the
// extra rate-limit exposure of FIRST_SYNC_CONCURRENCY once the big one-time catch-up is over.
export const MAX_CONCURRENCY = 8;
// Used only for a device's very first sync (see syncEngine.js's `state.size === 0` check) — the
// one time there can be a large existing dataset to move in one pass. Higher than the steady-state
// value on purpose, since a one-time burst has more headroom to spend than an everyday sync does.
export const FIRST_SYNC_CONCURRENCY = 16;

const FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const CHANGES_URL = 'https://www.googleapis.com/drive/v3/changes';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
// A half-dead connection can leave fetch hanging for minutes; sign-in waits behind a 處理中 cover meanwhile.
const REQUEST_TIMEOUT_MS = 30000;
// "Too many requests" clears within Google's one-minute quota window; together these outlast it.
const RATE_LIMIT_WAITS_MS = [2000, 4000, 8000, 16000, 32000];
// Between full listings only the changes are asked for; this bounds how long a change Google never
// reported could go unnoticed.
const FULL_LISTING_EVERY_MS = 60 * 60 * 1000;
// The same bound across page openings.
const RESUME_WITHIN_MS = 24 * 60 * 60 * 1000;
const PACK_EVERY_MS = 24 * 60 * 60 * 1000;
const PACK_MIN_RECORDS = 300;

// Thrown when the cloud folder is not shaped the way this app left it (manifest deleted, or a
// formatVersion from a newer build). Everything stops: guessing whether the remaining files are
// a complete dataset is how you turn a manual mistake into silent data loss.
export class DriveFormatError extends Error {}
export class AuthExpiredError extends Error {}

// Small worker pool. One request at a time would make a first sync on a new device pay the
// round-trip latency once per record; unbounded parallelism gets rate-limited instead. Never
// rejects — a single unreadable photo is reported in its own result and the batch continues.
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;

  async function run() {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { item: items[index], ok: true, value: await worker(items[index]), error: null };
      } catch (error) {
        results[index] = { item: items[index], ok: false, value: null, error };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

export function createDriveClient({
  auth, fetchImpl = (...args) => fetch(...args), wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  // The last full listing, kept up to date by Drive's change feed and by this client's own writes:
  // { account, folderId, manifestId, files: Map(fileId -> appProperties), token, listedAt, expiresAt, polledAt }.
  let listing = null;
  let knownManifestId = null;
  let packCheckedAt = 0;
  const forgetListing = () => { listing = null; };

  async function request(url, options = {}) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send(url, options);
      } catch (error) {
        // send() reports a 403 this way only for a rate limit. Google refused it outright, so even a
        // write is safe to send again. The random part keeps parallel requests from returning together.
        if (/^DRIVE_4(03|29)$/.test(error.message) && attempt < RATE_LIMIT_WAITS_MS.length) {
          await wait(RATE_LIMIT_WAITS_MS[attempt] * (1 + Math.random() / 2));
          continue;
        }
        // A write that failed here may still have reached Drive; only a full listing can tell.
        if (options.method) forgetListing();
        throw error;
      }
    }
  }

  async function send(url, options) {
    const token = await auth.getAccessToken();
    // Uploads are left without a limit: a big photo on a slow line can legitimately take longer.
    // setTimeout + controller rather than AbortSignal.timeout, which Safari 15 lacks.
    const controller = options.body ? null : new AbortController();
    const timer = controller && setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response;
    try {
      response = await fetchImpl(url, {
        ...options,
        ...(controller ? { signal: controller.signal } : {}),
        headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
      });
    } catch (error) {
      // Fails like any network error, so sync retries it later and a sign-in shows 登入失敗.
      if (controller?.signal.aborted) throw new Error('DRIVE_TIMEOUT');
      throw error;
    } finally {
      clearTimeout(timer);
    }
    // A revoked grant needs the teacher to sign in again, so it shows as the persistent "登入已失效"
    // warning. A rate limit is also a 403 but passes on its own, so it fails like any network error
    // and the next sync retries it.
    if (response.status === 401) throw new AuthExpiredError('AUTH_EXPIRED');
    if (response.status === 403) {
      const body = await response.json().catch(() => null);
      const reasons = ((body && body.error && body.error.errors) || []).map(e => e.reason);
      if (reasons.some(reason => reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded')) {
        throw new Error('DRIVE_403');
      }
      throw new AuthExpiredError('AUTH_EXPIRED');
    }
    if (!response.ok) throw new Error(`DRIVE_${response.status}`);
    return response;
  }

  async function listQuery(query, { orderBy } = {}) {
    const url =
      `${FILES_URL}?q=${encodeURIComponent(query)}` +
      `&fields=${encodeURIComponent('files(id,name,appProperties)')}&spaces=drive&pageSize=1000` +
      (orderBy ? `&orderBy=${orderBy}` : '');
    const response = await request(url);
    return (await response.json()).files || [];
  }

  // The body must be a Blob, not a concatenated string: photo bytes do not survive string
  // concatenation. Blob parts keep the binary part untouched.
  async function multipartUpload({ metadata, body, contentType, fileId }) {
    const boundary = 'cform-boundary-7f3a';
    const head =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`;
    const blob = new Blob([head, body, `\r\n--${boundary}--`], {
      type: `multipart/related; boundary=${boundary}`,
    });
    // Updating the same fileId rather than replacing the file is what gives the design's first
    // safety net for free: Drive keeps ~30 days of prior versions per file, restorable from the
    // Drive web UI with no version bookkeeping of our own.
    const url = fileId
      ? `${UPLOAD_URL}/${fileId}?uploadType=multipart&fields=id`
      : `${UPLOAD_URL}?uploadType=multipart&fields=id`;
    const response = await request(url, {
      method: fileId ? 'PATCH' : 'POST',
      body: blob,
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    });
    return (await response.json()).id;
  }

  function writeManifest(folderId) {
    return multipartUpload({
      metadata: { name: MANIFEST_NAME, parents: [folderId] },
      body: JSON.stringify({ formatVersion: FORMAT_VERSION }),
      contentType: 'application/json',
    });
  }

  // Oldest first, so every device settles on the same folder if two ever exist.
  const listFolders = () =>
    listQuery(`name='${FOLDER_NAME}' and mimeType='${FOLDER_MIME}' and trashed=false`, { orderBy: 'createdTime' });

  // Brings the kept listing up to date. False when there is none to trust, and the folder has to be
  // looked up and listed in full.
  async function pollChanges() {
    if (!listing || listing.account !== auth.account?.() || Date.now() >= listing.expiresAt) {
      forgetListing();
      return false;
    }
    const { folderId, manifestId, files } = listing;
    const fields = 'nextPageToken,newStartPageToken,changes(fileId,removed,file(name,mimeType,trashed,parents,appProperties))';
    try {
      let pageToken = listing.token;
      let polledAt = null;
      let next;
      do {
        const response = await request(
          `${CHANGES_URL}?pageToken=${encodeURIComponent(pageToken)}&spaces=drive&pageSize=1000&fields=${encodeURIComponent(fields)}`
        );
        polledAt = polledAt || response.headers.get('Date');
        const body = await response.json();
        for (const { fileId, removed, file } of body.changes || []) {
          const gone = removed || !file || file.trashed;
          const folderChanged = fileId === folderId
            ? gone || file.name !== FOLDER_NAME
            : !gone && file.mimeType === FOLDER_MIME && file.name === FOLDER_NAME;
          // The folder or its manifest is no longer what was checked: check again from the start.
          if (folderChanged || fileId === manifestId) {
            forgetListing();
            return false;
          }
          if (gone || !(file.parents || []).includes(folderId)) files.delete(fileId);
          else files.set(fileId, file.appProperties || {});
        }
        next = body.nextPageToken;
        pageToken = next || body.newStartPageToken;
        if (!pageToken) throw new Error('DRIVE_410');
      } while (next);
      listing.token = pageToken;
      listing.polledAt = polledAt || new Date().toISOString();
      return true;
    } catch (error) {
      // Refused rather than unreachable: do without the change feed. A sign-in that really ended
      // fails the full listing too, and is reported from there.
      if (error instanceof AuthExpiredError || /^DRIVE_4(?!03|08|29)/.test(error.message)) {
        forgetListing();
        return false;
      }
      throw error;
    }
  }

  async function ensureFolder() {
    if (await pollChanges()) return listing.folderId;
    let found = await listFolders();
    if (found.length === 0) {
      const created = await request(`${FILES_URL}?fields=id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME }),
      });
      const folderId = (await created.json()).id;
      // Two devices signing in for the first time at once both find nothing and both create one,
      // and each would sync into its own — two half datasets. Look again: if another device's
      // folder came first, drop ours (still empty) and join theirs.
      found = await listFolders();
      if (found.length === 0 || found[0].id === folderId) {
        await writeManifest(folderId);
        return folderId;
      }
      await trashFile(folderId);
    }

    const folderId = found[0].id;
    const manifests = await listQuery(
      `name='${MANIFEST_NAME}' and '${folderId}' in parents and trashed=false`
    );
    if (manifests.length === 0) {
      // An empty folder without a manifest is a first sync that lost its connection between
      // creating the folder and writing the manifest — nothing in it to misjudge, so finish the
      // job. Only a folder that still holds data is the "someone changed it by hand" case.
      if ((await listQuery(`'${folderId}' in parents and trashed=false`)).length > 0) {
        throw new DriveFormatError('MANIFEST_MISSING');
      }
      await writeManifest(folderId);
      return folderId;
    }
    const manifest = await (await request(`${FILES_URL}/${manifests[0].id}?alt=media`)).json();
    if (!manifest || manifest.formatVersion !== FORMAT_VERSION) throw new DriveFormatError('MANIFEST_VERSION');
    knownManifestId = manifests[0].id;
    return folderId;
  }

  function readListing(files) {
    const records = new Map();
    const photos = new Map();
    let pack = null;
    for (const [fileId, props] of files) {
      if (props.cformPack) {
        if (!pack || props.cformPackAt > pack.at) pack = { fileId, digest: props.cformPack, at: props.cformPackAt };
      } else if (props.cformPhotoUid) {
        photos.set(props.cformPhotoUid, { fileId });
      } else if (props.cformUid) {
        records.set(props.cformUid, { store: props.cformStore, hash: props.cformHash, fileId });
      }
      // Anything else (the manifest, or a file the teacher dropped in herself) is ignored.
    }
    return { records, photos, pack };
  }

  async function readPack(fileId) {
    if (!canPack()) return null;
    return decodePack(await (await request(`${FILES_URL}/${fileId}?alt=media`)).arrayBuffer());
  }

  // A brand-new device's listing: the one written into the pack, plus everything that changed since.
  async function openFromPack(folderId) {
    if (!canPack() || !knownManifestId) return null;
    const [file] = await listQuery(
      `name='${PACK_NAME}' and '${folderId}' in parents and trashed=false`, { orderBy: 'modifiedTime desc' }
    );
    const pack = file && await readPack(file.id);
    if (!pack?.token) return null;
    const files = new Map([
      ...pack.records.map(([fileId, uid, store, hash]) => [fileId, recordProps(uid, store, hash)]),
      ...pack.photos.map(([fileId, photoUid]) => [fileId, photoProps(photoUid)]),
    ]);
    listing = {
      account: auth.account?.(), folderId, manifestId: knownManifestId, files, token: pack.token,
      listedAt: 0, expiresAt: Infinity, polledAt: null,
    };
    try {
      if (!await pollChanges()) return null;
    } catch (error) {
      forgetListing();
      throw error;
    }
    const cloudNow = listing.polledAt;
    listing.polledAt = null;
    listing.expiresAt = 0; // good for this one sync; the next one lists in full
    return { ...readListing(files), cloudNow, partial: true, packContent: pack };
  }

  // Rewrites the pack when it is a day old and no longer what the folder holds. `contentOf(uid)` gives
  // { hash, payload } of a record on this device; the pack is only written when it has every one. When it
  // can't be rewritten it is thrown away instead: it may hold a deleted child's records.
  async function writePack(folderId, contentOf, cloudNow) {
    if (listing?.folderId !== folderId || !listing.token) return;
    if (Date.now() - packCheckedAt < FULL_LISTING_EVERY_MS) return;
    const { token, files } = listing;
    const { records, photos, pack } = readListing(files);
    const writable = canPack() && records.size >= PACK_MIN_RECORDS;
    if (pack ? Date.parse(cloudNow) - Date.parse(pack.at) < PACK_EVERY_MS : !writable) return;
    packCheckedAt = Date.now();
    const digest = await hashPayload([...[...records.values()].map(({ hash }) => hash), ...photos.keys()].sort());
    if (pack?.digest === digest) return;
    const trashPacks = async keepId => {
      for (const [fileId, props] of [...files]) if (props.cformPack && fileId !== keepId) await trashFile(fileId);
    };
    if (!writable || [...records].some(([uid, { hash }]) => contentOf(uid)?.hash !== hash)) return trashPacks();
    const rows = [...records].map(([uid, { store, hash, fileId }]) => [fileId, uid, store, hash, contentOf(uid).payload]);
    const photoRows = [...photos].map(([photoUid, { fileId }]) => [fileId, photoUid]);
    const body = await encodePack({ token, records: rows, photos: photoRows });
    const appProperties = { cformPack: digest, cformPackAt: new Date(cloudNow).toISOString() };
    const id = await multipartUpload({
      metadata: pack ? { appProperties } : { name: PACK_NAME, parents: [folderId], appProperties },
      body, contentType: 'application/gzip', fileId: pack?.fileId,
    });
    rememberUpload(folderId, id, appProperties);
    // Two devices may each have made one.
    await trashPacks(id);
  }

  // The kept listing, to carry over to the next page opening — and taking it up again there.
  function checkpoint() {
    if (!listing) return null;
    const { account, folderId, manifestId, token, listedAt, files } = listing;
    return { account, folderId, manifestId, token, listedAt, files };
  }
  function resume(saved) {
    const expiresAt = Math.min(saved.listedAt + RESUME_WITHIN_MS, Date.now() + FULL_LISTING_EVERY_MS);
    listing = { ...saved, expiresAt, polledAt: null };
  }

  // `partial`: built from the change feed, not a full listing. A file missing from it must be
  // confirmed (forgetListing, then list again) before anything here is deleted.
  // `fresh`: this device holds nothing yet, so the pack's listing will do (with `packContent`).
  async function listCloud(folderId, { fresh = false } = {}) {
    if (listing?.polledAt && listing.folderId === folderId) {
      const cloudNow = listing.polledAt;
      listing.polledAt = null; // good for the one sync whose ensureFolder just asked
      return { ...readListing(listing.files), cloudNow, partial: true };
    }

    forgetListing();
    const opened = fresh && await openFromPack(folderId);
    if (opened) return opened;
    const account = auth.account?.();
    // Asked before listing, so a change made while the pages are read is seen again, not missed.
    const token = await request(`${CHANGES_URL}/startPageToken?fields=startPageToken`)
      .then(async response => (await response.json()).startPageToken)
      .catch(() => null); // no change feed: every sync lists in full
    const files = new Map();
    let manifestId = null;
    let pageToken = '';
    let cloudNow = null;

    do {
      const query = `'${folderId}' in parents and trashed=false`;
      const url =
        `${FILES_URL}?q=${encodeURIComponent(query)}` +
        `&fields=${encodeURIComponent('nextPageToken,files(id,name,appProperties)')}` +
        `&spaces=drive&pageSize=1000${pageToken ? `&pageToken=${pageToken}` : ''}`;
      const response = await request(url);
      // The cloud's own clock, taken from the response header. A device whose clock has drifted
      // would otherwise label a sync with a time that is simply wrong.
      cloudNow = cloudNow || response.headers.get('Date');
      const body = await response.json();

      for (const file of body.files || []) {
        files.set(file.id, file.appProperties || {});
        if (file.name === MANIFEST_NAME) manifestId = file.id;
      }
      pageToken = body.nextPageToken || '';
    } while (pageToken);

    if (token && manifestId) {
      const listedAt = Date.now();
      listing = {
        account, folderId, manifestId, files, token, listedAt, expiresAt: listedAt + FULL_LISTING_EVERY_MS, polledAt: null,
      };
    }
    return { ...readListing(files), cloudNow: cloudNow || new Date().toISOString(), partial: false };
  }

  // Own writes go straight into the kept listing: the change feed may report them late, and a record
  // just uploaded but not listed would look deleted by another device.
  function rememberUpload(folderId, fileId, appProperties) {
    if (listing?.folderId === folderId) listing.files.set(fileId, appProperties);
  }

  // The content hash rides along in appProperties so one files.list answers "what changed" for
  // the entire dataset without downloading a single record.
  async function uploadRecord(folderId, { uid, store, hash, payload, fileId }) {
    const appProperties = recordProps(uid, store, hash);
    const metadata = fileId ? { appProperties } : { name: `rec-${uid}.json`, parents: [folderId], appProperties };
    const id = await multipartUpload({
      metadata, body: JSON.stringify(payload), contentType: 'application/json', fileId,
    });
    rememberUpload(folderId, id, metadata.appProperties);
    return { fileId: id };
  }

  async function downloadRecord(fileId) {
    return (await request(`${FILES_URL}/${fileId}?alt=media`)).json();
  }

  async function uploadPhoto(folderId, { photoUid, blob, fileId }) {
    const metadata = fileId
      ? { appProperties: photoProps(photoUid) }
      : { name: `photo-${photoUid}.jpg`, parents: [folderId], appProperties: photoProps(photoUid) };
    const id = await multipartUpload({
      metadata, body: blob, contentType: blob.type || 'image/jpeg', fileId,
    });
    rememberUpload(folderId, id, metadata.appProperties);
    return { fileId: id };
  }

  async function downloadPhoto(fileId) {
    return (await request(`${FILES_URL}/${fileId}?alt=media`)).blob();
  }

  async function trashFile(fileId) {
    await request(`${FILES_URL}/${fileId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
    listing?.files.delete(fileId);
  }

  // A folder someone else shared with this account must not be written into as if it were ours.
  async function ownsFolder(folderId) {
    if (!folderId) return false;
    try {
      const file = await (await request(`${FILES_URL}/${folderId}?fields=id,ownedByMe`)).json();
      return file.ownedByMe === true;
    } catch (error) {
      if (error.message === 'DRIVE_404') return false;
      throw error;
    }
  }

  return {
    ownsFolder, ensureFolder, listCloud, forgetListing, checkpoint, resume, readPack, writePack, uploadRecord, downloadRecord, uploadPhoto, downloadPhoto, trashFile,
  };
}
