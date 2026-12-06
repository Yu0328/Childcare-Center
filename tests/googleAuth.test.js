import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  createGoogleAuth, readSyncMode, writeSyncMode, clearSyncMode, readDisplayName, SCOPES, RELOAD_TOKEN_KEY,
} from '../src/sync/googleAuth.js';
import { AuthExpiredError } from '../src/sync/driveClient.js';

// A stand-in for the real GIS token client: captures the callback and lets the test decide what
// Google would have answered.
function fakeGis() {
  const calls = [];
  let callback = null;
  let errorCallback = null;
  return {
    calls,
    respond: response => callback(response),
    fail: error => errorCallback(error),
    loadGis: async () => ({
      accounts: {
        oauth2: {
          initTokenClient: config => {
            callback = config.callback;
            errorCallback = config.error_callback;
            return { requestAccessToken: options => calls.push(options || {}) };
          },
        },
      },
    }),
  };
}

describe('登入方式記憶', () => {
  beforeEach(() => localStorage.clear());

  it('沒選過時是 null，選過之後記住', () => {
    expect(readSyncMode()).toBe(null);
    writeSyncMode('guest');
    expect(readSyncMode()).toBe('guest');
    clearSyncMode();
    expect(readSyncMode()).toBe(null);
  });
});

describe('createGoogleAuth', () => {
  beforeEach(() => localStorage.clear());

  it('建立時就先預熱 GIS，不等到第一次點擊才載入', async () => {
    // 點擊後才第一次載入 GIS script（一次真正的網路請求）會讓點擊到彈出視窗之間隔了太久的非同步時
    // 間，手機瀏覽器（尤其 Safari）可能因此不認得這個彈出視窗還算在同一個使用者手勢裡，直接悄悄擋掉、
    // 完全沒有任何提示。預先載入是為了讓點擊當下 tokenClient 幾乎都已經準備好了。
    const loadGis = vi.fn(async () => ({
      accounts: { oauth2: { initTokenClient: () => ({ requestAccessToken: () => {} }) } },
    }));
    createGoogleAuth({ clientId: 'test-client', loadGis });

    await vi.waitFor(() => expect(loadGis).toHaveBeenCalledTimes(1));
  });

  it('使用者直接關掉 Google 登入視窗時，signIn 會結束而不是永遠卡住，之後還能再按一次', async () => {
    // GIS 在視窗被關掉／被瀏覽器擋掉時只會呼叫 error_callback，不會呼叫 callback。沒接住的話 signIn
    // 永遠不會結束：登入按鈕一直停在停用狀態，之後每次點擊也都只是在等那個永遠不會回來的請求。
    const gis = fakeGis();
    const auth = createGoogleAuth({ clientId: 'test-client', loadGis: gis.loadGis });

    const first = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.fail({ type: 'popup_closed' });
    await expect(first).rejects.toThrow('SIGN_IN_CANCELLED');

    auth.signIn().catch(() => {});
    await vi.waitFor(() => expect(gis.calls).toHaveLength(2));
  });

  it('離線時 signIn 直接失敗，不去打 Google', async () => {
    const gis = fakeGis();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const auth = createGoogleAuth({ clientId: 'test-client', loadGis: gis.loadGis });

    await expect(auth.signIn()).rejects.toThrow('OFFLINE');
    expect(gis.calls).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it('登入成功後記住模式與顯示名稱，並拿得到 token', async () => {
    const gis = fakeGis();
    const auth = createGoogleAuth({
      clientId: 'test-client',
      loadGis: gis.loadGis,
      fetchUserInfo: async () => ({ name: '小美', sub: 's1' }),
    });

    const pending = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.respond({ access_token: 'tok-1', expires_in: 3600 });

    expect(await pending).toEqual({ name: '小美', sub: 's1' });
    expect(auth.isSignedIn()).toBe(true);
    expect(await auth.getAccessToken()).toBe('tok-1');
    expect(readSyncMode()).toBe('google');
    expect(readDisplayName()).toBe('小美');
  });

  it('有 given_name 時優先用它當顯示名稱（不含姓，複姓也不會猜錯）', async () => {
    const gis = fakeGis();
    const auth = createGoogleAuth({
      clientId: 'test-client',
      loadGis: gis.loadGis,
      fetchUserInfo: async () => ({ name: '歐陽小美', given_name: '小美', sub: 's1' }),
    });

    const pending = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.respond({ access_token: 'tok-1', expires_in: 3600 });

    expect(await pending).toEqual({ name: '小美', sub: 's1' });
    expect(readDisplayName()).toBe('小美');
  });

  it('要求的 scope 含 drive.file 與 profile', () => {
    expect(SCOPES).toContain('https://www.googleapis.com/auth/drive.file');
    expect(SCOPES).toContain('profile');
  });

  it('沒有 token 時 getAccessToken 要求重新登入', async () => {
    const gis = fakeGis();
    const auth = createGoogleAuth({ clientId: 'test-client', loadGis: gis.loadGis });
    await expect(auth.getAccessToken()).rejects.toThrow('AUTH_REQUIRED');
  });

  it('token 過期時直接要求重新登入，不在背景自己開 Google 視窗', async () => {
    const gis = fakeGis();
    const auth = createGoogleAuth({ clientId: 'test-client', loadGis: gis.loadGis, fetchUserInfo: async () => ({ name: '小美', sub: 's1' }) });
    const first = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.respond({ access_token: 'tok-1', expires_in: -1 }); // already-expired token
    await first;

    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(AuthExpiredError);
    expect(gis.calls).toHaveLength(1); // only the sign-in click's own request — no background popup
  });

  it('登出只清掉 token 與登入模式', async () => {
    const gis = fakeGis();
    const auth = createGoogleAuth({
      clientId: 'test-client', loadGis: gis.loadGis, fetchUserInfo: async () => ({ name: '小美', sub: 's1' }),
    });
    const pending = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.respond({ access_token: 'tok-1', expires_in: 3600 });
    await pending;

    auth.signOut();
    expect(auth.isSignedIn()).toBe(false);
    expect(readSyncMode()).toBe(null);
  });
});

describe('isSigningIn', () => {
  beforeEach(() => localStorage.clear());

  it('等 Google 彈出視窗回應時為真，回應後為假', async () => {
    const gis = fakeGis();
    const auth = createGoogleAuth({ clientId: 'c', loadGis: gis.loadGis, fetchUserInfo: async () => ({ given_name: '美', sub: 's1' }) });
    expect(auth.isSigningIn()).toBe(false);
    const signing = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    expect(auth.isSigningIn()).toBe(true);
    gis.respond({ access_token: 't', expires_in: 3600 });
    await signing;
    expect(auth.isSigningIn()).toBe(false);
  });
});

describe('自動更新的登入接續', () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

  async function signedIn(expiresIn = 3600) {
    const gis = fakeGis();
    const auth = createGoogleAuth({ clientId: 'c', loadGis: gis.loadGis, fetchUserInfo: async () => ({ given_name: '美', sub: 's1' }) });
    const signing = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.respond({ access_token: 'tok-1', expires_in: expiresIn });
    await signing;
    return auth;
  }

  it('有效通行證交給下一頁，下一頁讀出後立刻刪掉', async () => {
    const auth = await signedIn();
    auth.stashForReload();
    expect(sessionStorage.getItem(RELOAD_TOKEN_KEY)).not.toBe(null);

    const next = createGoogleAuth({ clientId: 'c', loadGis: fakeGis().loadGis });
    expect(sessionStorage.getItem(RELOAD_TOKEN_KEY)).toBe(null);
    expect(next.carriedOverReload()).toBe(true);
    expect(next.isSignedIn()).toBe(true);
    await expect(next.getAccessToken()).resolves.toBe('tok-1');
  });

  it('剩不到 5 分鐘就不交接', async () => {
    const auth = await signedIn(300); // 300s − 提早 60s = 剩 4 分鐘
    auth.stashForReload();
    expect(sessionStorage.getItem(RELOAD_TOKEN_KEY)).toBe(null);
  });

  it('沒登入時不寫任何東西；沒有交接資料時一切照舊', () => {
    const auth = createGoogleAuth({ clientId: 'c', loadGis: fakeGis().loadGis });
    auth.stashForReload();
    expect(sessionStorage.getItem(RELOAD_TOKEN_KEY)).toBe(null);
    expect(auth.carriedOverReload()).toBe(false);
    expect(auth.isSignedIn()).toBe(false);
  });

  it('暫存裡的通行證已過期就不採用，但一樣刪掉', () => {
    sessionStorage.setItem(RELOAD_TOKEN_KEY, JSON.stringify({ token: 'old', expiresAtMs: Date.now() - 1 }));
    const auth = createGoogleAuth({ clientId: 'c', loadGis: fakeGis().loadGis });
    expect(auth.carriedOverReload()).toBe(false);
    expect(sessionStorage.getItem(RELOAD_TOKEN_KEY)).toBe(null);
  });
});

describe('登入回傳 sub 與自動續期', () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

  async function signedIn(extra = {}) {
    const gis = fakeGis();
    const fetchUserInfo = vi.fn(async () => ({ given_name: '小明', sub: 'sub-1' }));
    const auth = createGoogleAuth({ clientId: 'c', loadGis: gis.loadGis, fetchUserInfo, ...extra });
    const p = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.respond({ access_token: 'tok-1', expires_in: 3600 });
    return { gis, auth, fetchUserInfo, result: await p };
  }

  it('signIn 回傳 name 與 sub', async () => {
    const { result } = await signedIn();
    expect(result).toEqual({ name: '小明', sub: 'sub-1' });
  });

  it('還很久才到期時不發續期請求', async () => {
    const { gis, auth } = await signedIn();
    expect(auth.renewIfExpiringSoon('sub-1')).toBe(false);
    expect(gis.calls).toHaveLength(1);
  });

  it('剩 9 分鐘時同步發出 prompt 空字串的請求，同帳號就換上新 token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { gis, auth, fetchUserInfo } = await signedIn();
      vi.setSystemTime(Date.now() + 3600000 - 60000 - 9 * 60000);
      expect(auth.renewIfExpiringSoon('sub-1')).toBe(true);
      expect(gis.calls[1]).toEqual({ prompt: '', login_hint: 'sub-1' });
      expect(auth.isSigningIn()).toBe(true);
      expect(auth.renewIfExpiringSoon('sub-1')).toBe(false);
      gis.respond({ access_token: 'tok-2', expires_in: 3600 });
      await vi.waitFor(() => expect(auth.isSigningIn()).toBe(false));
      expect(fetchUserInfo).toHaveBeenLastCalledWith('tok-2');
      expect(await auth.getAccessToken()).toBe('tok-2');
    } finally { vi.useRealTimers(); }
  });

  it('token 已經過期就不續期（交給一般登入），也不發請求', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { gis, auth } = await signedIn();
      vi.setSystemTime(Date.now() + 3600000 + 60000);
      expect(auth.renewIfExpiringSoon('sub-1')).toBe(false);
      expect(gis.calls).toHaveLength(1);
      expect(auth.isSigningIn()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('回來的是別的帳號就不換 token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { gis, auth, fetchUserInfo } = await signedIn();
      vi.setSystemTime(Date.now() + 3600000 - 60000 - 9 * 60000);
      fetchUserInfo.mockResolvedValueOnce({ sub: 'sub-other' });
      auth.renewIfExpiringSoon('sub-1');
      gis.respond({ access_token: 'tok-evil', expires_in: 3600 });
      await vi.waitFor(() => expect(auth.isSigningIn()).toBe(false));
      expect(await auth.getAccessToken()).toBe('tok-1');
    } finally { vi.useRealTimers(); }
  });

  it('續期失敗（視窗被擋）時保留舊 token，不丟錯', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { gis, auth } = await signedIn();
      vi.setSystemTime(Date.now() + 3600000 - 60000 - 9 * 60000);
      auth.renewIfExpiringSoon('sub-1');
      gis.fail({ type: 'popup_failed_to_open' });
      await vi.waitFor(() => expect(auth.isSigningIn()).toBe(false));
      expect(await auth.getAccessToken()).toBe('tok-1');
    } finally { vi.useRealTimers(); }
  });

  it('登出後才回來的續期 token 不能復活登入', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { gis, auth } = await signedIn();
      vi.setSystemTime(Date.now() + 3600000 - 60000 - 9 * 60000);
      auth.renewIfExpiringSoon('sub-1');
      auth.signOut();
      gis.respond({ access_token: 'tok-2', expires_in: 3600 });
      await vi.waitFor(() => expect(auth.isSigningIn()).toBe(false));
      expect(auth.isSignedIn()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('userinfo 沒有 sub 時 signIn 丟 SIGN_IN_NO_SUB，不記模式也不留 token', async () => {
    const gis = fakeGis();
    const auth = createGoogleAuth({ clientId: 'c', loadGis: gis.loadGis, fetchUserInfo: async () => ({ name: '小美' }) });
    const p = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.respond({ access_token: 'tok-1', expires_in: 3600 });
    await expect(p).rejects.toThrow('SIGN_IN_NO_SUB');
    expect(readSyncMode()).toBe(null);
    expect(auth.isSignedIn()).toBe(false);
  });

  it('同步拿 token 要指定帳號：別的帳號、還沒確認是誰的都拿不到', async () => {
    const { gis, auth, fetchUserInfo } = await signedIn();
    await expect(auth.getAccessTokenFor('sub-1')).resolves.toBe('tok-1');
    await expect(auth.getAccessTokenFor('sub-2')).rejects.toBeInstanceOf(AuthExpiredError);
    await expect(auth.getAccessTokenFor(undefined)).rejects.toBeInstanceOf(AuthExpiredError);

    // Switching account: while userinfo is still answering, the new token is nobody's.
    let answer;
    fetchUserInfo.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const p = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(2));
    gis.respond({ access_token: 'tok-b', expires_in: 3600 });
    await vi.waitFor(() => expect(answer).toBeTruthy());
    await expect(auth.getAccessTokenFor('sub-1')).rejects.toBeInstanceOf(AuthExpiredError);
    answer({ given_name: 'B', sub: 'sub-2' });
    await p;
    await expect(auth.getAccessTokenFor('sub-2')).resolves.toBe('tok-b');
    expect(auth.signedInSub()).toBe('sub-2');
  });

  it('重新整理交接時帶著帳號編號', async () => {
    const { auth } = await signedIn();
    auth.stashForReload();
    const next = createGoogleAuth({ clientId: 'c', loadGis: fakeGis().loadGis });
    expect(next.signedInSub()).toBe('sub-1');
    await expect(next.getAccessTokenFor('sub-1')).resolves.toBe('tok-1');
  });

  it('discardToken 丟掉 token 但不改登入方式', async () => {
    const { auth } = await signedIn();
    auth.discardToken();
    expect(readSyncMode()).toBe('google');
    expect(auth.isSignedIn()).toBe(false);
    expect(auth.signedInSub()).toBe(null);
    await expect(auth.getAccessTokenFor('sub-1')).rejects.toBeInstanceOf(AuthExpiredError);
  });
});

