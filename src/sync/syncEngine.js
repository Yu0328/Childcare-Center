import { newUid, runRequest, putRecord, syncStateWriteCount } from '../storage/dbCore.js';
import {
  readSyncState, writeSyncState, writeSyncStates, deleteSyncState, bindSyncStateToFolder,
  listTombstones, deleteTombstone, purgeExpiredTombstones, takeListingMark, writeListingMark,
} from '../storage/syncStateDb.js';
import { readLocalSnapshot, applyRemoteRecord, addRemoteRecords, deleteLocalByUid, adoptUid } from './localSnapshot.js';
import { SYNC_STORES, storeSpec, canonicalJson, hashPayload, PHOTO_STORE } from './syncStores.js';
import { planSync } from './diff.js';
import { mergeFields } from './fieldMerge.js';
import { reconcileByNaturalKey } from './reconcile.js';
import {
  mapWithConcurrency, MAX_CONCURRENCY, FIRST_SYNC_CONCURRENCY, AuthExpiredError, DriveFormatError,
} from './driveClient.js';
import { syncPhotos, planPhotos } from './photoSync.js';
import { diffListing, rebuildListing } from './syncPack.js';

const STORE_ORDER = new Map(SYNC_STORES.map((spec, index) => [spec.store, index]));

function byDependencyOrder(a, b) {
  return STORE_ORDER.get(a.store) - STORE_ORDER.get(b.store);
}

// Downloads are saved a batch at a time, so a first sync cut short continues where it stopped.
const DOWNLOAD_BATCH = 200;
// Fewer records than this are quicker to download one by one than out of the whole pack.
const PACK_WORTH = 50;

// Batches in dependency order. The 月計畫 stores (the last ones) stay together: opening a plan that is
// only half here would add default activities and split shared items the cloud already has.
function downloadBatches(targets) {
  const sorted = [...targets].sort(byDependencyOrder);
  const firstPlan = sorted.findIndex(({ store }) => STORE_ORDER.get(store) >= STORE_ORDER.get('monthlyCoursePlans'));
  const cut = firstPlan === -1 ? sorted.length : firstPlan;
  const batches = [];
  for (let i = 0; i < cut; i += DOWNLOAD_BATCH) batches.push(sorted.slice(i, Math.min(i + DOWNLOAD_BATCH, cut)));
  if (cut < sorted.length) batches.push(sorted.slice(cut));
  return batches;
}

// Files vanishing from Drive look exactly like deletes made on another device. A few are taken at
// face value; this many at once (and this share of everything here) may be an accident in the
// Drive folder, so the teacher is asked first.
const MASS_DELETE_MIN = 20;
const MASS_DELETE_SHARE = 0.2;

// Bookkeeping fields carry no content of their own — every edit re-stamps `updatedAt`, so
// diffing it field-by-field would manufacture a "conflict" out of every genuine edit, even
// ones whose actual fields don't clash at all. (Whatever value survives a merge is moot anyway:
// the record gets re-uploaded, so both sides converge on one value regardless.)
const IGNORED_MERGE_FIELDS = new Set(['uid', 'updatedAt', 'isNew', 'createdAt']);
const omitIgnored = payload =>
  Object.fromEntries(Object.entries(payload).filter(([key]) => !IGNORED_MERGE_FIELDS.has(key)));

// No base content to compare with counts as an edit: keeping too much beats losing a teacher's words.
const isRealEdit = (base, payload) =>
  !base || canonicalJson(omitIgnored(base)) !== canonicalJson(omitIgnored(payload));

const parentUids = (store, payload) => Object.entries(storeSpec(store).refs)
  .filter(([field, ref]) => ref.kind === 'id' && payload[field])
  .map(([field]) => payload[field]);

// Whether the plan acts on anything the snapshot took from an earlier read (see readLocalSnapshot).
function actsOnReused(plan, snapshot, cloudRecords) {
  if (!snapshot.reused) return false;
  const { upToDate, ...work } = plan;
  const uids = Object.values(work).flat().map(item => item.uid ?? item);
  return snapshot.reused === 'all' ? uids.length > 0
    : uids.some(uid => (snapshot.records.get(uid) ?? cloudRecords.get(uid)).store === PHOTO_STORE);
}

