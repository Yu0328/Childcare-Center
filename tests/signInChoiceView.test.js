import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderSignInChoiceView, needsSignInChoice } from '../src/ui/signInChoiceView.js';
import { writeSyncMode, readSyncMode, SYNC_NAME_KEY } from '../src/sync/googleAuth.js';

describe('needsSignInChoice', () => {
  beforeEach(() => localStorage.clear());

  it('沒選過時要問，選過之後不再問', () => {
    expect(needsSignInChoice()).toBe(true);
    writeSyncMode('guest');
    expect(needsSignInChoice()).toBe(false);
  });
});

describe('renderSignInChoiceView', () => {
  let container;
  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  it('顯示兩個選項', () => {
    renderSignInChoiceView(container, { onGoogle: () => {}, onGuest: () => {} });
    expect(container.querySelector('[data-action="sign-in-google"]').textContent).toContain('使用 Google 登入');
    expect(container.querySelector('[data-action="continue-guest"]').textContent).toContain('訪客');
  });

  it('選訪客會記住選擇並繼續', async () => {
    const onGuest = vi.fn();
    renderSignInChoiceView(container, { onGoogle: () => {}, onGuest });
    container.querySelector('[data-action="continue-guest"]').click();
    await vi.waitFor(() => expect(onGuest).toHaveBeenCalled());
    expect(readSyncMode()).toBe('guest');
  });

  it('選 Google 登入會呼叫 onGoogle', async () => {
    const onGoogle = vi.fn().mockResolvedValue(undefined);
    renderSignInChoiceView(container, { onGoogle, onGuest: () => {} });
    container.querySelector('[data-action="sign-in-google"]').click();
    await vi.waitFor(() => expect(onGoogle).toHaveBeenCalled());
  });

  it('離線時不去登入，直接顯示提示', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const onGoogle = vi.fn();
    renderSignInChoiceView(container, { onGoogle, onGuest: () => {} });
    container.querySelector('[data-action="sign-in-google"]').click();

    await vi.waitFor(() =>
      expect(container.querySelector('[data-error]').textContent).toBe('目前離線，暫時無法登入')
    );
    expect(onGoogle).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('登入失敗時留在這個畫面並顯示錯誤', async () => {
    const onGoogle = vi.fn().mockRejectedValue(new Error('SIGN_IN_CANCELLED'));
    renderSignInChoiceView(container, { onGoogle, onGuest: () => {} });
    container.querySelector('[data-action="sign-in-google"]').click();

    await vi.waitFor(() =>
      expect(container.querySelector('[data-error]').textContent).toBe('登入失敗，請再試一次')
    );
    expect(container.querySelector('[data-action="sign-in-google"]').disabled).toBe(false);
  });
});

describe('Google 登入進行中', () => {
  it('訪客卡片停用、按了也不會進訪客，登入失敗後恢復', async () => {
    localStorage.clear();
    const c = document.createElement('div');
    let fail;
    const onGuest = vi.fn();
    renderSignInChoiceView(c, { onGoogle: () => new Promise((_, reject) => { fail = reject; }), onGuest });
    const guest = c.querySelector('[data-action="continue-guest"]');
    c.querySelector('[data-action="sign-in-google"]').click();
    await vi.waitFor(() => expect(guest.disabled).toBe(true));
    guest.dispatchEvent(new Event('click'));
    expect(onGuest).not.toHaveBeenCalled();
    expect(readSyncMode()).toBe(null);
    fail(new Error('SIGN_IN_CANCELLED'));
    await vi.waitFor(() => expect(guest.disabled).toBe(false));
  });
});

describe('登入畫面的上次登入名字', () => {
  it('上次用 Google 登入過，按鈕標題帶名字', () => {
    localStorage.clear();
    writeSyncMode('google');
    localStorage.setItem(SYNC_NAME_KEY, '小明');
    const c = document.createElement('div');
    renderSignInChoiceView(c, { onGoogle: () => {}, onGuest: () => {} });
    expect(c.querySelector('[data-action="sign-in-google"] .type-select__title').textContent).toBe('使用 Google 登入（小明）');
  });

  it('沒有名字就維持原標題', () => {
    localStorage.clear();
    const c = document.createElement('div');
    renderSignInChoiceView(c, { onGoogle: () => {}, onGuest: () => {} });
    expect(c.querySelector('[data-action="sign-in-google"] .type-select__title').textContent).toBe('使用 Google 登入');
  });
});
