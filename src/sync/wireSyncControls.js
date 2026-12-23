// src/sync/wireSyncControls.js
import { setWriteListener, activeDbName, setActiveDbName } from '../storage/dbCore.js';
import {
  initAccounts, currentIdentity, dbForIdentity, useGuest, claimAccount, accountForDb,
  guestDecision, declineGuest, adoptGuest, clearAccount, otherAccounts, ACCOUNTS_KEY,
  startIdentity, rememberTabIdentity,
} from '../storage/accounts.js';
import { readSyncFolderId } from '../storage/syncStateDb.js';
import { countUnsynced, guestSummary } from './unsynced.js';
import { askChoice, showBusy } from '../ui/accountPrompts.js';
import { isAtHome } from '../app.js';
import { hasUnsavedInput } from '../ui/unsavedInput.js';
import {
  createGoogleAuth, readSyncMode, writeSyncMode, clearSyncMode, isOffline, SYNC_NAME_KEY,
} from './googleAuth.js';
import { createDriveClient } from './driveClient.js';
import { fetchReportPhotos } from './photoSync.js';
import { setPhotoFetcher } from '../storage/photoFetcher.js';
import { createSyncEngine } from './syncEngine.js';
import { renderSignInChoiceView } from '../ui/signInChoiceView.js';
import { renderSyncHeader } from '../ui/syncHeader.js';
import { renderConflictResolveView } from '../ui/conflictResolveView.js';
import { logProblem } from '../ui/problemLog.js';