export function createSyncEngine({
  drive, resolveConflicts, onStatus = () => {}, debounceMs = 2000,
  // Resolves 'delete', 'keep' (upload them again), or anything else for "not decided yet".
  confirmMassDelete = async () => 'delete',
  onProblem = () => {},
}) {
  let status = {
    phase: 'idle', textSyncedAt: null, photoSyncedAt: null, photoPending: 0, needsReview: 0,
    conflictsWaiting: 0, deletesWaiting: 0, error: null,
  };
  let running = null;
  let resumed = false;
  // With thousands of records, reading the sync state is a good part of a sync that has nothing to do.
  let stateRead = null;
  async function currentState({ fresh = false } = {}) {
    const writes = syncStateWriteCount();
    if (fresh || stateRead?.writes !== writes) stateRead = { writes, rows: await readSyncState() };
    return stateRead.rows;
  }
  let debounceTimer = null;

  function setStatus(changes) {
    status = { ...status, ...changes };
    onStatus(status);
    return status;
  }

  // The payload itself, not just its hash, is the base of the next three-way merge: without it
  // there is no way to tell "only the cloud changed this field" from a real disagreement.
  async function persistBase(uid, store, payload, fileId, cloudNow) {
    await writeSyncState({
      uid, store, hash: await hashPayload(payload), base: payload, fileId, syncedAt: cloudNow,
    });
  }

  // 都保留 = two records, both flagged so the teacher can sort them out later. The design is
  // explicit that the system must not guess a combined result.
  async function keepBoth(uid, store, cloudPayload, snapshot) {
    const localEntry = snapshot.records.get(uid);
    if (localEntry) {
      const stored = await runRequest(store, 'readonly', objectStore => objectStore.get(localEntry.id));
      if (stored) await putRecord(store, { ...stored, needsReview: true });
    }
    const freshUid = newUid();
    await applyRemoteRecord(
      { store, uid: freshUid, payload: { ...cloudPayload, uid: freshUid, needsReview: true } },
      snapshot
    );
  }

  async function runOnce() {
    setStatus({ phase: 'syncing', error: null });

    stateRead = null; // other tabs write it too
    const mark = takeListingMark();
    if (mark && !resumed && drive.resume) {
      const known = await currentState();
      if (known.size > 0) drive.resume({ ...mark, files: rebuildListing(known, mark) });
    }
    resumed = true;

    const folderId = await drive.ensureFolder();
    await bindSyncStateToFolder(folderId);
    await purgeExpiredTombstones(Date.now());

    // A copy: forgetSynced below edits it.
    let state = new Map(await currentState());
    let snapshot = await readLocalSnapshot({ fresh: state.size === 0 });
    // state is empty only before this device's very first successful sync — the one time there
    // can be a large existing dataset to move in a single pass. An everyday sync only touches a
    // handful of changed records, where the extra rate-limit exposure of the higher value buys
    // nothing, so it's used only for this one pass and not carried into any later sync.
    const concurrency = state.size === 0 ? FIRST_SYNC_CONCURRENCY : MAX_CONCURRENCY;
    const {
      records: cloudRecords, photos: cloudPhotos, cloudNow, partial, pack, packContent,
    } = await drive.listCloud(folderId, { fresh: state.size === 0 && snapshot.records.size === 0 });

    // A record's content: out of the pack when it is certainly the listed version, else its own file.
    let packed = null;
    const openPack = async count => {
      if (packed || count < PACK_WORTH || !(packContent || pack)) return;
      const content = packContent ?? await drive.readPack(pack.fileId).catch(() => null);
      packed = new Map((content?.records ?? []).map(([, uid, , hash, payload]) => [uid, { hash, payload }]));
    };
    const fetchPayload = async (uid, { hash, fileId }) => {
      const row = packed?.get(uid);
      if (row?.payload && row.hash === hash && await hashPayload(row.payload) === hash) return row.payload;
      return drive.downloadRecord(fileId);
    };

    // First sign-in on this device: no base for anything, so uids invented independently on each
    // side have to be matched up by natural key first or the sync duplicates the whole dataset.
    const recordState = new Map([...state].filter(([, row]) => row.store !== 'photo'));
    if (recordState.size === 0 && snapshot.records.size > 0 && cloudRecords.size > 0) {
      const cloudPayloads = new Map();
      await openPack(cloudRecords.size);
      await mapWithConcurrency([...cloudRecords], concurrency, async ([uid, cloudEntry]) => {
        cloudPayloads.set(uid, {
          store: cloudEntry.store, payload: await fetchPayload(uid, cloudEntry),
        });
      });

      const { adopt } = reconcileByNaturalKey({
        localRecords: new Map([...snapshot.records].map(([uid, e]) => [uid, { store: e.store, payload: e.payload }])),
        cloudRecords: cloudPayloads,
      });
      for (const [localUid, cloudUid] of adopt) {
        const entry = snapshot.records.get(localUid);
        if (entry) await adoptUid(entry.store, entry.id, cloudUid, snapshot);
      }
      // Adoption rewrote uids, so the payloads and indexes have to be rebuilt before diffing.
      if (adopt.size > 0) snapshot = await readLocalSnapshot();
    }

    const makePlan = async () => planSync({
      local: snapshot.records, cloud: cloudRecords, state, tombstones: await listTombstones(),
    });
    let plan = await makePlan();
    // Deleted on both sides: what is left is a sync record of nothing, which would count as unsynced for good.
    const goneBothSides = [...recordState.keys()].filter(uid => !snapshot.records.has(uid) && !cloudRecords.has(uid));
    // Nothing is deleted here on the word of the change feed alone: start over with a full listing.
    if (partial && plan.localDeletes.length + plan.editedHereDeletedThere.length + goneBothSides.length > 0) {
      drive.forgetListing();
      return runOnce();
    }
    if (actsOnReused(plan, snapshot, cloudRecords)) {
      snapshot = await readLocalSnapshot({ fresh: true });
      plan = await makePlan();
    }

    // Makes a record count as never synced: the upload pass sends it up again, with any photos the
    // cloud no longer has.
    const forgetSynced = async uid => {
      await deleteSyncState(uid);
      state.delete(uid);
      const entry = snapshot.records.get(uid);
      for (const photo of (entry?.store === PHOTO_STORE && entry.record.photos) || []) {
        if (!cloudPhotos.has(photo.photoUid)) await deleteSyncState(photo.photoUid);
      }
    };

    // --- edited on one side, deleted on the other: the edit wins ---
    const rescued = new Set();
    const toRescue = [];
    for (const uid of plan.editedHereDeletedThere) {
      const { store, payload } = snapshot.records.get(uid);
      if (isRealEdit(state.get(uid).base, payload)) toRescue.push({ uid, store, payload });
      else plan.localDeletes.push(uid);
    }
    const checked = await mapWithConcurrency(plan.deletedHereEditedThere, concurrency, async target => ({
      ...target, payload: await drive.downloadRecord(target.fileId),
    }));
    for (const result of checked) {
      if (!result.ok) continue; // can't tell what changed: neither side is touched until the next sync
      const { uid, fileId, payload } = result.value;
      if (isRealEdit(state.get(uid).base, payload)) toRescue.push({ uid, store: cloudRecords.get(uid).store, payload });
      else plan.trashes.push({ uid, fileId });
    }
    // Whatever it belongs to (its 總表, its child) was usually deleted in the same go; without that
    // the kept record would have nowhere to show.
    const beingDeleted = new Set([...plan.localDeletes, ...plan.trashes.map(item => item.uid)]);
    while (toRescue.length > 0) {
      const { uid, store, payload } = toRescue.pop();
      if (rescued.has(uid)) continue;
      rescued.add(uid);
      for (const parent of parentUids(store, payload)) {
        if (!beingDeleted.has(parent)) continue;
        const entry = snapshot.records.get(parent)
          ?? { store: cloudRecords.get(parent).store, payload: state.get(parent)?.base ?? {} };
        toRescue.push({ uid: parent, store: entry.store, payload: entry.payload });
      }
    }
    plan.localDeletes = plan.localDeletes.filter(uid => !rescued.has(uid));
    plan.trashes = plan.trashes.filter(item => !rescued.has(item.uid));
    for (const uid of rescued) {
      await forgetSynced(uid);
      await deleteTombstone(uid);
      (snapshot.records.has(uid) ? plan.creates : plan.downloads).push(uid);
    }

    let deletesWaiting = 0;
    const missing = plan.localDeletes.map(uid => snapshot.records.get(uid));
    if (missing.length >= MASS_DELETE_MIN && missing.length >= snapshot.records.size * MASS_DELETE_SHARE) {
      const answer = await confirmMassDelete({
        count: missing.length,
        childNames: missing.filter(entry => entry.store === 'children').map(entry => entry.record.name),
      });
      if (answer === 'keep') {
        // Forgetting the base turns each into a brand-new record, which the upload pass sends up.
        for (const uid of plan.localDeletes) await forgetSynced(uid);
        plan.creates.push(...plan.localDeletes);
      } else if (answer !== 'delete') {
        deletesWaiting = missing.length;
      }
      if (answer !== 'delete') plan.localDeletes = [];
    }

    // --- downloads (cloud-only or cloud-newer) ---
    const downloadTargets = plan.downloads.map(uid => ({ uid, ...cloudRecords.get(uid) }));
    await openPack(downloadTargets.length);
    const fetched = [];
    for (const batch of downloadBatches(downloadTargets)) {
      const results = await mapWithConcurrency(batch, concurrency, async target => ({
        ...target, payload: await fetchPayload(target.uid, target),
      }));
      fetched.push(...results);
      // Parents come first, so a record that defers here is waiting for one that isn't coming this
      // time (its download failed, or it was just edited here); the next sync retries it.
      const items = results.filter(result => result.ok).map(result => result.value);
      const isHere = new Map(items.map(item => [item, snapshot.records.has(item.uid)]));
      await addRemoteRecords(items.filter(item => !isHere.get(item)), snapshot, cloudNow);
      for (const item of items.filter(each => isHere.get(each))) {
        const outcome = await applyRemoteRecord(
          { store: item.store, uid: item.uid, payload: item.payload }, snapshot
        );
        if (outcome !== 'deferred') await persistBase(item.uid, item.store, item.payload, item.fileId, cloudNow);
      }
      if (results.some(result => result.error instanceof AuthExpiredError)) break; // reported below
    }

    // --- merges (both sides changed since the last agreed base) ---
    const mergeTargets = plan.merges.map(uid => ({ uid, ...cloudRecords.get(uid) }));
    const mergeFetched = await mapWithConcurrency(mergeTargets, concurrency, async target => ({
      ...target, payload: await drive.downloadRecord(target.fileId),
    }));

    const conflicts = [];
    const autoMerged = [];
    for (const result of mergeFetched) {
      if (!result.ok) continue;
      const { uid, store, fileId, payload: cloudPayload } = result.value;
      const localEntry = snapshot.records.get(uid);
      if (!localEntry) continue;
      const stateRow = state.get(uid);
      const base = stateRow ? stateRow.base || null : null;
      const { merged, conflicts: clashes } = mergeFields(
        base && omitIgnored(base), omitIgnored(localEntry.payload), omitIgnored(cloudPayload),
        { unionArrayFields: store === PHOTO_STORE ? ['photos'] : [] }
      );
      if (clashes.length === 0) {
        autoMerged.push({ uid, store, fileId, merged: { ...localEntry.payload, ...merged } });
      } else {
        conflicts.push({
          uid, store, fileId, fields: clashes, localPayload: localEntry.payload, cloudPayload,
        });
      }
    }

    // A deferred write (the merged/cloud payload's foreign key isn't resolvable locally yet) must
    // not be treated as settled — finalizing it here would let the upload pass below push the
    // local, unmerged payload and silently overwrite the concurrent cloud edit it was supposed to
    // merge with. Skipping it leaves both the record and its uid untouched for a later sync.
    const deferredUids = new Set();
    // Conflicts resolveConflicts gave no answer for (the teacher is mid-edit): neither side is
    // touched, so the next sync asks again.
    let conflictsWaiting = 0;
    for (const item of autoMerged.sort(byDependencyOrder)) {
      const outcome = await applyRemoteRecord({ store: item.store, uid: item.uid, payload: item.merged }, snapshot);
      if (outcome === 'deferred') deferredUids.add(item.uid);
    }

    if (conflicts.length > 0) {
      const answers = await resolveConflicts(conflicts.map(c => ({
        uid: c.uid, store: c.store, fields: c.fields, localPayload: c.localPayload, cloudPayload: c.cloudPayload,
      })));
      const choices = new Map(answers.map(answer => [answer.uid, answer.choice]));
      for (const conflict of conflicts.sort(byDependencyOrder)) {
        const choice = choices.get(conflict.uid);
        if (!choice) {
          deferredUids.add(conflict.uid);
          conflictsWaiting += 1;
        } else if (choice === 'cloud') {
          const outcome = await applyRemoteRecord(
            { store: conflict.store, uid: conflict.uid, payload: conflict.cloudPayload }, snapshot
          );
          if (outcome === 'deferred') deferredUids.add(conflict.uid);
        } else if (choice === 'both') {
          await keepBoth(conflict.uid, conflict.store, conflict.cloudPayload, snapshot);
        }
        // 'local' needs no local write; the upload pass below pushes it to the cloud.
      }
      snapshot = await readLocalSnapshot();
    }

    // --- uploads (local-only, local-newer, and everything a merge/conflict just settled) ---
    const settledUids = [...autoMerged, ...conflicts]
      .map(item => item.uid)
      .filter(uid => !deferredUids.has(uid));
    const uploadUids = new Set([...plan.creates, ...plan.uploads, ...settledUids]);
    // 都保留 minted brand-new uids; they are in neither the plan nor the state, so pick them up
    // by scanning for records the cloud has never seen.
    for (const [uid] of snapshot.records) {
      if (!state.has(uid) && !cloudRecords.has(uid)) uploadUids.add(uid);
    }

    const uploadTargets = [...uploadUids]
      .map(uid => {
        const entry = snapshot.records.get(uid);
        if (!entry) return null;
        // The cloud's own file id, not the remembered one: a record another device put back after a
        // mass delete lives in a new file, and the remembered file is in the trash.
        return { uid, store: entry.store, payload: entry.payload, fileId: cloudRecords.get(uid)?.fileId };
      })
      .filter(Boolean);

    const uploaded = await mapWithConcurrency(uploadTargets, concurrency, async target => {
      const hash = await hashPayload(target.payload);
      const { fileId } = await drive.uploadRecord(folderId, {
        uid: target.uid, store: target.store, hash, payload: target.payload, fileId: target.fileId,
      });
      await persistBase(target.uid, target.store, target.payload, fileId, cloudNow);
    });

    // --- deletes both ways ---
    await mapWithConcurrency(plan.trashes, concurrency, async ({ uid, fileId }) => {
      await drive.trashFile(fileId);
      await deleteSyncState(uid);
      await deleteTombstone(uid);
    });
    // A tombstone whose cloud file is already gone has done its job.
    for (const tombstone of await listTombstones()) {
      if (!cloudRecords.has(tombstone.uid)) await deleteTombstone(tombstone.uid);
    }

    for (const uid of plan.localDeletes) {
      const entry = snapshot.records.get(uid);
      if (entry && !await deleteLocalByUid(entry.store, uid, snapshot)) continue;
      await deleteSyncState(uid);
    }

    for (const uid of goneBothSides) await deleteSyncState(uid);

    // Records already identical on both sides still need a current base row (both devices may have
    // made the same change, such as filling in createdAt), or the next one-sided edit would be
    // escalated to a conflict and signing out would count them as unsynced.
    const settled = [];
    for (const uid of plan.upToDate) {
      const cloudEntry = cloudRecords.get(uid);
      const stateRow = state.get(uid);
      if (stateRow?.base && stateRow.hash === cloudEntry.hash) continue;
      const entry = snapshot.records.get(uid);
      // An edit saved during this sync isn't what the cloud holds: left for the next one.
      if (entry?.hash !== cloudEntry.hash) continue;
      settled.push({
        uid, store: entry.store, hash: entry.hash, base: entry.payload, fileId: cloudEntry.fileId, syncedAt: cloudNow,
      });
    }
    await writeSyncStates(settled);

    // --- photos ---
    state = await currentState();
    snapshot = await readLocalSnapshot();
    if (Object.values(planPhotos({ snapshot, cloudPhotos, state })).some(list => list.length > 0)) {
      state = await currentState({ fresh: true });
      if (snapshot.reused) snapshot = await readLocalSnapshot({ fresh: true });
    }
    const photoResult = await syncPhotos({ drive, folderId, snapshot, cloudPhotos, state, cloudNow, concurrency });

    const needsReview = [...snapshot.records.values()].filter(entry => entry.record.needsReview).length;
    const textResults = [...checked, ...fetched, ...mergeFetched, ...uploaded];
    const textFailed = textResults.some(result => !result.ok);

    // The worker pools report each failure instead of throwing, so a token that ran out partway
    // through a batch showed up here as a plain failure — "同步失敗，稍後會自動重試", which never
    // succeeds on its own. Surface it as the sign-in problem it is.
    if (photoResult.authExpired || textResults.some(result => result.error instanceof AuthExpiredError)) {
      throw new AuthExpiredError('AUTH_EXPIRED');
    }
    // The header only ever says "同步失敗"; the console is the one place the real cause shows up
    // when a single browser fails and the others don't. uid/store only — the payload is PII.
    for (const result of textResults) {
      if (result.ok) continue;
      console.error('sync record failed', result.item.store, result.item.uid, result.error);
      onProblem(result.error);
    }

    const done = setStatus({
      phase: 'done',
      textSyncedAt: textFailed ? status.textSyncedAt : cloudNow,
      photoSyncedAt: photoResult.failed > 0 ? status.photoSyncedAt : cloudNow,
      photoPending: photoResult.failed,
      needsReview,
      conflictsWaiting,
      deletesWaiting,
      error: textFailed ? 'NETWORK' : null,
    });

    // --- shortcuts for the next page opening and the next new device; the sync itself is over ---
    try {
      await drive.writePack?.(folderId, uid => snapshot.records.get(uid), cloudNow);
      const kept = drive.checkpoint?.();
      if (kept) {
        const { files, ...rest } = kept;
        const difference = diffListing(files, await currentState());
        if (difference) writeListingMark({ ...rest, ...difference });
      }
    } catch (err) {
      console.warn('sync shortcuts not written', err);
    }
    return done;
  }

  async function runSync() {
    // Overlapping syncs would read a snapshot the other one is midway through changing, so a
    // second call just waits for the one in flight.
    if (running) return running;
    running = (async () => {
      try {
        return await runOnce();
      } catch (err) {
        if (err instanceof AuthExpiredError) return setStatus({ phase: 'auth', error: 'AUTH_EXPIRED' });
        if (err instanceof DriveFormatError) return setStatus({ phase: 'format', error: 'FORMAT' });
        console.error('sync failed', err);
        onProblem(err);
        return setStatus({ phase: 'error', error: 'NETWORK' });
      } finally {
        running = null;
      }
    })();
    return running;
  }

  // Every keystroke-driven save would otherwise be its own round trip.
  function scheduleSync() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runSync();
    }, debounceMs);
  }

  // Signing in may change whose token is held; a queued sync must not wake up into that.
  function cancelScheduled() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  // The silent auto-update holds off while this is true, so a reload never cuts a Drive upload short.
  return { runSync, scheduleSync, cancelScheduled, getStatus: () => status, isBusy: () => Boolean(running || debounceTimer) };
}