describe('分帳號修正：到期判斷、續期節流、交接名字', () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

  async function signedIn() {
    const gis = fakeGis();
    const auth = createGoogleAuth({ clientId: 'c', loadGis: gis.loadGis, fetchUserInfo: async () => ({ given_name: '小明', sub: 'sub-1' }) });
    const p = auth.signIn();
    await vi.waitFor(() => expect(gis.calls).toHaveLength(1));
    gis.respond({ access_token: 'tok-1', expires_in: 3600 });
    await p;
    return { gis, auth };
  }

  it('isTokenValid：token 還在但已過期就是 false', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { auth } = await signedIn();
      expect(auth.isTokenValid()).toBe(true);
      vi.setSystemTime(Date.now() + 2 * 3600000);
      expect(auth.isSignedIn()).toBe(true);
      expect(auth.isTokenValid()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('同一個 token 續期失敗過就不再試；換了新 token 才會再續期', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { gis, auth } = await signedIn();
      vi.setSystemTime(Date.now() + 3600000 - 60000 - 9 * 60000);
      expect(auth.renewIfExpiringSoon('sub-1')).toBe(true);
      gis.fail({ type: 'popup_closed' });
      await vi.waitFor(() => expect(auth.isSigningIn()).toBe(false));
      vi.setSystemTime(Date.now() + 5 * 60000);
      expect(auth.renewIfExpiringSoon('sub-1')).toBe(false);
      expect(gis.calls).toHaveLength(2);

      // A fresh sign-in gives a new token, which may be renewed again near its own expiry.
      const p = auth.signIn();
      await vi.waitFor(() => expect(gis.calls).toHaveLength(3));
      gis.respond({ access_token: 'tok-3', expires_in: 3600 });
      await p;
      vi.setSystemTime(Date.now() + 3600000 - 60000 - 9 * 60000);
      expect(auth.renewIfExpiringSoon('sub-1')).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('交接時帶上這個 token 的名字，下一頁讀得到', async () => {
    const { auth } = await signedIn();
    expect(auth.signedInName()).toBe('小明');
    auth.stashForReload();
    const next = createGoogleAuth({ clientId: 'c', loadGis: fakeGis().loadGis });
    expect(next.signedInName()).toBe('小明');
  });
});
