import { describe, it, expect, beforeEach, vi } from 'vitest';
import { wireSyncControls } from '../src/sync/wireSyncControls.js';
import { writeSyncMode } from '../src/sync/googleAuth.js';
import { addChild, listChildren } from '../src/storage/db.js';
import { activeDbName, setActiveDbName, withDatabase, deleteDatabase } from '../src/storage/dbCore.js';
import { dbForIdentity, otherAccounts } from '../src/storage/accounts.js';
import { syncFolderKey } from '../src/storage/syncStateDb.js';
import { CENTER } from '../src/centers.js';

const idleStatus = {
  phase: 'idle', textSyncedAt: null, photoSyncedAt: null, photoPending: 0, needsReview: 0, error: null,
};

function fakeAuthFactory(behavior = {}) {
  return () => ({
    signIn: behavior.signIn || (async () => ({ name: '小美', sub: 's1' })),
    resume: behavior.resume || (async () => ({ name: '小美' })),
    getAccessToken: async () => 'tok',
    signOut: behavior.signOut || (() => {}),
    isSignedIn: behavior.isSignedIn || (() => true),
    stashForReload: behavior.stashForReload || (() => {}),
    renewIfExpiringSoon: behavior.renewIfExpiringSoon || (() => false),
  });
}

function fakeEngine(overrides = {}) {
  return {
    runSync: overrides.runSync || (async () => idleStatus),
    scheduleSync: overrides.scheduleSync || (() => {}),
    getStatus: overrides.getStatus || (() => idleStatus),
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

  beforeEach(async () => {
    localStorage.clear();
    setActiveDbName(CENTER.dbName);
    for (const { name } of await indexedDB.databases()) await deleteDatabase(name);
    container = document.createElement('div');
    syncSlot = document.createElement('div');
    document.body.append(container, syncSlot);
  });

  // What mountApp's onDone does: draw the home screen.
  const enterHome = () => { container.innerHTML = '<div data-screen="home"></div>'; };

  it('第一次進來時顯示登入選擇畫面，選訪客後才繼續', async () => {
    const controls = wireSyncControls({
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
    const controls = wireSyncControls({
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
    const controls = wireSyncControls({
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
    const controls = wireSyncControls({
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
    const controls = wireSyncControls({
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

  it('登入逾時（登入已失效）時，「立即同步」按鈕變成「重新登入」，點了會重新登入再同步', async () => {
    // Google 的存取權杖大約一小時就過期，背景自動續用沒有使用者點擊、常被瀏覽器擋掉，於是標題列顯示
    // 「登入已失效，請重新登入」——但 google 模式的標題列原本只有「立即同步」跟「登出」，沒有地方可以
    // 重新登入，只能先登出再登入。
    writeSyncMode('google');
    const signIn = vi.fn(async () => ({ name: '小美', sub: 's1' }));
    const runSync = vi.fn().mockResolvedValue(idleStatus);
    let status = idleStatus;
    let fakeEngineRef;
    const controls = wireSyncControls({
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
      const controls = wireSyncControls({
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
    const controls = wireSyncControls({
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
    const controls = wireSyncControls({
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
    const controls = wireSyncControls({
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
    writeSyncMode('google');
    const runSync = vi.fn(async () => idleStatus);
    const controls = wireSyncControls({
      clientId: 'test', syncSlot,
      createAuth: () => ({ ...fakeAuthFactory()(), carriedOverReload: () => true }),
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
    const controls = wireSyncControls({
      clientId: 'test', syncSlot,
      createAuth: () => ({ ...fakeAuthFactory()(), carriedOverReload: () => true }),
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
    const controls = wireSyncControls({
      clientId: 'test', syncSlot,
      createAuth: () => ({ ...fakeAuthFactory()(), isSigningIn: () => true }),
      createDrive: () => ({}),
      createEngine: () => ({ ...fakeEngine(), isBusy: () => false }),
    });
    expect(controls.isBusy()).toBe(true);
  });

  it('isBusy／prepareReload 轉給同步引擎／登入', () => {
    const stashForReload = vi.fn();
    const controls = wireSyncControls({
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
    async function boot({ ask = fakeAsk(), onDone = enterHome, auth = {}, engine = {} } = {}) {
      syncSlot.innerHTML = '';
      container.innerHTML = '';
      const reload = vi.fn();
      const controls = wireSyncControls({
        clientId: 'test', syncSlot, reload, ask,
        createAuth: fakeAuthFactory(auth), createDrive: () => ({}),
        createEngine: config => (typeof engine === 'function' ? engine(config) : fakeEngine(engine)),
      });
      await controls.gate(container, { onDone });
      return { controls, reload, ask };
    }
    // Like the real signIn, which also keeps the name for the greeting.
    const signInAs = sub => async () => {
      localStorage.setItem('c-form-sync-name', accounts[sub]);
      return { name: accounts[sub], sub };
    };

    async function signInFromChoice(sub, options = {}) {
      const page = await boot({ ...options, auth: { signIn: signInAs(sub), ...options.auth } });
      await clickSignIn(container, syncSlot);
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

      await signInFromChoice('s2');
      expect(activeDbName()).toBe(`${CENTER.dbName}-u-s2`);
      expect(await listChildren()).toEqual([]);
    });

    it('登出回到訪客資料庫，A 的資料還在 A 那份', async () => {
      const a = await signInFromChoice('s1', { ask: fakeAsk(['signOut']) });
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      await signOutAndReload(a);

      await boot();
      container.querySelector('[data-action="continue-guest"]').click();
      await vi.waitFor(() => expect(syncSlot.querySelector('[data-action="sync-sign-in"]')).toBeTruthy());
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
      expect(activeDbName()).toBe(`${CENTER.dbName}-u-s2`);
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
        onDone: () => { container.innerHTML = '<div data-screen="editor"></div>'; },
      });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());
      expect(ask.messages()).toEqual(['請先儲存或放棄目前的修改，回到首頁後再登出。']);
      expect(signOut).not.toHaveBeenCalled();
    });

    it('有沒同步的資料時登出提示不提供清除', async () => {
      const signOut = vi.fn();
      const ask = fakeAsk(['cancel']);
      await signInFromChoice('s1', { ask, auth: { signOut } });
      await addChild({ name: 'A的幼兒', birthDate: '2024-01-01' });
      syncSlot.querySelector('[data-action="sync-sign-out"]').click();
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());

      const [{ message, buttons }] = ask.mock.calls[0];
      expect(message).toBe('還有 1 筆資料沒同步，要先重新登入同步嗎？');
      expect(buttons.map(b => b.label)).toEqual(['重新登入並同步', '仍要登出', '取消']);
      await Promise.resolve();
      expect(signOut).not.toHaveBeenCalled();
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
  });
});
