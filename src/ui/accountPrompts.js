import { lockBodyScroll, unlockBodyScroll, closeOnBackdropClick } from './formPopup.js';

// One generic choice popup for every account prompt (sign-out, clear, guest merge, expiry
// reminder). Closing with × or the backdrop resolves 'cancel'. Text goes in via textContent only.
export function askChoice({ title, message, buttons }) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'form-popup install-dialog account-prompt';
    dialog.tabIndex = -1;
    dialog.innerHTML = `
      <button type="button" class="form-popup__close" data-action="close-form-popup" aria-label="關閉">×</button>
      <div class="entry-form install-dialog__body">
        <h3 class="install-dialog__title" data-title></h3>
        <p data-message style="white-space: pre-line"></p>
        <div class="entry-form__actions install-dialog__actions" data-buttons></div>
      </div>
    `;
    const titleEl = dialog.querySelector('[data-title]');
    if (title) titleEl.textContent = title; else titleEl.remove();
    dialog.querySelector('[data-message]').textContent = message;

    let result = 'cancel';
    const actions = dialog.querySelector('[data-buttons]');
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn ${b.primary ? 'btn--primary' : b.danger ? 'btn--danger' : 'btn--ghost'}`;
      btn.dataset.choice = b.value;
      btn.textContent = b.label;
      btn.addEventListener('click', () => { result = b.value; dialog.close(); });
      actions.appendChild(btn);
    }

    document.body.appendChild(dialog);
    dialog.querySelector('[data-action="close-form-popup"]').addEventListener('click', () => dialog.close());
    closeOnBackdropClick(dialog);
    dialog.addEventListener('close', () => {
      unlockBodyScroll();
      dialog.remove();
      resolve(result);
    });
    dialog.showModal();
    dialog.focus(); // otherwise the × opens focused, with a ring around it
    lockBodyScroll();
  });
}

// Covers the page while an account flow has another database open: nothing may be tapped or saved
// into it meanwhile. No close button, and Esc is refused; the returned function removes it.
// Chrome closes a modal on a second Esc despite preventDefault, so a close while busy reopens it.
export function showBusy() {
  let done = false;
  const dialog = document.createElement('dialog');
  dialog.className = 'form-popup install-dialog';
  dialog.dataset.busy = '';
  dialog.innerHTML = '<div class="entry-form install-dialog__body"><p>處理中，請稍候…</p></div>';
  dialog.addEventListener('cancel', event => event.preventDefault());
  dialog.addEventListener('close', () => { if (!done) dialog.showModal(); });
  document.body.appendChild(dialog);
  dialog.showModal();
  return () => {
    done = true;
    dialog.close();
    dialog.remove();
  };
}