export function wireSyncControls({
  clientId,
  syncSlot,
  createAuth = config => createGoogleAuth(config),
  createDrive = config => createDriveClient(config),
  createEngine = config => createSyncEngine(config),
  // Guest mode's export/import backup buttons live inside syncHeader's own template (see
  // renderSyncHeader) rather than the static page markup, since google mode doesn't need them at
  // all — wireBackupControls has to be re-run against the freshly-created elements every time
  // paintHeader('guest') replaces them. Optional so tests that don't care about backup wiring
  // don't need to pass a no-op.
  wireBackup,
  // Same story for the 加入主畫面 button, which both modes' headers create afresh.
  wireInstall,
  reload = () => location.reload(),
  ask = askChoice,
  busy = showBusy,
}) {
  const auth = createAuth({ clientId });
  let syncSub = null;
  // Sync gets a token only for the account whose data this tab has open.
  const drive = createDrive({ auth: { getAccessToken: () => auth.getAccessTokenFor(syncSub), account: () => syncSub } });
  // Claiming old data asks Drive as the account being claimed, before this tab syncs as it.
  const ownsFolderAs = sub => folderId => createDrive({ auth: { getAccessToken: () => auth.getAccessTokenFor(sub) } }).ownsFolder(folderId);
  let header = null;
  let appContainer = null;
  let resumeApp = null;
  let syncing = false;
  let listenersWired = false;
  // True once the app has been drawn: from then on, changing database means reloading the page.
  let entered = false;
  let flowRunning = false;
  // Whose data this tab has open ('guest', 'pending' or a sub); another tab re-pointing that database makes it stale.
  let tabIdentity = null;
  let recheckAfterFlow = false;
  let reloadPromptOpen = false;
  // Set once this tab has asked to reload; nothing it sees after that is another tab's doing.
  let reloading = false;
  // Every page-lifetime listener and the poll go through this, so dispose() can remove them (tests).
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let pollTimer = null;
  let expiryPromptOpen = false;
  // The only triggers otherwise are a local write, a tab regaining foreground, and coming back
  // online — a tab left open and focused the whole time (exactly how a desk computer tends to
  // sit) never notices another device's changes on its own. This bounds that gap without needing
  // a real push channel.
  const POLL_INTERVAL_MS = 120000;

  // The conflict screen takes over the app area, then hands it back. It is the only part of sync
  // allowed to interrupt the teacher, and only for genuine same-field disagreements.
  // Only a real popup counts: on a computer the add-forms are <dialog>s that stand open in the page.
  const isModal = dialog => { try { return dialog.matches(':modal'); } catch { return false; } };
  async function resolveConflicts(conflicts) {
    if (!appContainer) return conflicts.map(conflict => ({ uid: conflict.uid, choice: 'local' }));
    // Mid-edit (typed but unsaved, or a popup open): taking over the screen would throw that away.
    // No answer leaves these records alone until the next sync.
    if (hasUnsavedInput(document.body) || [...document.querySelectorAll('dialog[open]')].some(isModal)) return [];
    const choices = await renderConflictResolveView(appContainer, { conflicts });
    if (resumeApp) resumeApp();
    return choices;
  }

  // 稍後再決定 holds until 立即同步 is pressed or the page reopens: the background sync runs every
  // two minutes and must not ask each time.
  let massDeletePutOff = false;
  async function confirmMassDelete({ count, childNames }) {
    if (massDeletePutOff) return 'later';
    const who = childNames.length ? `，包含${childNames.slice(0, 5).join('、')}${childNames.length > 5 ? `等 ${childNames.length} 位幼兒` : ''}` : '';
    const answer = await ask({
      title: '雲端少了很多資料',
      message: `雲端上有 ${count} 筆資料不見了${who}。這台裝置上都還在。\n\n如果是有人刻意刪除的，選「這台也刪除」；不確定的話，選「保留並傳回雲端」。`,
      buttons: [
        { label: '保留並傳回雲端', value: 'keep', primary: true },
        { label: '這台也刪除', value: 'delete', danger: true },
        { label: '稍後再決定', value: 'later' },
      ],
    });
    if (answer === 'keep' || answer === 'delete') return answer;
    massDeletePutOff = true;
    return 'later';
  }

  const engine = createEngine({
    onProblem: err => logProblem('同步', err),
    drive,
    resolveConflicts,
    confirmMassDelete,
    onStatus: status => header && header.update(status),
  });

  function paintHeader(mode) {
    header = renderSyncHeader(syncSlot, {
      mode,
      // This tab's account's own name: the device-wide last name may be another tab's account.
      name: accountForDb(activeDbName()).name,
      status: engine.getStatus(),
      // A failed sign-in throws through to the guest header, which shows its own message.
      onSignIn: () => signInFlow(),
      onSignOut: () => signOutFlow(),
      onSyncNow: async () => {
        if (flowRunning) return;
        massDeletePutOff = false;
        if (engine.getStatus().error === 'AUTH_EXPIRED') {
          try {
            await signInFlow();
          } catch (err) {
            // cancelled or offline — the header keeps showing 登入已失效 with the same button
          }
          return;
        }
        return syncNow();
      },
    });
    if (mode === 'guest' && wireBackup) {
      wireBackup(syncSlot.querySelector('#export-backup'), syncSlot.querySelector('#import-backup'), {
        canImport: () => accountForDb(activeDbName()).identity === 'guest',
      });
    }
    if (wireInstall) wireInstall(syncSlot.querySelector('[data-action="install"]'), mode);
  }

  // Registered once and left in place for the page's lifetime; the `syncing` guard (not
  // add/removeEventListener) is what stops them after sign-out. Re-adding a fresh pair on every
  // sign-in would both accumulate listeners on a shared device and — the actual bug this guards
  // against — keep firing scheduleSync() for a tab that has since signed out, which fails with
  // AUTH_REQUIRED and paints "同步失敗" over what is now the guest header.
  function wireListenersOnce() {
    if (listenersWired) return;
    listenersWired = true;
    document.addEventListener('visibilitychange', () => {
      if (syncing && !document.hidden) engine.scheduleSync();
    }, { signal });
    window.addEventListener('online', () => {
      if (syncing) engine.scheduleSync();
    }, { signal });
    pollTimer = setInterval(() => {
      if (syncing && !document.hidden) engine.scheduleSync();
    }, POLL_INTERVAL_MS);
    // Capture phase: runs inside the click itself, so Google's renew popup is allowed to open.
    document.addEventListener('click', () => {
      if (syncing && syncSub !== 'guest' && syncSub !== 'pending') auth.renewIfExpiringSoon(syncSub);
    }, { capture: true, signal });
  }

  function onWrite() {
    engine.scheduleSync();
    const expired = !auth.isTokenValid() || engine.getStatus().error === 'AUTH_EXPIRED';
    // Offline there is no signing in anyway; one reminder at a time however many records a save writes.
    if (!expired || expiryPromptOpen || isOffline()) return;
    expiryPromptOpen = true;
    ask({
      message: '登入已失效，這筆資料已存在這台裝置上，但還沒同步到雲端。',
      buttons: [{ label: '重新登入並同步', value: 'resync', primary: true }, { label: '稍後再說', value: 'later' }],
    }).then(answer => {
      expiryPromptOpen = false;
      if (answer === 'resync') return signInFlow();
    }).catch(() => {});
  }

  function beginSyncing(sub) {
    syncing = true;
    syncSub = sub;
    setTabIdentity(sub);
    // The design's two triggers: after a save (debounced) and on open / back to foreground.
    setWriteListener(onWrite);
    setPhotoFetcher(reportId => fetchReportPhotos({ drive, reportId }));
    wireListenersOnce();
  }

  function startSyncing(sub) {
    paintHeader('google');
    beginSyncing(sub);
    engine.runSync();
  }

  // Also drops a queued sync: it must not wake up after the token has changed hands.
  function stopSyncing() {
    syncing = false;
    setWriteListener(null);
    setPhotoFetcher(null);
    engine.cancelScheduled();
  }

  // Reading another database (withDatabase) swaps this tab's database for a moment; a sync
  // running then would read the wrong data.
  async function waitForRunningSync() {
    while (engine.isBusy?.()) await new Promise(resolve => setTimeout(resolve, 200));
  }

  function setTabIdentity(identity) {
    tabIdentity = identity;
    rememberTabIdentity(identity);
  }

  // Returns true when the page is reloading into the new database.
  function switchTo(dbName) {
    if (dbName === activeDbName()) return false;
    if (!entered) {
      setActiveDbName(dbName);
      return false;
    }
    // The reloaded tab reopens by its own remembered identity: make that the one switched to.
    setTabIdentity(accountForDb(dbName).identity);
    reloading = true;
    auth.stashForReload();
    reload();
    return true;
  }

  const OK = [{ label: '我知道了', value: 'ok', primary: true }];

  // Switching data reloads the page; only typed-but-unsaved text would be lost.
  // shortcut: a dragged photo order or 排順序 not yet saved isn't detected and is lost; add a check if teachers hit it.
  function unsavedHere() {
    return entered && hasUnsavedInput(appContainer);
  }

  // Puts things back as they were before a sign-in the app did not (or could not) use.
  function restore(before) {
    if (before.mode) writeSyncMode(before.mode); else clearSyncMode();
    localStorage.setItem(SYNC_NAME_KEY, before.name);
    if (before.syncing) {
      beginSyncing(before.syncSub);
      engine.scheduleSync();
    }
  }

  // Every way of signing in (choice screen, guest header, expired login, prompts) comes here.
  // The popup may open from any screen; only changing account needs the home screen.
  // Resolves true once signed in (syncing, or reloading into the account).
  async function signInFlow() {
    if (flowRunning) return;
    flowRunning = true;
    const before = { syncing, syncSub, mode: readSyncMode(), name: localStorage.getItem(SYNC_NAME_KEY) || '' };
    stopSyncing();
    try {
      let signedIn;
      try {
        signedIn = await auth.signIn();
      } catch (err) {
        restore(before);
        throw err;
      }
      const { sub, name } = signedIn;
      await waitForRunningSync();
      if (sub === before.syncSub) {
        startSyncing(sub); // the same account signing in again
        return true;
      }
      if (unsavedHere()) {
        auth.discardToken();
        restore(before);
        const fromGuest = ['guest', 'pending'].includes(currentIdentity());
        await ask({ message: `這個畫面有還沒儲存的內容，請先儲存或取消，再${fromGuest ? '登入' : '換帳號'}。`, buttons: OK });
        return;
      }
      // changeAccount reads other databases by swapping this tab's database: nothing may be tapped meanwhile.
      const closeBusy = busy();
      try {
        await changeAccount(sub, name);
        return true;
      } catch (err) {
        auth.discardToken();
        restore(before);
        throw err;
      } finally {
        closeBusy();
      }
    } finally {
      endFlow();
    }
  }

  // A change from another tab that arrived mid-flow was put off (the flow may have borrowed another
  // database's name); look at it now.
  function endFlow() {
    flowRunning = false;
    if (recheckAfterFlow) {
      recheckAfterFlow = false;
      checkOtherTabs();
    }
  }

  async function changeAccount(sub, name) {
    let { dbName } = await claimAccount({ sub, name, ownsFolder: ownsFolderAs(sub) });

    const guestDb = dbForIdentity('guest');
    if (guestDb !== dbName) {
      const { childCount, recordCount, fingerprint } = await guestSummary(guestDb);
      if (recordCount > 0 && guestDecision(sub, fingerprint) === 'ask' && await mayAdoptGuest(sub, guestDb)) {
        // With a folder key it is this account's own earlier synced data, not something a guest made.
        const what = readSyncFolderId(guestDb) ? '你之前同步過的資料' : '未登入時建立的資料';
        const answer = await ask({
          message: `這台裝置上有${what}（${childCount} 位幼兒），要加入你的帳號嗎？`,
          buttons: [{ label: '加入我的帳號', value: 'adopt', primary: true }, { label: '不加入', value: 'decline' }],
        });
        if (answer === 'adopt') {
          const result = await adoptGuest(sub, { accountUnsynced: await countUnsynced(dbName) });
          if (result === 'blocked') {
            await ask({ message: '你在這台裝置上的資料還沒同步完成，暫時無法加入，下次登入會再詢問。', buttons: OK });
          } else {
            dbName = dbForIdentity();
          }
        } else if (answer === 'decline') {
          declineGuest(sub, fingerprint);
        }
      }
    }

    const waiting = [];
    for (const other of otherAccounts(sub)) {
      const count = await countUnsynced(other.dbName);
      if (count > 0) waiting.push(`${other.name}有 ${count} 筆資料還沒同步，存在這台電腦上，請轉告${other.name}回這台電腦登入一次。`);
    }
    if (waiting.length) await ask({ message: waiting.join('\n'), buttons: OK });

    // Prompts may have been open a long time: another tab may have re-pointed or cleared this account meanwhile.
    dbName = dbForIdentity(sub);
    if (!dbName) throw new Error('ACCOUNT_GONE');
    if (!switchTo(dbName)) startSyncing(sub);
  }

  // Guest data that was synced before (the old shared database, signed out before the update) belongs
  // to whoever owns that folder: only that account is offered it. If Drive can't say, ask another time.
  async function mayAdoptGuest(sub, guestDb) {
    const folderId = readSyncFolderId(guestDb);
    if (!folderId) return true;
    try {
      return await ownsFolderAs(sub)(folderId);
    } catch {
      return false;
    }
  }

  const signInHolds = () => auth.isTokenValid() && engine.getStatus().error !== 'AUTH_EXPIRED';

  async function signOutFlow() {
    if (flowRunning) return;
    flowRunning = true;
    let next;
    try {
      next = await signOutSteps();
    } finally {
      endFlow();
    }
    if (next === 'resync') {
      if (signInHolds()) return syncNow();
      return signInFlow();
    }
  }

  async function signOutSteps() {
    if (unsavedHere()) {
      await ask({ message: '這個畫面有還沒儲存的內容，請先儲存或取消，再登出。', buttons: OK });
      return;
    }
    const { identity, name } = accountForDb(activeDbName());
    const unsynced = await countUnsynced(activeDbName());
    let clear = false;
    if (unsynced > 0) {
      const relogin = signInHolds() ? '' : '重新登入';
      const answer = await ask({
        message: `還有 ${unsynced} 筆資料沒同步，要先${relogin}同步嗎？`,
        buttons: [
          { label: relogin ? '重新登入並同步' : '立即同步', value: 'resync', primary: true },
          { label: '仍要登出', value: 'signOut' },
          { label: '取消', value: 'cancel' },
        ],
      });
      if (answer === 'resync') return 'resync';
      if (answer !== 'signOut') return;
    } else {
      // Only a real account can be cleared, and only with nothing left to sync — clearing deletes the database.
      // Nor while the cloud is missing records this device may hold the only copy of.
      const canClear = !engine.getStatus().deletesWaiting && identity !== null && identity !== 'guest' && identity !== 'pending';
      const answer = await ask({
        message: '要登出嗎？',
        buttons: [
          { label: '登出', value: 'signOut', primary: true },
          ...(canClear ? [{ label: '登出並清除這台裝置上我的資料', value: 'clear', danger: true }] : []),
          { label: '取消', value: 'cancel' },
        ],
      });
      if (answer === 'clear') {
        const sure = await ask({
          message: `確定要清除${name}在這台裝置上的資料嗎？雲端上的資料不受影響，下次在這台裝置登入會重新下載。`,
          buttons: [{ label: '清除', value: 'clear', danger: true }, { label: '取消', value: 'cancel' }],
        });
        if (sure !== 'clear') return;
        clear = true;
      } else if (answer !== 'signOut') {
        return;
      }
    }

    stopSyncing();
    await waitForRunningSync();
    if (clear) {
      // A save in another tab of this account while the prompts were open: clearing would lose it.
      if (await countUnsynced(activeDbName()) > 0) {
        await ask({ message: '剛才又有資料還沒同步，這次沒有清除。請先同步後再試。', buttons: OK });
        beginSyncing(syncSub);
        engine.scheduleSync();
        return;
      }
      // Another tab may have re-pointed this account while the prompts were open: never delete a database this tab isn't showing.
      if (dbForIdentity(identity) !== activeDbName()) {
        await ask({ message: '這台裝置上的帳號資料剛被其他分頁改過，沒有清除。請重新整理後再試。', buttons: OK });
        beginSyncing(syncSub); // still signed in: keep syncing as before
        return;
      }
      await clearAccount(identity);
      await ask({
        message: `已清除這台裝置上${name}的資料。雲端上的資料都還在，下次在這台裝置登入會重新下載。`,
        buttons: [{ label: '確定', value: 'ok', primary: true }],
      });
    }
    auth.signOut();
    // Signed out = guest, as before accounts: the next open goes straight to the guest data.
    writeSyncMode('guest');
    syncSub = null;
    setTabIdentity('guest');
    if (!switchTo(useGuest())) paintHeader('guest');
  }

  // Only ever syncs the database of the account this tab is syncing as.
  function syncNow() {
    if (flowRunning || !syncSub || currentIdentity() !== syncSub) return;
    return engine.runSync();
  }

  // Deliberately not auto-resuming: a silent resume can still need to open a real, visible popup
  // when Google can't confirm the session invisibly, and doing that automatically ambushes the
  // person with a Google window they never asked for, with no time to be ready for it. Showing
  // the same choice screen a first-time visitor sees — rather than just a bare header button —
  // means the popup, if one appears, only ever follows a deliberate "使用 Google 登入" click on a
  // full screen the person is looking at, not a small button they might not even notice yet.
  function renderChoice(container, onDone) {
    renderSignInChoiceView(container, {
      onGoogle: async () => {
        if (await signInFlow()) onDone();
      },
      // Guest here means the last person is signed out: the guest's own data, never theirs.
      onGuest: () => {
        switchTo(useGuest());
        paintHeader('guest');
        onDone();
      },
    });
  }

  // Another tab changed which database belongs to whom (adopted this tab's guest data, cleared this
  // tab's account): this tab must not keep reading and writing a database that is no longer its own.
  function checkOtherTabs() {
    if (!entered || reloading || reloadPromptOpen || !localStorage.getItem(ACCOUNTS_KEY)) return;
    if (flowRunning) {
      recheckAfterFlow = true;
      return;
    }
    if (accountForDb(activeDbName()).identity === tabIdentity) return;
    stopSyncing();
    // Decided at the moment of reloading, so the token sits in storage only across the reload itself.
    const reloadNow = () => {
      reloading = true;
      // Carry the sign-in only for an account the table still has (its database re-pointed); a cleared one's token goes.
      if (!['guest', 'pending'].includes(tabIdentity) && dbForIdentity(tabIdentity)) auth.stashForReload();
      else auth.discardToken();
      reload();
    };
    if (isAtHome(appContainer)) {
      reloadNow();
      return;
    }
    // Any answer reloads: unsaved edits here would land in someone else's database.
    reloadPromptOpen = true;
    ask({ message: '這台裝置的資料剛在其他分頁變更，請重新整理頁面。', buttons: [{ label: '重新整理', value: 'reload', primary: true }] })
      .finally(reloadNow);
  }

  // A frozen or bfcached tab may never get the storage event, so it also checks on waking up.
  function watchOtherTabs() {
    window.addEventListener('storage', event => { if (event.key === ACCOUNTS_KEY) checkOtherTabs(); }, { signal });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkOtherTabs(); }, { signal });
    window.addEventListener('pageshow', event => { if (event.persisted) checkOtherTabs(); }, { signal });
  }

  async function gate(container, { onDone: showApp }) {
    initAccounts();
    watchOtherTabs();
    appContainer = container;
    resumeApp = showApp;
    const onDone = () => {
      entered = true;
      // A sign-in already set it (beginSyncing); only a guest or offline entry takes it from the database.
      if (!syncing) setTabIdentity(accountForDb(activeDbName()).identity);
      showApp();
    };
    // This tab's own identity decides its mode once another tab has changed the device-wide one.
    const identity = startIdentity();
    const mode = identity === currentIdentity() ? readSyncMode() : (identity === 'guest' ? 'guest' : 'google');

    if (mode === null) {
      renderChoice(container, onDone);
      return;
    }

    // The silent auto-update's reload carried this tab's sign-in over (googleAuth's
    // stashForReload) — no popup risk, the token is already in hand.
    if (mode === 'google' && auth.carriedOverReload?.() && !isOffline()) {
      const sub = auth.signedInSub();
      // A stash from before accounts existed says nobody's token it is: sign in from the choice screen.
      // Nor is a token for an account other than the one this tab opens as, unless it is here to claim old data.
      if (!sub || (sub !== identity && identity !== 'pending')) {
        auth.discardToken();
        renderChoice(container, onDone);
        return;
      }
      // Usually the account already open; for old data still waiting for its owner, this is where it's claimed.
      let dbName;
      try {
        // The name that came with this token; never the device-wide last name, which may be another tab's account.
        ({ dbName } = await claimAccount({ sub, name: auth.signedInName?.() ?? undefined, ownsFolder: ownsFolderAs(sub) }));
      } catch {
        // Drive couldn't answer (offline, 5xx): nothing was recorded; a normal sign-in retries the claim.
        auth.discardToken();
        renderChoice(container, onDone);
        return;
      }
      setActiveDbName(dbName);
      startSyncing(sub);
      onDone();
      return;
    }

    if (mode === 'google') {
      // A tab opening as guest while another tab's sign-out hasn't written the mode back yet: guest header.
      if (isOffline() && identity === 'guest') {
        paintHeader('guest');
        onDone();
        return;
      }
      if (isOffline()) {
        // Starting offline is normal, not an error: the app is local-first and will sync when the
        // network comes back (the 'online' listener above). No popup risk offline either way, so
        // this skips the choice screen and just continues — asking to choose again would block
        // someone from using the app at all until they're back online.
        paintHeader('google');
        beginSyncing(identity);
        onDone();
        return;
      }
      renderChoice(container, onDone);
      return;
    }

    paintHeader('guest');
    onDone();
  }

  return {
    gate,
    dispose: () => { lifetime.abort(); clearInterval(pollTimer); },
    isBusy: () => flowRunning || engine.isBusy() || Boolean(auth.isSigningIn?.()),
    prepareReload: () => auth.stashForReload(),
  };
}
