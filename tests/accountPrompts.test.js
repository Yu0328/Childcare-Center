import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { askChoice } from '../src/ui/accountPrompts.js';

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
});
