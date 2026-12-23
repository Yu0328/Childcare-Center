import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { wireSyncControls } from '../src/sync/wireSyncControls.js';
import { writeSyncMode, createGoogleAuth } from '../src/sync/googleAuth.js';
import { addChild, listChildren } from '../src/storage/db.js';
import { activeDbName, setActiveDbName, withDatabase, deleteDatabase } from '../src/storage/dbCore.js';
import { dbForIdentity, otherAccounts, claimAccount, currentIdentity, initAccounts } from '../src/storage/accounts.js';
import { syncFolderKey } from '../src/storage/syncStateDb.js';
import { CENTER } from '../src/centers.js';

// Every instance is disposed after its test, so no listener or interval leaks into the next one.
const live = [];
function wire(options) {
  const controls = wireSyncControls(options);
  live.push(controls);
  return controls;
}

const idleStatus = {
  phase: 'idle', textSyncedAt: null, photoSyncedAt: null, photoPending: 0, needsReview: 0, error: null,
};

// Like the real one, a token belongs to the account userinfo confirmed, and sync gets it by sub.
function fakeAuthFactory(behavior = {}) {
  return () => {
    let tokenSub = behavior.tokenSub ?? null;
    const signIn = behavior.signIn || (async () => ({ name: '小美', sub: 's1' }));
    return {
      signIn: async () => {
        const result = await signIn();
        tokenSub = result.sub;
        return result;
      },
      resume: behavior.resume || (async () => ({ name: '小美' })),
      getAccessTokenFor: async sub => {
        if (sub && sub === tokenSub) return `tok-${sub}`;
        throw new Error('AUTH_REQUIRED');
      },
      signedInSub: () => tokenSub,
      discardToken: () => { tokenSub = null; behavior.discardToken?.(); },
      signOut: () => { tokenSub = null; behavior.signOut?.(); },
      isSignedIn: behavior.isSignedIn || (() => true),
      isTokenValid: behavior.isTokenValid || behavior.isSignedIn || (() => true),
      signedInName: () => behavior.signedInName ?? null,
      stashForReload: behavior.stashForReload || (() => {}),
      renewIfExpiringSoon: behavior.renewIfExpiringSoon || (() => false),
    };
  };
}

function fakeEngine(overrides = {}) {
  return {
    runSync: overrides.runSync || (async () => idleStatus),
    scheduleSync: overrides.scheduleSync || (() => {}),
    getStatus: overrides.getStatus || (() => idleStatus),
    cancelScheduled: overrides.cancelScheduled || (() => {}),
    isBusy: () => false,
  };
}

// Answers prompts from the queue, else with each prompt's first button; records every prompt.
function fakeAsk(answers = []) {
  const queue = [...answers];
  const ask = vi.fn(async ({ buttons }) => (queue.length ? queue.shift() : buttons[0].value));
  ask.messages = () => ask.mock.calls.map(([options]) => options.message);
  return ask;
}

// gate() no longer auto-resumes a previously-signed-in device on load (see below) — every test
// that needs an actually-connected google header clicks through this same choice screen first.
async function clickSignIn(container, syncSlot) {
  container.querySelector('[data-action="sign-in-google"]').click();
  await vi.waitFor(() => expect(syncSlot.querySelector('[data-action="sync-sign-out"]')).toBeTruthy());
}

