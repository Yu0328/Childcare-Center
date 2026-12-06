import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { askChoice, showBusy } from '../src/ui/accountPrompts.js';

const originalShowModal = HTMLDialogElement.prototype.showModal;
const originalClose = HTMLDialogElement.prototype.close;

describe('askChoice', () => {
  beforeEach(() => {
    // jsdom has no showModal/close.
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')); };
  });
  afterEach(() => {
    HTMLDialogElement.prototype.showModal = originalShowModal;
    HTMLDialogElement.prototype.close = originalClose;
    document.body.innerHTML = '';
  });

  const buttons = [
    { label: '登出', value: 'out', danger: true },
    { label: '留著', value: 'keep', primary: true },
  ];

  it('按哪個按鈕就回傳它的 value', async () => {
    const p = askChoice({ title: 'T', message: '一\n二', buttons });
    document.querySelector('dialog [data-choice="keep"]').click();
    expect(await p).toBe('keep');
  });

  it('按 × 回傳 cancel', async () => {
    const p = askChoice({ message: 'm', buttons });
    document.querySelector('dialog [data-action="close-form-popup"]').click();
    expect(await p).toBe('cancel');
  });

  it('關閉後 dialog 從頁面移除', async () => {
    const p = askChoice({ message: 'm', buttons });
    document.querySelector('dialog [data-choice="out"]').click();
    await p;
    expect(document.querySelector('dialog')).toBeNull();
  });

  it('showBusy：開著一個關不掉的「處理中」視窗，呼叫回傳的函式才移除', () => {
    const close = showBusy();
    const dialog = document.querySelector('dialog[data-busy]');
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('處理中，請稍候…');
    expect(dialog.querySelector('button')).toBeNull();
    const esc = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    close();
    expect(document.querySelector('dialog[data-busy]')).toBeNull();
  });

  it('showBusy：按兩次 Esc（瀏覽器硬是關掉）也會再打開，直到呼叫關閉函式', () => {
    const close = showBusy();
    const dialog = document.querySelector('dialog[data-busy]');
    for (let i = 0; i < 2; i += 1) {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
      dialog.close(); // what Chrome does on the second Esc despite preventDefault
    }
    expect(dialog.open).toBe(true);
    expect(dialog.isConnected).toBe(true);
    close();
    expect(document.querySelector('dialog[data-busy]')).toBeNull();
  });
});