describe('wireSyncControls', () => {
  let container;
  let syncSlot;
  // An editor screen with text typed but not saved yet.
  function typedButUnsaved() {
    container.innerHTML = '<div data-screen="editor"><input value="a"></div>';
    container.querySelector('input').value = 'b';
  }

  const originalShowModal = HTMLDialogElement.prototype.showModal;
  const originalClose = HTMLDialogElement.prototype.close;
  afterEach(() => {
    for (const controls of live.splice(0)) controls.dispose();
    HTMLDialogElement.prototype.showModal = originalShowModal;
    HTMLDialogElement.prototype.close = originalClose;
  });

  beforeEach(async () => {
    // jsdom has no showModal/close; the 處理中 blocker is a real dialog.
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')); };
    localStorage.clear();
    sessionStorage.clear();
    setActiveDbName(CENTER.dbName);
    for (const { name } of await indexedDB.databases()) await deleteDatabase(name);
    container = document.createElement('div');
    syncSlot = document.createElement('div');
    document.body.append(container, syncSlot);
  });

  // What mountApp's onDone does: draw the home screen.
  const enterHome = () => { container.innerHTML = '<div data-screen="home"></div>'; };

  it('第一次進來時顯示登入選擇畫面，選訪客後才繼續', async () => {
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: fakeAuthFactory(),
      createDrive: () => ({}),
      createEngine: () => fakeEngine(),
    });

    const onDone = vi.fn();
    await controls.gate(container, { onDone });

    expect(container.querySelector('[data-action="continue-guest"]')).toBeTruthy();
    container.querySelector('[data-action="continue-guest"]').click();
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(syncSlot.querySelector('[data-action="sync-sign-in"]')).toBeTruthy();
  });

  it('之前選過訪客就直接繼續，不再問', async () => {
    writeSyncMode('guest');
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: fakeAuthFactory(), createDrive: () => ({}), createEngine: () => fakeEngine(),
    });

    const onDone = vi.fn();
    await controls.gate(container, { onDone });
    expect(onDone).toHaveBeenCalled();
    expect(container.querySelector('[data-action="continue-guest"]')).toBe(null);
  });

  it('之前登入過的裝置重整後，顯示跟第一次一樣的登入選擇畫面，而不是自動彈出 Google 視窗', async () => {
    // 自動彈視窗曾經造成兩個問題：被瀏覽器擋掉（沒有使用者手勢），或是真的跳出來卻讓人措手不及、
    // 來不及在逾時內完成。改成等一個明確的點擊，任何跳出來的視窗都不會被擋，使用者也能自己抓時間。
    writeSyncMode('google');
    localStorage.setItem('c-form-sync-name', '小美');
    const resume = vi.fn();
    const runSync = vi.fn().mockResolvedValue(idleStatus);
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: fakeAuthFactory({ resume }), createDrive: () => ({}),
      createEngine: () => fakeEngine({ runSync }),
    });

    await controls.gate(container, { onDone: () => {} });
    expect(resume).not.toHaveBeenCalled();
    expect(container.querySelector('[data-action="sign-in-google"]')).toBeTruthy();
    expect(container.querySelector('[data-action="continue-guest"]')).toBeTruthy();
    expect(syncSlot.querySelector('[data-sync-greeting]')).toBe(null);
    expect(runSync).not.toHaveBeenCalled();

    await clickSignIn(container, syncSlot);
    expect(syncSlot.querySelector('[data-sync-greeting]').textContent).toContain('小美');
    await vi.waitFor(() => expect(runSync).toHaveBeenCalled());
  });

  it('登出：確認後登出並重新整理成訪客那份，IndexedDB 裡的資料還在', async () => {
    writeSyncMode('google');
    localStorage.setItem('c-form-sync-name', '小美');
    await addChild({ name: '測試童', birthDate: '2024-01-01' });
    const signOut = vi.fn();
    const reload = vi.fn();
    const ask = fakeAsk(['decline']);
    const controls = wire({
      clientId: 'test', syncSlot, reload, ask,
      createAuth: fakeAuthFactory({ signOut }),
      createDrive: () => ({}), createEngine: () => fakeEngine(),
    });

    await controls.gate(container, { onDone: enterHome });
    await clickSignIn(container, syncSlot);
    syncSlot.querySelector('[data-action="sync-sign-out"]').click();

    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(signOut).toHaveBeenCalled();
    expect(ask.messages()).toContain('要登出嗎？');
    expect(await withDatabase(CENTER.dbName, async () => (await listChildren()).map(c => c.name))).toEqual(['測試童']);
  });

  it('點「立即同步」會直接觸發一次同步，不用等 debounce', async () => {
    writeSyncMode('google');
    localStorage.setItem('c-form-sync-name', '小美');
    const runSync = vi.fn().mockResolvedValue(idleStatus);
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: fakeAuthFactory(), createDrive: () => ({}),
      createEngine: () => fakeEngine({ runSync }),
    });

    await controls.gate(container, { onDone: () => {} });
    await clickSignIn(container, syncSlot);
    await vi.waitFor(() => expect(runSync).toHaveBeenCalledTimes(1)); // 登入後自動同步的那一次

    syncSlot.querySelector('[data-action="sync-now"]').click();
    expect(runSync).toHaveBeenCalledTimes(2);
  });

  // Signed in, with the engine's callbacks at hand.
  async function connected(ask) {
    let config;
    const runSync = vi.fn(async () => idleStatus);
    await wire({
      clientId: 'test', syncSlot, ask,
      createAuth: fakeAuthFactory(), createDrive: () => ({}),
      createEngine: c => { config = c; return fakeEngine({ runSync }); },
    }).gate(container, { onDone: enterHome });
    await clickSignIn(container, syncSlot);
    return config;
  }

  it('有打到一半還沒存的內容時，衝突這輪先不問，不把編輯畫面換掉', async () => {
    const { resolveConflicts } = await connected(fakeAsk());
    typedButUnsaved();
    expect(await resolveConflicts([{ uid: 'u1', store: 'children', fields: [], localPayload: {}, cloudPayload: {} }])).toEqual([]);
    expect(container.querySelector('input').value).toBe('b');
  });

  it('有彈出視窗開著時，衝突也先不問', async () => {
    const { resolveConflicts } = await connected(fakeAsk());
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    dialog.showModal();
    dialog.matches = selector => selector === ':modal'; // jsdom doesn't know :modal
    expect(await resolveConflicts([{ uid: 'u1', store: 'children', fields: [], localPayload: {}, cloudPayload: {} }])).toEqual([]);
    dialog.remove();
  });

  it('雲端少了很多筆時問老師；選稍後就不再自動跳，按「立即同步」才再問', async () => {
    const ask = fakeAsk(['later', 'keep']);
    const { confirmMassDelete } = await connected(ask);
    const missing = { count: 120, childNames: ['小美', '小安'] };
    expect(await confirmMassDelete(missing)).toBe('later');
    expect(ask.messages()[0]).toContain('120 筆');
    expect(ask.messages()[0]).toContain('小美、小安');
    expect(await confirmMassDelete(missing)).toBe('later');
    expect(ask).toHaveBeenCalledTimes(1);
    syncSlot.querySelector('[data-action="sync-now"]').click();
    expect(await confirmMassDelete(missing)).toBe('keep');
  });

  it('登入逾時（登入已失效）時，「立即同步」按鈕變成「重新登入」，點了會重新登入再同步', async () => {
    // Google 的存取權杖大約一小時就過期，背景自動續用沒有使用者點擊、常被瀏覽器擋掉，於是標題列顯示
    // 「登入已失效，請重新登入」——但 google 模式的標題列原本只有「立即同步」跟「登出」，沒有地方可以
    // 重新登入，只能先登出再登入。
    writeSyncMode('google');
    const signIn = vi.fn(async () => ({ name: '小美', sub: 's1' }));
    const runSync = vi.fn().mockResolvedValue(idleStatus);
    let status = idleStatus;
    let fakeEngineRef;
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: fakeAuthFactory({ signIn }), createDrive: () => ({}),
      createEngine: ({ onStatus }) => {
        const engine = fakeEngine({ runSync, getStatus: () => status });
        engine.expire = () => { status = { ...idleStatus, phase: 'auth', error: 'AUTH_EXPIRED' }; onStatus(status); };
        fakeEngineRef = engine;
        return engine;
      },
    });

    await controls.gate(container, { onDone: enterHome });
    await clickSignIn(container, syncSlot);
    await vi.waitFor(() => expect(runSync).toHaveBeenCalledTimes(1));
    expect(signIn).toHaveBeenCalledTimes(1);

    fakeEngineRef.expire();
    const button = syncSlot.querySelector('[data-action="sync-now"]');
    expect(button.textContent).toBe('重新登入');

    button.click();
    await vi.waitFor(() => expect(runSync).toHaveBeenCalledTimes(2));
    expect(signIn).toHaveBeenCalledTimes(2);
  });

  it('分頁一直開著、沒有切換或重整時，過一段時間仍會自動再檢查一次', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] }); // IndexedDB (sign-in reads it) needs the real timers
    try {
      writeSyncMode('google');
      localStorage.setItem('c-form-sync-name', '小美');
      const scheduleSync = vi.fn();
      const controls = wire({
        clientId: 'test', syncSlot,
        createAuth: fakeAuthFactory(), createDrive: () => ({}),
        createEngine: () => fakeEngine({ scheduleSync }),
      });

      await controls.gate(container, { onDone: () => {} });
      await clickSignIn(container, syncSlot);
      await vi.advanceTimersByTimeAsync(120000);

      expect(scheduleSync).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('訪客模式會用剛畫出來的匯出/匯入備份按鈕呼叫 wireBackup', async () => {
    const wireBackup = vi.fn();
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: fakeAuthFactory(), createDrive: () => ({}), createEngine: () => fakeEngine(),
      wireBackup,
    });

    await controls.gate(container, { onDone: () => {} });
    container.querySelector('[data-action="continue-guest"]').click();
    await vi.waitFor(() => expect(wireBackup).toHaveBeenCalled());

    const [exportButton, importInput] = wireBackup.mock.calls[0];
    expect(exportButton).toBe(syncSlot.querySelector('#export-backup'));
    expect(importInput).toBe(syncSlot.querySelector('#import-backup'));
  });

  it('每次畫頂端列都用新的「加入主畫面」按鈕和目前模式呼叫 wireInstall', async () => {
    const wireInstall = vi.fn();
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: fakeAuthFactory(), createDrive: () => ({}), createEngine: () => fakeEngine(),
      wireInstall,
    });

    await controls.gate(container, { onDone: () => {} });
    container.querySelector('[data-action="continue-guest"]').click();
    await vi.waitFor(() => expect(wireInstall).toHaveBeenCalled());
    expect(wireInstall).toHaveBeenCalledWith(syncSlot.querySelector('[data-action="install"]'), 'guest');
  });

  it('登出後 visibilitychange／online 事件不會再觸發同步', async () => {
    writeSyncMode('google');
    localStorage.setItem('c-form-sync-name', '小美');
    const scheduleSync = vi.fn();
    const signOut = vi.fn();
    const controls = wire({
      clientId: 'test', syncSlot, reload: () => {}, ask: fakeAsk(),
      createAuth: fakeAuthFactory({ signOut }),
      createDrive: () => ({}), createEngine: () => fakeEngine({ scheduleSync }),
    });

    await controls.gate(container, { onDone: enterHome });
    await clickSignIn(container, syncSlot);
    syncSlot.querySelector('[data-action="sync-sign-out"]').click();
    await vi.waitFor(() => expect(signOut).toHaveBeenCalled());
    scheduleSync.mockClear();

    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));

    expect(scheduleSync).not.toHaveBeenCalled();
  });

  it('自動更新接續了登入：直接進 App 並開始同步，不顯示選擇畫面', async () => {
    // This tab was s1 before the reload.
    initAccounts();
    await claimAccount({ sub: 's1', name: '小美', ownsFolder: async () => false });
    sessionStorage.setItem(`${CENTER.storagePrefix}-tab-identity`, 's1'); // as sign-in records it
    writeSyncMode('google');
    const runSync = vi.fn(async () => idleStatus);
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: () => ({ ...fakeAuthFactory()(), carriedOverReload: () => true, signedInSub: () => 's1' }),
      createDrive: () => ({}),
      createEngine: () => fakeEngine({ runSync }),
    });
    const onDone = vi.fn();
    await controls.gate(container, { onDone });
    expect(onDone).toHaveBeenCalled();
    expect(container.querySelector('[data-action="sign-in-google"]')).toBe(null);
    expect(runSync).toHaveBeenCalled();
    expect(syncSlot.querySelector('[data-action="sync-sign-out"]')).toBeTruthy();
  });

  it('離線時接續了登入：走離線分支（進 App、不同步、不顯示選擇畫面）', async () => {
    writeSyncMode('google');
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const runSync = vi.fn(async () => idleStatus);
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: () => ({ ...fakeAuthFactory()(), carriedOverReload: () => true, signedInSub: () => 's1' }),
      createDrive: () => ({}),
      createEngine: () => fakeEngine({ runSync }),
    });
    const onDone = vi.fn();
    await controls.gate(container, { onDone });
    onLine.mockRestore();
    expect(onDone).toHaveBeenCalled();
    expect(runSync).not.toHaveBeenCalled();
    expect(container.querySelector('[data-action="sign-in-google"]')).toBe(null);
  });

  it('Google 登入視窗開著時 isBusy 為真（即使同步引擎閒置）', () => {
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: () => ({ ...fakeAuthFactory()(), isSigningIn: () => true }),
      createDrive: () => ({}),
      createEngine: () => ({ ...fakeEngine(), isBusy: () => false }),
    });
    expect(controls.isBusy()).toBe(true);
  });

  it('isBusy／prepareReload 轉給同步引擎／登入', () => {
    const stashForReload = vi.fn();
    const controls = wire({
      clientId: 'test', syncSlot,
      createAuth: () => ({ ...fakeAuthFactory()(), stashForReload }),
      createDrive: () => ({}),
      createEngine: () => ({ ...fakeEngine(), isBusy: () => true }),
    });
    expect(controls.isBusy()).toBe(true);
    controls.prepareReload();
    expect(stashForReload).toHaveBeenCalled();
  });

  describe('每個帳號各用自己的資料', () => {
    const namesIn = dbName => withDatabase(dbName, async () => (await listChildren()).map(c => c.name));
    const accounts = { s1: '小美', s2: '阿明' };

    // One page load: a fresh wireSyncControls + gate, as after a real reload.
    async function boot({ ask = fakeAsk(), onDone = enterHome, auth = {}, authExtra = {}, engine = {}, drive = {}, wireBackup } = {}) {
      syncSlot.innerHTML = '';
      container.innerHTML = '';
      const reload = vi.fn();
      const page = { reload, ask };
      const controls = wire({
        clientId: 'test', syncSlot, reload, ask, wireBackup,
        createAuth: () => ({ ...fakeAuthFactory(auth)(), ...authExtra }),
        // The first client made is sync's; ownsFolder fakes get their token through config like the real one.
        createDrive: config => {
          page.driveAuth ??= config.auth;
          return typeof drive === 'function' ? drive(config) : drive;
        },
        createEngine: config => (typeof engine === 'function' ? engine(config) : fakeEngine(engine)),
      });
      page.controls = controls;
      await controls.gate(container, { onDone });
      return page;
    }
    // Like the real signIn, which also keeps the name for the greeting.
    const signInAs = sub => async () => {
      localStorage.setItem('c-form-sync-name', accounts[sub]);
      return { name: accounts[sub], sub };
    };

    async function signInFromChoice(sub, options = {}) {
      const page = await boot({ ...options, auth: { signIn: signInAs(sub), ...options.auth } });
      // After a sign-out the page opens as guest: sign in from the guest header instead.
      const headerSignIn = syncSlot.querySelector('[data-action="sync-sign-in"]');
      if (headerSignIn) {
        headerSignIn.click();
        await vi.waitFor(() => expect(syncSlot.querySelector('[data-action="sync-sign-out"]') || page.reload.mock.calls.length).toBeTruthy());
      } else {
        await clickSignIn(container, syncSlot);
      }
      return page;
    }

    async function signOutAndReload(page) {
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
    }

    it('A 登入登出後 B 登入，B 看不到 A 的幼兒', async () => {
      const a = await signInFromChoice('s1', { ask: fakeAsk(['signOut']) });
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      await signOutAndReload(a);

      const b = await signInFromChoice('s2');
      // Signed in from the guest header of an open page: reloads into B's data.
      expect(b.reload).toHaveBeenCalled();
      expect(dbForIdentity()).toBe(`${CENTER.dbName}-u-s2`);
      expect(await namesIn(`${CENTER.dbName}-u-s2`)).toEqual([]);
    });

    it('登出後下次打開直接是訪客，不再出現選擇畫面', async () => {
      const a = await signInFromChoice('s1', { ask: fakeAsk(['signOut']) });
      await signOutAndReload(a);
      expect(localStorage.getItem('c-form-sync-mode')).toBe('guest');

      const onDone = vi.fn();
      await boot({ onDone });
      expect(onDone).toHaveBeenCalled();
      expect(container.querySelector('[data-action="continue-guest"]')).toBe(null);
      expect(syncSlot.querySelector('[data-action="sync-sign-in"]')).toBeTruthy();
      expect(activeDbName()).toBe(dbForIdentity('guest'));
    });

    it('登出回到訪客資料庫，A 的資料還在 A 那份', async () => {
      const a = await signInFromChoice('s1', { ask: fakeAsk(['signOut']) });
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      await signOutAndReload(a);

      await boot();
      expect(syncSlot.querySelector('[data-action="sync-sign-in"]')).toBeTruthy();
      expect(activeDbName()).toBe(dbForIdentity('guest'));
      expect(await listChildren()).toEqual([]);
      expect(await namesIn(`${CENTER.dbName}-u-s1`)).toEqual(['A的幼兒']);
    });

    it('選擇畫面按訪客改用訪客資料庫', async () => {
      // Synced in Google mode before the update: old data waits for its owner, not for the guest.
      writeSyncMode('google');
      localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-1');
      await addChild({ name: '舊資料', birthDate: '2024-01-01' });

      await boot();
      expect(activeDbName()).toBe(CENTER.dbName);
      container.querySelector('[data-action="continue-guest"]').click();
      await vi.waitFor(() => expect(activeDbName()).not.toBe(CENTER.dbName));
      expect(await listChildren()).toEqual([]);
    });

    it('訪客有資料時登入會問，加入後帳號看得到訪客的幼兒', async () => {
      await addChild({ name: '訪客童', birthDate: '2024-01-01' });
      const ask = fakeAsk(['adopt']);
      await signInFromChoice('s1', { ask });

      expect(ask.messages()[0]).toBe('這台裝置上有未登入時建立的資料（1 位幼兒），要加入你的帳號嗎？');
      expect((await listChildren()).map(c => c.name)).toEqual(['訪客童']);
      expect(dbForIdentity('s1')).toBe(activeDbName());
      expect(dbForIdentity('guest')).not.toBe(activeDbName());
    });

    it('選不加入後再登入不再問', async () => {
      await addChild({ name: '訪客童', birthDate: '2024-01-01' });
      const first = await signInFromChoice('s1', { ask: fakeAsk(['decline']) });
      expect(await listChildren()).toEqual([]);
      await signOutAndReload(first);

      const ask = fakeAsk();
      await signInFromChoice('s1', { ask });
      expect(ask.messages().some(m => m.includes('未登入時建立的資料'))).toBe(false);
    });

    it('B 登入時 A 有沒同步的資料會提醒，B 照常進入', async () => {
      const a = await signInFromChoice('s1', { ask: fakeAsk(['signOut']) });
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      await signOutAndReload(a);

      const ask = fakeAsk();
      await signInFromChoice('s2', { ask });
      expect(ask.messages()).toEqual([
        '小美有 1 筆資料還沒同步，存在這台電腦上，請轉告小美回這台電腦登入一次。',
      ]);
      expect(dbForIdentity()).toBe(`${CENTER.dbName}-u-s2`);
      expect(await namesIn(`${CENTER.dbName}-u-s1`)).toEqual(['A的幼兒']);
    });

    it('重新登入選到別的帳號 = 換人', async () => {
      const subs = ['s1', 's2'];
      const runSync = vi.fn(async () => idleStatus);
      const stashForReload = vi.fn();
      let status = idleStatus;
      let expire;
      const page = await boot({
        auth: { signIn: async () => signInAs(subs.shift())(), stashForReload },
        engine: ({ onStatus }) => {
          expire = () => { status = { ...idleStatus, phase: 'auth', error: 'AUTH_EXPIRED' }; onStatus(status); };
          return fakeEngine({ runSync, getStatus: () => status });
        },
      });
      await clickSignIn(container, syncSlot);
      await vi.waitFor(() => expect(runSync).toHaveBeenCalledTimes(1));

      expire();
      syncSlot.querySelector('[data-action="sync-now"]').click();
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
      expect(stashForReload).toHaveBeenCalled();
      expect(runSync).toHaveBeenCalledTimes(1); // the next page load syncs, in s2's data
      expect(activeDbName()).toBe(`${CENTER.dbName}-u-s1`);
      expect(dbForIdentity()).toBe(`${CENTER.dbName}-u-s2`);
    });

    it('不在首頁時按登出只提醒、不登出', async () => {
      const signOut = vi.fn();
      const ask = fakeAsk();
      await signInFromChoice('s1', {
        ask, auth: { signOut },
        onDone: () => { typedButUnsaved(); },
      });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());
      expect(ask.messages()).toEqual(['這個畫面有還沒儲存的內容，請先儲存或取消，再登出。']);
      expect(signOut).not.toHaveBeenCalled();
    });

    it('在其他畫面但沒有打到一半的字：直接可以登出', async () => {
      const signOut = vi.fn();
      const ask = fakeAsk(['signOut']);
      const page = await signInFromChoice('s1', {
        ask, auth: { signOut },
        onDone: () => { container.innerHTML = '<div data-screen="editor"><input value="a"></div>'; },
      });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
      expect(signOut).toHaveBeenCalled();
    });

    it('有沒同步的資料時登出提示不提供清除', async () => {
      const signOut = vi.fn();
      const ask = fakeAsk(['cancel']);
      const page = await signInFromChoice('s1', { ask, auth: { signOut } });
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());

      const [{ message, buttons }] = ask.mock.calls[0];
      expect(message).toBe('還有 1 筆資料沒同步，要先同步嗎？');
      expect(buttons.map(b => b.label)).toEqual(['立即同步', '仍要登出', '取消']);
      await ask.mock.results[0].value;
      await vi.waitFor(() => expect(page.controls.isBusy()).toBe(false));
      expect(signOut).not.toHaveBeenCalled();
    });

    it('登入已失效時，登出提示才說要重新登入', async () => {
      const ask = fakeAsk(['cancel']);
      let valid = true;
      await signInFromChoice('s1', { ask, auth: { isTokenValid: () => valid } });
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      valid = false;
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());
      const [{ message, buttons }] = ask.mock.calls[0];
      expect(message).toBe('還有 1 筆資料沒同步，要先重新登入同步嗎？');
      expect(buttons[0].label).toBe('重新登入並同步');
    });

    it('登出並清除要二次確認，取消就什麼都不刪', async () => {
      const signOut = vi.fn();
      const ask = fakeAsk(['clear', 'cancel']);
      await signInFromChoice('s1', { ask, auth: { signOut } });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));

      expect(ask.mock.calls[0][0].buttons.map(b => b.label)).toEqual(['登出', '登出並清除這台裝置上我的資料', '取消']);
      expect(ask.messages()[1]).toBe('確定要清除小美在這台裝置上的資料嗎？雲端上的資料不受影響，下次在這台裝置登入會重新下載。');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(signOut).not.toHaveBeenCalled();
      expect(otherAccounts('nobody').map(a => a.sub)).toEqual(['s1']);
    });

    it('確認清除後資料庫被刪並告知', async () => {
      const signOut = vi.fn();
      const ask = fakeAsk(['clear', 'clear']);
      const page = await signInFromChoice('s1', { ask, auth: { signOut } });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());

      expect(ask.messages()[2]).toBe('已清除這台裝置上小美的資料。雲端上的資料都還在，下次在這台裝置登入會重新下載。');
      expect(signOut).toHaveBeenCalled();
      expect(otherAccounts('nobody')).toEqual([]);
      expect((await indexedDB.databases()).map(d => d.name)).not.toContain(`${CENTER.dbName}-u-s1`);
    });

    it('失效時連續寫入只跳一個提醒', async () => {
      let signedIn = true;
      const scheduleSync = vi.fn();
      const ask = vi.fn(() => new Promise(() => {})); // left open
      await signInFromChoice('s1', { ask, auth: { isSignedIn: () => signedIn }, engine: { scheduleSync } });

      signedIn = false;
      await addChild({ name: '一', birthDate: '2024-01-01' });
      await addChild({ name: '二', birthDate: '2024-01-01' });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask.mock.calls[0][0].message).toBe('登入已失效，這筆資料已存在這台裝置上，但還沒同步到雲端。');
      expect(ask.mock.calls[0][0].buttons.map(b => b.label)).toEqual(['重新登入並同步', '稍後再說']);
      expect(scheduleSync).toHaveBeenCalled();
    });

    it('已同步的帳號 click 時會呼叫 renewIfExpiringSoon', async () => {
      const renewIfExpiringSoon = vi.fn(() => false);
      await signInFromChoice('s1', { auth: { renewIfExpiringSoon } });
      renewIfExpiringSoon.mockClear();
      document.body.click();
      expect(renewIfExpiringSoon).toHaveBeenCalledWith('s1');
    });
    it('排著要同步時換成別的帳號登入：取消排隊，A 的資料拿不到 B 的 token', async () => {
      let signedIn = true;
      const order = [];
      const subs = ['s1', 's2'];
      const ask = fakeAsk(['resync']);
      const page = await boot({
        ask,
        auth: {
          isSignedIn: () => signedIn,
          signIn: async () => { order.push('signIn'); return signInAs(subs.shift())(); },
        },
        engine: { cancelScheduled: () => order.push('cancel'), scheduleSync: () => order.push('schedule') },
      });
      await clickSignIn(container, syncSlot);
      await expect(page.driveAuth.getAccessToken()).resolves.toBe('tok-s1');

      order.length = 0;
      signedIn = false; // expired: the save below queues a sync and asks to sign in again
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
      expect(order.slice(0, 3)).toEqual(['schedule', 'cancel', 'signIn']);
      // B's token is held now, but this tab still has A's data open.
      await expect(page.driveAuth.getAccessToken()).rejects.toThrow('AUTH_REQUIRED');
    });

    it('在編輯畫面重新登入同一個帳號：照常登入並同步', async () => {
      const runSync = vi.fn(async () => idleStatus);
      let status = idleStatus;
      let expire;
      const ask = fakeAsk();
      const page = await boot({
        ask,
        auth: { signIn: signInAs('s1') },
        onDone: () => { container.innerHTML = '<div data-screen="editor"></div>'; },
        engine: ({ onStatus }) => {
          expire = () => { status = { ...idleStatus, phase: 'auth', error: 'AUTH_EXPIRED' }; onStatus(status); };
          return fakeEngine({ runSync, getStatus: () => status });
        },
      });
      await clickSignIn(container, syncSlot);
      expire();
      syncSlot.querySelector('[data-action="sync-now"]').click();
      await vi.waitFor(() => expect(runSync).toHaveBeenCalledTimes(2));
      expect(ask).not.toHaveBeenCalled();
      expect(page.reload).not.toHaveBeenCalled();
    });

    it('在編輯畫面重新登入選到別的帳號：不換人，也不用那個 token', async () => {
      const runSync = vi.fn(async () => idleStatus);
      const discardToken = vi.fn();
      const subs = ['s1', 's2'];
      let status = idleStatus;
      let expire;
      const ask = fakeAsk();
      const page = await boot({
        ask,
        auth: { signIn: async () => signInAs(subs.shift())(), discardToken },
        onDone: () => { typedButUnsaved(); },
        engine: ({ onStatus }) => {
          expire = () => { status = { ...idleStatus, phase: 'auth', error: 'AUTH_EXPIRED' }; onStatus(status); };
          return fakeEngine({ runSync, getStatus: () => status });
        },
      });
      await clickSignIn(container, syncSlot);
      expire();
      syncSlot.querySelector('[data-action="sync-now"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());

      expect(ask.messages()).toEqual(['這個畫面有還沒儲存的內容，請先儲存或取消，再換帳號。']);
      expect(discardToken).toHaveBeenCalled();
      expect(page.reload).not.toHaveBeenCalled();
      expect(runSync).toHaveBeenCalledTimes(1);
      expect(dbForIdentity()).toBe(`${CENTER.dbName}-u-s1`);
      expect(activeDbName()).toBe(`${CENTER.dbName}-u-s1`);
      expect(localStorage.getItem('c-form-sync-name')).toBe('小美');
      expect(syncSlot.querySelector('[data-sync-greeting]').textContent).toContain('小美');
      await expect(page.driveAuth.getAccessToken()).rejects.toThrow('AUTH_REQUIRED');
    });

    // Like driveClient: asking Drive needs a token, which the getter only gives for the right account.
    const ownsFolder1 = config => ({
      ownsFolder: async id => { await config.auth.getAccessToken(); return id === 'folder-1'; },
    });

    it('舊資料等待主人時登入：用登入帳號的 token 確認資料夾，認領舊資料', async () => {
      writeSyncMode('google');
      localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-1');
      await addChild({ name: '舊資料', birthDate: '2024-01-01' });
      await signInFromChoice('s1', { drive: ownsFolder1 });
      expect(dbForIdentity('s1')).toBe(CENTER.dbName);
      expect(activeDbName()).toBe(CENTER.dbName);
      expect((await listChildren()).map(c => c.name)).toEqual(['舊資料']);
    });

    it('訪客在編輯畫面登入：被擋時說「再登入」', async () => {
      const ask = fakeAsk();
      const page = await boot({
        ask, auth: { signIn: signInAs('s1') },
        onDone: () => { typedButUnsaved(); },
      });
      container.querySelector('[data-action="continue-guest"]').click();
      syncSlot.querySelector('[data-action="sync-sign-in"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());
      expect(ask.messages()).toEqual(['這個畫面有還沒儲存的內容，請先儲存或取消，再登入。']);
      expect(page.reload).not.toHaveBeenCalled();
    });

    it('自動更新接續登入時，舊資料等待主人：用帶過來的帳號認領後才同步', async () => {
      writeSyncMode('google');
      localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-1');
      localStorage.setItem('c-form-sync-name', '小美');
      await addChild({ name: '舊資料', birthDate: '2024-01-01' });
      const renewIfExpiringSoon = vi.fn(() => false);
      const runSync = vi.fn(async () => idleStatus);
      await boot({
        auth: { renewIfExpiringSoon, tokenSub: 's1' },
        authExtra: { carriedOverReload: () => true },
        drive: ownsFolder1,
        engine: { runSync },
      });
      expect(dbForIdentity('s1')).toBe(CENTER.dbName);
      expect(activeDbName()).toBe(CENTER.dbName);
      expect(runSync).toHaveBeenCalled();
      document.body.click();
      expect(renewIfExpiringSoon).toHaveBeenCalledWith('s1');
    });

    it('自動更新接續登入時，查舊資料夾失敗（非 404）：回到選擇畫面，身分不變', async () => {
      writeSyncMode('google');
      localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-1');
      const discardToken = vi.fn();
      const runSync = vi.fn(async () => idleStatus);
      const onDone = vi.fn();
      await boot({
        onDone,
        auth: { tokenSub: 's1', discardToken },
        authExtra: { carriedOverReload: () => true },
        drive: () => ({ ownsFolder: async () => { throw new Error('DRIVE_500'); } }),
        engine: { runSync },
      });
      expect(container.querySelector('[data-action="sign-in-google"]')).toBeTruthy();
      expect(onDone).not.toHaveBeenCalled();
      expect(discardToken).toHaveBeenCalled();
      expect(runSync).not.toHaveBeenCalled();
      expect(currentIdentity()).toBe('pending');
      expect(activeDbName()).toBe(CENTER.dbName);
    });

    it('自動更新帶過來的登入沒有帳號編號：顯示選擇畫面，不同步', async () => {
      writeSyncMode('google');
      const runSync = vi.fn(async () => idleStatus);
      await boot({ authExtra: { carriedOverReload: () => true, signedInSub: () => null }, engine: { runSync } });
      expect(container.querySelector('[data-action="sign-in-google"]')).toBeTruthy();
      expect(runSync).not.toHaveBeenCalled();
    });

    it('兩個分頁：另一頁登入了 B，這頁（A）按登出並清除只清 A 的資料', async () => {
      const ask = fakeAsk(['clear', 'clear']);
      const page = await signInFromChoice('s1', { ask });
      // The other tab: B signs in there, which rewrites the device-wide identity and name.
      await withDatabase(`${CENTER.dbName}-u-s2`, () => addChild({ name: 'B的幼兒', birthDate: '2024-01-01' }));
      await claimAccount({ sub: 's2', name: '阿明', ownsFolder: async () => false });
      localStorage.setItem('c-form-sync-name', '阿明');

      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
      expect(ask.messages()[1]).toBe('確定要清除小美在這台裝置上的資料嗎？雲端上的資料不受影響，下次在這台裝置登入會重新下載。');
      expect(otherAccounts('nobody').map(a => a.sub)).toEqual(['s2']);
      expect(await namesIn(`${CENTER.dbName}-u-s2`)).toEqual(['B的幼兒']);
      expect((await indexedDB.databases()).map(d => d.name)).not.toContain(`${CENTER.dbName}-u-s1`);
    });

    it('確認清除的提示開著時另一頁改了這個帳號的資料庫：不刪', async () => {
      const key = `${CENTER.storagePrefix}-accounts`;
      const ask = vi.fn(async ({ message }) => {
        if (message.startsWith('確定要清除')) {
          const table = JSON.parse(localStorage.getItem(key));
          table.users.s1.dbName = 'somewhere-else';
          localStorage.setItem(key, JSON.stringify(table));
          return 'clear';
        }
        return message === '要登出嗎？' ? 'clear' : 'ok';
      });
      const signOut = vi.fn();
      await signInFromChoice('s1', { ask, auth: { signOut } });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
      expect(ask.mock.calls[2][0].message).toBe('這台裝置上的帳號資料剛被其他分頁改過，沒有清除。請重新整理後再試。');
      expect(signOut).not.toHaveBeenCalled();
      expect((await indexedDB.databases()).map(d => d.name)).toContain(`${CENTER.dbName}-u-s1`);
    });

    it('登入過期後按「重新登入」選別的帳號：真的換人，不被續期吃掉', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const calls = [];
        let respond;
        const loadGis = async () => ({ accounts: { oauth2: { initTokenClient: config => {
          respond = config.callback;
          return { requestAccessToken: options => calls.push(options || {}) };
        } } } });
        const users = { 'tok-1': { given_name: '小美', sub: 's1' }, 'tok-2': { given_name: '阿明', sub: 's2' } };
        let status = idleStatus;
        let expire;
        const page = await boot({
          authExtra: createGoogleAuth({ clientId: 'c', loadGis, fetchUserInfo: async tok => users[tok] }),
          engine: ({ onStatus }) => {
            expire = () => { status = { ...idleStatus, phase: 'auth', error: 'AUTH_EXPIRED' }; onStatus(status); };
            return fakeEngine({ getStatus: () => status });
          },
        });
        container.querySelector('[data-action="sign-in-google"]').click();
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        respond({ access_token: 'tok-1', expires_in: 3600 });
        await vi.waitFor(() => expect(syncSlot.querySelector('[data-action="sync-sign-out"]')).toBeTruthy());

        vi.setSystemTime(Date.now() + 2 * 3600000);
        expire();
        syncSlot.querySelector('[data-action="sync-now"]').click();
        await vi.waitFor(() => expect(calls).toHaveLength(2));
        expect(calls[1]).toEqual({});
        respond({ access_token: 'tok-2', expires_in: 3600 });
        await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
        expect(dbForIdentity()).toBe(`${CENTER.dbName}-u-s2`);
      } finally { vi.useRealTimers(); }
    });

    it('訪客或等待主人的身分登出時沒有「清除」選項', async () => {
      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        for (const folder of [null, 'folder-1']) {
          localStorage.clear();
          sessionStorage.clear();
          writeSyncMode('google');
          if (folder) localStorage.setItem(syncFolderKey(CENTER.dbName), folder);
          const ask = fakeAsk(['cancel']);
          await boot({ ask }); // offline google mode: straight into the app
          if (!folder) {
            // Opening as guest: the guest header (no sign-out at all), not a Google header on guest data.
            expect(syncSlot.querySelector('[data-action="sync-sign-out"]')).toBe(null);
            expect(syncSlot.querySelector('[data-action="sync-sign-in"]')).toBeTruthy();
            continue;
          }
          syncSlot.querySelector('[data-action="sync-sign-out"]').click();
          await vi.waitFor(() => expect(ask).toHaveBeenCalled());
          expect(ask.mock.calls[0][0].message).toBe('要登出嗎？');
          expect(ask.mock.calls[0][0].buttons.map(b => b.value)).toEqual(['signOut', 'cancel']);
        }
      } finally {
        onLine.mockRestore();
      }
    });

    // ── 找漏洞後的修正 ──
    const ACCOUNTS = `${CENTER.storagePrefix}-accounts`;
    const table = () => JSON.parse(localStorage.getItem(ACCOUNTS));
    const otherTabWrites = next => {
      localStorage.setItem(ACCOUNTS, JSON.stringify(next));
      window.dispatchEvent(new StorageEvent('storage', { key: ACCOUNTS }));
    };
    // Only s1 owns folder-1; asking Drive needs the asking account's own token.
    const s1OwnsFolder1 = config => ({
      ownsFolder: async id => (await config.auth.getAccessToken()) === 'tok-s1' && id === 'folder-1',
    });
    // Before the update: synced to folder-1, then signed out, so the old data became the guest's.
    async function syncedThenSignedOutBeforeUpdate() {
      writeSyncMode('guest');
      localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-1');
      await addChild({ name: '舊資料', birthDate: '2024-01-01' });
    }

    it('訪客那份帶著別人的同步資料夾：非主人 B 登入不問、不能加入，訪客那份不動', async () => {
      await syncedThenSignedOutBeforeUpdate();
      const ask = fakeAsk(['adopt']);
      await signInFromChoice('s2', { ask, drive: s1OwnsFolder1 });
      expect(ask.messages().some(m => m.includes('要加入你的帳號'))).toBe(false);
      expect(dbForIdentity('guest')).toBe(CENTER.dbName);
      expect(dbForIdentity('s2')).toBe(`${CENTER.dbName}-u-s2`);
      expect(await namesIn(CENTER.dbName)).toEqual(['舊資料']);
      expect(localStorage.getItem(syncFolderKey(CENTER.dbName))).toBe('folder-1');
    });

    it('訪客那份帶著同步資料夾：主人 A 登入會問，加入後拿到這份', async () => {
      await syncedThenSignedOutBeforeUpdate();
      const ask = fakeAsk(['adopt']);
      await signInFromChoice('s1', { ask, drive: s1OwnsFolder1 });
      expect(ask.messages()[0]).toBe('這台裝置上有你之前同步過的資料（1 位幼兒），要加入你的帳號嗎？');
      expect(dbForIdentity('s1')).toBe(CENTER.dbName);
      expect(dbForIdentity('guest')).not.toBe(CENTER.dbName);
    });

    it('查訪客那份的資料夾主人失敗（網路）：這次不問，也不記成不加入', async () => {
      await syncedThenSignedOutBeforeUpdate();
      const ask = fakeAsk(['adopt']);
      await signInFromChoice('s1', { ask, drive: () => ({ ownsFolder: async () => { throw new Error('OFFLINE'); } }) });
      expect(ask.messages().some(m => m.includes('要加入你的帳號'))).toBe(false);
      expect(dbForIdentity('guest')).toBe(CENTER.dbName);
      expect(table().users.s1.declinedGuest).toBe(null);
    });

    it('換帳號讀別的資料庫時，「處理中」視窗擋住畫面，結束後拿掉', async () => {
      await addChild({ name: '訪客童', birthDate: '2024-01-01' });
      let blockedDuringAsk = null;
      const ask = vi.fn(async ({ buttons }) => {
        blockedDuringAsk ??= document.querySelector('dialog[data-busy]')?.open ?? false;
        return buttons[0].value;
      });
      await signInFromChoice('s1', { ask });
      expect(blockedDuringAsk).toBe(true);
      expect(document.querySelector('dialog[data-busy]')).toBeNull();
    });

    it('換帳號途中出錯，「處理中」視窗一樣拿掉', async () => {
      writeSyncMode('google');
      localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-1');
      let blocked = false;
      await boot({
        auth: { signIn: signInAs('s1') },
        drive: () => ({ ownsFolder: async () => { blocked = Boolean(document.querySelector('dialog[data-busy]')); throw new Error('DRIVE_500'); } }),
      });
      container.querySelector('[data-action="sign-in-google"]').click();
      await vi.waitFor(() => expect(container.querySelector('[data-error]').textContent).toBe('登入失敗，請再試一次'));
      expect(blocked).toBe(true);
      expect(document.querySelector('dialog[data-busy]')).toBeNull();
    });

    it('另一頁把訪客那份加入帳號：在首頁的訪客分頁重新整理，匯入被拒絕', async () => {
      writeSyncMode('guest');
      const wireBackup = vi.fn();
      const page = await boot({ wireBackup });
      const { canImport } = wireBackup.mock.calls[0][2];
      expect(canImport()).toBe(true);

      const t = table();
      otherTabWrites({ ...t, identity: 's1', guestDb: 'next-guest', users: { s1: { dbName: t.guestDb, name: '小美', declinedGuest: null } } });
      expect(page.reload).toHaveBeenCalled();
      expect(canImport()).toBe(false);
    });

    it('另一頁把訪客那份加入帳號：不在首頁時先提醒，按重新整理才重整', async () => {
      writeSyncMode('guest');
      const ask = fakeAsk();
      const page = await boot({ ask, onDone: () => { container.innerHTML = '<div data-screen="editor"></div>'; } });
      const t = table();
      otherTabWrites({ ...t, identity: 's1', guestDb: 'next-guest', users: { s1: { dbName: t.guestDb, name: '小美', declinedGuest: null } } });
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
      expect(ask.mock.calls[0][0].message).toBe('這台裝置的資料剛在其他分頁變更，請重新整理頁面。');
      expect(ask.mock.calls[0][0].buttons.map(b => b.label)).toEqual(['重新整理']);
    });

    it('另一頁只是登入別的帳號：這頁照常，不重整', async () => {
      writeSyncMode('guest');
      const ask = fakeAsk();
      const page = await boot({ ask });
      await claimAccount({ sub: 's2', name: '阿明', ownsFolder: async () => false });
      window.dispatchEvent(new StorageEvent('storage', { key: ACCOUNTS }));
      expect(page.reload).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    });

    it('另一頁清除了這頁的帳號：這頁重新整理', async () => {
      const page = await signInFromChoice('s1');
      const t = table();
      delete t.users.s1;
      otherTabWrites({ ...t, identity: 'guest' });
      expect(page.reload).toHaveBeenCalled();
    });

    it('登出並清除：確認的時候又存了一筆沒同步的，就不清除、維持登入', async () => {
      const signOut = vi.fn();
      const ask = vi.fn(async ({ message }) => {
        if (message.startsWith('確定要清除')) {
          await addChild({ name: '剛存的', birthDate: '2024-01-01' });
          return 'clear';
        }
        return message === '要登出嗎？' ? 'clear' : 'ok';
      });
      const page = await signInFromChoice('s1', { ask, auth: { signOut } });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
      expect(ask.mock.calls[2][0].message).toBe('剛才又有資料還沒同步，這次沒有清除。請先同步後再試。');
      await vi.waitFor(() => expect(page.controls.isBusy()).toBe(false));
      expect(signOut).not.toHaveBeenCalled();
      expect(page.reload).not.toHaveBeenCalled();
      expect(await namesIn(`${CENTER.dbName}-u-s1`)).toEqual(['剛存的']);
      expect(syncSlot.querySelector('[data-action="sync-sign-out"]')).toBeTruthy();
    });

    it('token 過期但還沒同步失敗過：過期後第一次存檔就提醒', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        let respond;
        const loadGis = async () => ({ accounts: { oauth2: { initTokenClient: config => {
          respond = config.callback;
          return { requestAccessToken: () => {} };
        } } } });
        const ask = fakeAsk(['later']);
        await boot({
          ask,
          authExtra: createGoogleAuth({ clientId: 'c', loadGis, fetchUserInfo: async () => ({ given_name: '小美', sub: 's1' }) }),
        });
        container.querySelector('[data-action="sign-in-google"]').click();
        await vi.waitFor(() => expect(respond).toBeTruthy());
        respond({ access_token: 'tok-1', expires_in: 3600 });
        await vi.waitFor(() => expect(syncSlot.querySelector('[data-action="sync-sign-out"]')).toBeTruthy());

        vi.setSystemTime(Date.now() + 2 * 3600000);
        await addChild({ name: '過期後', birthDate: '2024-01-01' });
        expect(ask.messages()).toContain('登入已失效，這筆資料已存在這台裝置上，但還沒同步到雲端。');
      } finally { vi.useRealTimers(); }
    });

    it('自動更新接續登入：用對照表裡這個帳號的名字，不用整台裝置最後登入的名字', async () => {
      initAccounts();
      await claimAccount({ sub: 's1', name: '小美', ownsFolder: async () => false });
      sessionStorage.setItem(`${CENTER.storagePrefix}-tab-identity`, 's1'); // as sign-in records it
      writeSyncMode('google');
      localStorage.setItem('c-form-sync-name', '阿明'); // another tab signed in s2 meanwhile
      await boot({ auth: { tokenSub: 's1' }, authExtra: { carriedOverReload: () => true } });
      expect(table().users.s1.name).toBe('小美');
      expect(syncSlot.querySelector('[data-sync-greeting]').textContent).toContain('小美');
      expect(syncSlot.querySelector('[data-sync-greeting]').textContent).not.toContain('阿明');
    });

    it('自動更新接續登入認領舊資料：記的是帶過來的名字', async () => {
      writeSyncMode('google');
      localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-1');
      localStorage.setItem('c-form-sync-name', '阿明');
      await boot({ auth: { tokenSub: 's1', signedInName: '小美' }, authExtra: { carriedOverReload: () => true }, drive: ownsFolder1 });
      expect(table().users.s1).toMatchObject({ dbName: CENTER.dbName, name: '小美' });
    });

    // ── 第二輪修正 ──
    const adoptGuestInOtherTab = (sub, name) => {
      const t = table();
      return { ...t, identity: sub, guestDb: 'next-guest', users: { ...t.users, [sub]: { ...t.users[sub], dbName: t.guestDb, name, declinedGuest: null } } };
    };

    it('本分頁換帳號途中收到其他分頁的變更：先不理，流程結束後再檢查一次', async () => {
      writeSyncMode('guest');
      let cancel;
      const page = await boot({ auth: { signIn: () => new Promise((_, reject) => { cancel = reject; }) } });
      syncSlot.querySelector('[data-action="sync-sign-in"]').click();
      await vi.waitFor(() => expect(cancel).toBeTruthy());
      otherTabWrites(adoptGuestInOtherTab('s2', '阿明'));
      expect(page.reload).not.toHaveBeenCalled();
      cancel(new Error('SIGN_IN_CANCELLED'));
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
    });

    it('回到前景或從快取還原時也檢查（凍結的分頁收不到 storage 事件）', async () => {
      for (const wake of [
        () => document.dispatchEvent(new Event('visibilitychange')),
        () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })),
      ]) {
        localStorage.clear();
        sessionStorage.clear();
        writeSyncMode('guest');
        const page = await boot();
        localStorage.setItem(ACCOUNTS, JSON.stringify(adoptGuestInOtherTab('s1', '小美'))); // no storage event
        expect(page.reload).not.toHaveBeenCalled();
        wake();
        expect(page.reload).toHaveBeenCalled();
        page.controls.dispose();
      }
    });

    it('因其他分頁變更而重整前，先把登入帶過去', async () => {
      const stashForReload = vi.fn();
      const page = await signInFromChoice('s1', { auth: { stashForReload } });
      stashForReload.mockClear();
      otherTabWrites(adoptGuestInOtherTab('s1', '小美')); // s1's database is now the old guest one
      expect(page.reload).toHaveBeenCalled();
      expect(stashForReload).toHaveBeenCalled();
      expect(stashForReload.mock.invocationCallOrder[0]).toBeLessThan(page.reload.mock.invocationCallOrder[0]);
    });

    it('這頁是 A、另一頁登入 B，這頁離線重新整理：仍然打開 A 的資料', async () => {
      const first = await signInFromChoice('s1');
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      first.controls.dispose();
      await claimAccount({ sub: 's2', name: '阿明', ownsFolder: async () => false }); // the other tab
      localStorage.setItem('c-form-sync-name', '阿明');

      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        await boot();
        expect(activeDbName()).toBe(`${CENTER.dbName}-u-s1`);
        expect(syncSlot.querySelector('[data-sync-greeting]').textContent).toContain('小美');
        expect((await listChildren()).map(c => c.name)).toEqual(['A的幼兒']);
      } finally { onLine.mockRestore(); }
    });

    it('這頁是 A、另一頁選了訪客，這頁自動更新重整：仍然是 A 並同步', async () => {
      const first = await signInFromChoice('s1');
      first.controls.dispose();
      writeSyncMode('guest'); // the other tab chose guest on its choice screen
      const t = table();
      localStorage.setItem(ACCOUNTS, JSON.stringify({ ...t, identity: 'guest' }));

      const runSync = vi.fn(async () => idleStatus);
      await boot({ auth: { tokenSub: 's1' }, authExtra: { carriedOverReload: () => true }, engine: { runSync } });
      expect(activeDbName()).toBe(`${CENTER.dbName}-u-s1`);
      expect(runSync).toHaveBeenCalled();
      expect(syncSlot.querySelector('[data-action="sync-sign-out"]')).toBeTruthy();
    });

    it('這頁換帳號重整後打開的是新帳號，不是重整前的', async () => {
      const a = await signInFromChoice('s1', { ask: fakeAsk(['signOut']) });
      await signOutAndReload(a);
      a.controls.dispose();
      const b = await signInFromChoice('s2');
      expect(b.reload).toHaveBeenCalled();
      b.controls.dispose();
      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        await boot();
        expect(activeDbName()).toBe(`${CENTER.dbName}-u-s2`);
      } finally { onLine.mockRestore(); }
    });

    it('dispose 之後不再理會其他分頁的變更', async () => {
      writeSyncMode('guest');
      const page = await boot();
      page.controls.dispose();
      otherTabWrites(adoptGuestInOtherTab('s1', '小美'));
      expect(page.reload).not.toHaveBeenCalled();
    });

    // ── 第三輪：token 只留給還存在、而且是這個分頁的帳號 ──
    it('另一頁清除了這頁的帳號：重整前丟掉 token，不帶到下一頁', async () => {
      const stashForReload = vi.fn();
      const discardToken = vi.fn();
      const page = await signInFromChoice('s1', { auth: { stashForReload, discardToken } });
      stashForReload.mockClear();
      const t = table();
      delete t.users.s1;
      otherTabWrites({ ...t, identity: 'guest' });
      expect(page.reload).toHaveBeenCalled();
      expect(stashForReload).not.toHaveBeenCalled();
      expect(discardToken).toHaveBeenCalled();
    });

    it('帶過來的 token 不是這個分頁的帳號：丟掉它，顯示選擇畫面', async () => {
      initAccounts();
      await claimAccount({ sub: 's2', name: '阿明', ownsFolder: async () => false });
      writeSyncMode('google');
      sessionStorage.setItem(`${CENTER.storagePrefix}-tab-identity`, 's2');
      const discardToken = vi.fn();
      const runSync = vi.fn(async () => idleStatus);
      await boot({ auth: { tokenSub: 's1', discardToken }, authExtra: { carriedOverReload: () => true }, engine: { runSync } });
      expect(container.querySelector('[data-action="sign-in-google"]')).toBeTruthy();
      expect(discardToken).toHaveBeenCalled();
      expect(runSync).not.toHaveBeenCalled();
      expect(table().users.s1).toBeUndefined();
    });

    // ── 第四輪 ──
    it('分頁以訪客開啟、離線、裝置模式還是 google：用訪客標題列（有備份按鈕），不用 Google 標題列', async () => {
      initAccounts();
      writeSyncMode('google'); // another tab's 已清除 notice still open: mode not yet written back to guest
      sessionStorage.setItem(`${CENTER.storagePrefix}-tab-identity`, 'guest');
      const wireBackup = vi.fn();
      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        await boot({ wireBackup });
        expect(syncSlot.querySelector('[data-action="sync-sign-in"]')).toBeTruthy();
        expect(syncSlot.querySelector('[data-action="sync-sign-out"]')).toBe(null);
        expect(wireBackup).toHaveBeenCalled();
        expect(activeDbName()).toBe(dbForIdentity('guest'));
      } finally { onLine.mockRestore(); }
    });

    // Gives s2 something unsynced so signing in as s1 stops at the 請轉告 prompt.
    async function s2WithUnsynced() {
      initAccounts();
      await claimAccount({ sub: 's2', name: '阿明', ownsFolder: async () => false });
      await withDatabase(`${CENTER.dbName}-u-s2`, () => addChild({ name: 'B的幼兒', birthDate: '2024-01-01' }));
      useGuestNow();
    }
    const useGuestNow = () => localStorage.setItem(ACCOUNTS, JSON.stringify({ ...table(), identity: 'guest' }));

    it('請轉告的提示開著時另一頁改指了這個帳號的資料庫：打開改指後的那份，之後還認得這個分頁的帳號', async () => {
      await s2WithUnsynced();
      const ask = vi.fn(async ({ message }) => {
        if (message.includes('請轉告')) {
          const t = table();
          t.users.s1.dbName = 'moved-db';
          localStorage.setItem(ACCOUNTS, JSON.stringify(t));
        }
        return 'ok';
      });
      const page = await signInFromChoice('s1', { ask });
      expect(activeDbName()).toBe('moved-db');
      const t = table();
      delete t.users.s1;
      otherTabWrites(t);
      expect(page.reload).toHaveBeenCalled();
    });

    it('請轉告的提示開著時另一頁清除了這個帳號：登入失敗，不開沒人的資料庫', async () => {
      await s2WithUnsynced();
      const runSync = vi.fn(async () => idleStatus);
      const ask = vi.fn(async ({ message }) => {
        if (message.includes('請轉告')) {
          const t = table();
          delete t.users.s1;
          localStorage.setItem(ACCOUNTS, JSON.stringify(t));
        }
        return 'ok';
      });
      await boot({ ask, auth: { signIn: signInAs('s1') }, engine: { runSync } });
      container.querySelector('[data-action="sign-in-google"]').click();
      await vi.waitFor(() => expect(container.querySelector('[data-error]').textContent).toBe('登入失敗，請再試一次'));
      expect(runSync).not.toHaveBeenCalled();
      expect(activeDbName()).not.toBe(`${CENTER.dbName}-u-s1`);
    });

    it('不在首頁時：按下重新整理那一刻才帶走 token；提醒一次只開一個', async () => {
      const stashForReload = vi.fn();
      let answer;
      const ask = vi.fn(() => new Promise(resolve => { answer = resolve; }));
      const page = await signInFromChoice('s1', { ask, auth: { stashForReload }, onDone: () => { container.innerHTML = '<div data-screen="editor"></div>'; } });
      stashForReload.mockClear();
      otherTabWrites(adoptGuestInOtherTab('s1', '小美'));
      otherTabWrites(table());
      document.dispatchEvent(new Event('visibilitychange'));
      expect(ask).toHaveBeenCalledTimes(1);
      expect(stashForReload).not.toHaveBeenCalled();
      answer('reload');
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
      expect(stashForReload).toHaveBeenCalledTimes(1);
      expect(stashForReload.mock.invocationCallOrder[0]).toBeLessThan(page.reload.mock.invocationCallOrder[0]);
    });

    it('換帳號流程自己重整時，延後的檢查不會把它當成其他分頁的變更', async () => {
      writeSyncMode('guest');
      let finish;
      const discardToken = vi.fn();
      const page = await boot({ auth: { signIn: () => new Promise(resolve => { finish = resolve; }), discardToken } });
      syncSlot.querySelector('[data-action="sync-sign-in"]').click();
      await vi.waitFor(() => expect(finish).toBeTruthy());
      await claimAccount({ sub: 's2', name: '阿明', ownsFolder: async () => false }); // unrelated, other tab
      useGuestNow();
      window.dispatchEvent(new StorageEvent('storage', { key: ACCOUNTS }));
      finish(await signInAs('s1')());
      await vi.waitFor(() => expect(page.reload).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(page.reload).toHaveBeenCalledTimes(1);
      expect(discardToken).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(`${CENTER.storagePrefix}-tab-identity`)).toBe('s1');
    });
  });
});
