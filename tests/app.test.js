import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { clearAllData, addChild } from '../src/storage/db.js';
import * as db from '../src/storage/db.js';
import * as backup from '../src/storage/backup.js';
import * as downloadBlobModule from '../src/export/downloadBlob.js';
import { mountApp, wireBackupControls, isAtHome } from '../src/app.js';
import { renderSignInChoiceView } from '../src/ui/signInChoiceView.js';
import { waitFor } from './helpers.js';

describe('isAtHome', () => {
  it('首頁為真，進入其他畫面為假', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mountApp(container);
    await waitFor(() => isAtHome(container));
    container.querySelector('[data-type="assessment"]').click();
    await waitFor(() => !isAtHome(container));
    container.remove();
  });

  it('登入選擇畫面不算首頁（重新載入會切斷 Google 登入）', () => {
    const container = document.createElement('div');
    renderSignInChoiceView(container, { onGoogle() {}, onGuest() {} });
    expect(container.querySelector('.type-select-home')).not.toBeNull();
    expect(isAtHome(container)).toBe(false);
  });
});

it('開啟時請瀏覽器保留資料；瀏覽器拒絕也不影響使用', async () => {
  const persist = vi.fn(async () => { throw new Error('no'); });
  Object.defineProperty(navigator, 'storage', { value: { persist }, configurable: true });
  const container = document.createElement('div');
  mountApp(container);
  await waitFor(() => isAtHome(container));
  expect(persist).toHaveBeenCalledTimes(1);
  delete navigator.storage;
});

describe('mountApp navigation', () => {
  beforeEach(async () => {
    await clearAllData();
    localStorage.clear();
  });

  it('starts on the report type select screen, then reaches the child list after choosing 適性總表', async () => {
    const container = document.createElement('div');
    mountApp(container);
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    expect(container.textContent).toContain('選擇要填寫的表');

    container.querySelector('[data-type="assessment"]').click();
    await waitFor(() => container.textContent.includes('幼兒列表'));
    expect(container.textContent).toContain('幼兒列表');
  });

  it('navigates child list -> form list -> form editor -> back -> back', async () => {
    const child = await addChild({ name: '陳小安', birthDate: '2024-11-01' });

    const container = document.createElement('div');
    mountApp(container);
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    container.querySelector('[data-type="assessment"]').click();
    await waitFor(() => container.querySelector(`[data-child-id="${child.id}"]`));

    container.querySelector(`[data-child-id="${child.id}"]`).click();
    await waitFor(() => container.textContent.includes('的適性總表'));
    expect(container.textContent).toContain('的適性總表');

    container.querySelector('[data-field="tier"]').value = 'Ⅳ';
    container.querySelector('[data-field="period-year"]').value = '115';
    container.querySelector('[data-field="period-month"]').value = '1';
    container.querySelector('[data-action="add-form"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => container.querySelector('[data-form-id]'));

    container.querySelector('[data-form-id]').click();
    await waitFor(() => container.textContent.includes('Ⅳ-1-1'));
    expect(container.textContent).toContain('Ⅳ-1-1');

    container.querySelector('[data-action="back"]').click();
    await waitFor(() => container.textContent.includes('的適性總表'));
    expect(container.textContent).toContain('的適性總表');

    container.querySelector('[data-action="back"]').click();
    // Note: formListView's own back button label is "← 返回幼兒列表", which contains the
    // substring "幼兒列表" — waiting on that substring alone would resolve instantly against the
    // still-stale form-list DOM before the async renderChildListView re-render actually lands.
    // Waiting for the add-child form (unique to childListView) ensures navigation really happened.
    await waitFor(() => container.querySelector('[data-action="add-child"]'));
    expect(container.textContent).toContain('幼兒列表');

    container.querySelector('[data-action="back"]').click();
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    expect(container.textContent).toContain('選擇要填寫的表');
  });

  it('routes 課程月計畫 -> list -> editor -> back to list -> back to type select', async () => {
    const child = await addChild({ name: '陳小安', birthDate: '2024-11-01' });

    const container = document.createElement('div');
    mountApp(container);
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));

    container.querySelector('[data-type="monthly-plan"]').click();
    await waitFor(() => container.querySelector('[data-action="add-plan"]'));

    container.querySelector(`[data-child-checkbox="${child.id}"]`).checked = true;
    container.querySelector('[data-action="add-plan"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => container.querySelector('.monthly-calendar-list'));
    expect(container.querySelector('.monthly-calendar-list')).not.toBeNull();

    container.querySelector('[data-action="back"]').click();
    await waitFor(() => container.querySelector('[data-action="add-plan"]'));
    expect(container.querySelector('[data-action="add-plan"]')).not.toBeNull();

    container.querySelector('[data-action="back"]').click();
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    expect(container.textContent).toContain('選擇要填寫的表');
  });

  it('navigates from the form list to the aggregate-from-parent-reports screen and back', async () => {
    const child = await addChild({ name: '陳小安', birthDate: '2024-11-01' });

    const container = document.createElement('div');
    mountApp(container);
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    container.querySelector('[data-type="assessment"]').click();
    await waitFor(() => container.querySelector(`[data-child-id="${child.id}"]`));
    container.querySelector(`[data-child-id="${child.id}"]`).click();
    await waitFor(() => container.textContent.includes('的適性總表'));

    container.querySelector('[data-action="aggregate"]').click();
    await waitFor(() => container.textContent.includes('尚無適性紀錄可彙整'));
    expect(container.textContent).toContain('從適性紀錄彙整');

    container.querySelector('[data-action="back"]').click();
    await waitFor(() => container.textContent.includes('的適性總表'));
    expect(container.textContent).toContain('的適性總表');
  });
});

describe('mountApp render failures', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows a fallback message when the initial render rejects', async () => {
    vi.spyOn(db, 'listChildren').mockRejectedValueOnce(new Error('storage exploded'));

    const container = document.createElement('div');
    mountApp(container);
    // The report type select screen itself does no data loading, so the rejection only
    // surfaces once we navigate to the child list, which fetches children via listChildren.
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    container.querySelector('[data-type="assessment"]').click();

    await waitFor(() => container.textContent.includes('載入失敗，請重新整理頁面'));

    expect(container.textContent).toContain('載入失敗，請重新整理頁面');
    expect(container.querySelector('[data-error="render"]')).not.toBeNull();
  });
});

describe('wireBackupControls', () => {
  let header;
  let exportButton;
  let importInput;

  function setFile(text) {
    Object.defineProperty(importInput, 'files', {
      configurable: true,
      value: [{ text: async () => text }],
    });
  }

  beforeEach(async () => {
    await clearAllData();
    header = document.createElement('header');
    exportButton = document.createElement('button');
    importInput = document.createElement('input');
    importInput.type = 'file';
    header.append(exportButton, importInput);
    document.body.appendChild(header);
  });

  afterEach(() => {
    header.remove();
    vi.restoreAllMocks();
  });

  it('shows a progress bar while exporting, downloads with a date_備份 filename, and removes the bar afterwards', async () => {
    let resolveExport;
    vi.spyOn(backup, 'exportBackup').mockImplementation(async onProgress => {
      onProgress(0, 2);
      return new Promise(resolve => {
        resolveExport = () => { onProgress(2, 2); resolve(['{"version":3}']); };
      });
    });
    const downloadSpy = vi.spyOn(downloadBlobModule, 'downloadBlob').mockImplementation(() => {});
    wireBackupControls({ exportButton, importInput });

    exportButton.click();

    await waitFor(() => header.querySelector('[data-progress="backup"]') !== null);
    const bar = header.querySelector('[data-progress="backup"]');
    expect(bar.nextElementSibling).toBe(exportButton); // sits immediately to the left of the button
    expect(bar.firstElementChild.style.width).toBe('0%');

    resolveExport();

    await waitFor(() => downloadSpy.mock.calls.length > 0);
    expect(downloadSpy.mock.calls[0][1]).toMatch(/^\d{4}-\d{2}-\d{2}_備份\.json$/);
    await waitFor(() => header.querySelector('[data-progress="backup"]') === null);
  });

  it('「備份」選單：按下匯出後收起，點選單以外的地方也會收起', async () => {
    vi.spyOn(backup, 'exportBackup').mockResolvedValue(['{}']);
    vi.spyOn(downloadBlobModule, 'downloadBlob').mockImplementation(() => {});
    const menu = document.createElement('details');
    menu.className = 'backup-menu';
    menu.append(exportButton, importInput);
    header.append(menu);
    wireBackupControls({ exportButton, importInput });

    menu.open = true;
    exportButton.click();
    expect(menu.open).toBe(false);

    menu.open = true;
    document.body.click();
    expect(menu.open).toBe(false);
  });

  it('shows feedback when the export fails', async () => {
    vi.spyOn(backup, 'exportBackup').mockRejectedValueOnce(new Error('nope'));
    wireBackupControls({ exportButton, importInput });

    exportButton.click();

    await waitFor(() => header.textContent.includes('匯出失敗，請再試一次'));
    expect(header.querySelector('[data-error="backup"]').textContent).toBe('匯出失敗，請再試一次（nope）');
  });

  it('does not import when the confirmation is declined', async () => {
    const importSpy = vi.spyOn(backup, 'importBackup');
    const confirmImport = vi.fn(() => false);
    const reload = vi.fn();
    wireBackupControls({ exportButton, importInput, confirmImport, reload });
    setFile('{"version":1,"children":[],"forms":[],"entries":[]}');

    importInput.dispatchEvent(new Event('change'));

    await waitFor(() => confirmImport.mock.calls.length > 0);
    expect(confirmImport).toHaveBeenCalledWith('匯入備份會清除目前所有資料，確定要繼續嗎？');
    // Give any (incorrectly) queued async import work a chance to run before asserting it did not.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(importSpy).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('shows feedback and does not reload when the import fails', async () => {
    vi.spyOn(backup, 'importBackup').mockRejectedValueOnce(new Error('corrupt backup'));
    const reload = vi.fn();
    wireBackupControls({ exportButton, importInput, confirmImport: () => true, reload });
    setFile('not json at all');

    importInput.dispatchEvent(new Event('change'));

    await waitFor(() => header.textContent.includes('匯入失敗，請再試一次'));
    expect(header.querySelector('[data-error="backup"]').textContent).toBe('匯入失敗，請再試一次（corrupt backup）');
    expect(reload).not.toHaveBeenCalled();
  });

  it('canImport 為假（這個分頁的資料已不是訪客的）時拒絕匯入', async () => {
    const importSpy = vi.spyOn(backup, 'importBackup');
    const reload = vi.fn();
    wireBackupControls({ exportButton, importInput, confirmImport: () => true, reload, canImport: () => false });
    setFile('{"version":1,"children":[],"forms":[],"entries":[]}');

    importInput.dispatchEvent(new Event('change'));

    await waitFor(() => header.querySelector('[data-error="backup"]') !== null);
    expect(header.querySelector('[data-error="backup"]').textContent).toBe('這台裝置的資料剛在其他分頁變更，請重新整理頁面後再匯入。');
    expect(importSpy).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('確認之後、清除之前再檢查一次 canImport，這時不行就不清除', async () => {
    await db.addChild({ name: '原本的', birthDate: '2024-01-01' });
    const answers = [true, false];
    const reload = vi.fn();
    wireBackupControls({ exportButton, importInput, confirmImport: () => true, reload, canImport: () => answers.shift() ?? false });
    setFile('{"version":1,"children":[],"forms":[],"entries":[]}');

    importInput.dispatchEvent(new Event('change'));

    await waitFor(() => header.querySelector('[data-error="backup"]') !== null);
    expect(header.querySelector('[data-error="backup"]').textContent).toBe('這台裝置的資料剛在其他分頁變更，請重新整理頁面後再匯入。');
    expect(reload).not.toHaveBeenCalled();
    expect((await db.listChildren()).map(c => c.name)).toEqual(['原本的']);
  });

  it('reloads after a confirmed, successful import', async () => {
    const importSpy = vi.spyOn(backup, 'importBackup').mockResolvedValueOnce(undefined);
    const reload = vi.fn();
    wireBackupControls({ exportButton, importInput, confirmImport: () => true, reload });
    setFile('{"version":1,"children":[],"forms":[],"entries":[]}');

    importInput.dispatchEvent(new Event('change'));

    await waitFor(() => reload.mock.calls.length > 0);
    expect(importSpy).toHaveBeenCalledWith('{"version":1,"children":[],"forms":[],"entries":[]}', { canClear: expect.any(Function) });
  });
});

describe('mountApp 的 gate hook', () => {
  it('先跑 gate，gate 完成才進主畫面', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);

    let release;
    const gate = vi.fn((gateContainer, { onDone }) => {
      gateContainer.textContent = 'gate';
      release = onDone;
    });

    mountApp(container, { gate });
    await vi.waitFor(() => expect(gate).toHaveBeenCalled());
    expect(container.textContent).toBe('gate');

    release();
    await vi.waitFor(() => expect(container.textContent).not.toBe('gate'));
  });

  it('沒給 gate 時行為不變（離線版走這條路）', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mountApp(container);
    await vi.waitFor(() => expect(container.textContent).not.toBe(''));
  });
});

describe('標題列的首頁按鈕', () => {
  let homeButton;
  beforeEach(() => {
    localStorage.clear();
    homeButton = document.createElement('button');
    homeButton.id = 'home-button';
    document.body.appendChild(homeButton);
  });
  afterEach(() => homeButton.remove());

  it('還在登入選擇畫面（gate）時點首頁，不會跳過登入選擇', async () => {
    const container = document.createElement('div');
    mountApp(container, { gate: gateContainer => { gateContainer.textContent = 'gate'; } });

    homeButton.click();
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(container.textContent).toBe('gate');
  });

  it('同步衝突畫面顯示中點首頁不會離開（否則那次同步會永遠等不到答案）', async () => {
    const container = document.createElement('div');
    mountApp(container);
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    container.innerHTML = '<div class="conflict-view">conflict</div>';

    homeButton.click();
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(container.textContent).toBe('conflict');
  });

  it('進到主畫面後點首頁會回到主選單', async () => {
    const container = document.createElement('div');
    mountApp(container);
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    container.querySelector('[data-type="assessment"]').click();
    await waitFor(() => container.textContent.includes('幼兒列表'));

    homeButton.click();
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
  });
});

describe('離開不再提醒沒儲存；手機返回手勢', () => {
  beforeEach(async () => {
    // Apps mounted by earlier tests and never removed would answer the same popstate too.
    document.body.replaceChildren();
    await clearAllData();
    localStorage.clear();
  });
  afterEach(() => vi.restoreAllMocks());

  async function openChildList() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mountApp(container);
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    container.querySelector('[data-type="assessment"]').click();
    await waitFor(() => container.querySelector('[data-action="add-child"]'));
    return container;
  }

  it('打了字還沒存就按返回：不問，直接離開', async () => {
    const container = await openChildList();
    container.querySelector('[data-field="name"]').value = '打到一半';
    const confirmSpy = vi.spyOn(window, 'confirm');
    container.querySelector('[data-action="back"]').click();
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    expect(confirmSpy).not.toHaveBeenCalled();
    container.remove();
  });

  it('手機返回手勢：在一般畫面等於按「← 返回」，不會直接離開程式', async () => {
    const container = await openChildList();
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    container.remove();
  });

  it('手機返回手勢：有跳出的面板開著時，只關掉面板', async () => {
    const container = await openChildList();
    const dialog = document.createElement('dialog');
    let closed = false;
    dialog.close = () => { closed = true; dialog.removeAttribute('open'); };
    dialog.matches = selector => selector === ':modal' || HTMLElement.prototype.matches.call(dialog, selector); // jsdom has no showModal
    dialog.setAttribute('open', '');
    container.appendChild(dialog);

    window.dispatchEvent(new PopStateEvent('popstate'));
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(closed).toBe(true);
    expect(container.querySelector('[data-action="add-child"]')).not.toBeNull();
    container.remove();
  });

  it('手機返回手勢：開在頁面最外層的跳出視窗（匯出前的今天檢查）也只關掉視窗', async () => {
    const container = await openChildList();
    const dialog = document.createElement('dialog');
    let closed = false;
    dialog.close = () => { closed = true; dialog.removeAttribute('open'); };
    dialog.matches = selector => selector === ':modal' || HTMLElement.prototype.matches.call(dialog, selector);
    dialog.setAttribute('open', '');
    document.body.appendChild(dialog);

    window.dispatchEvent(new PopStateEvent('popstate'));
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(closed).toBe(true);
    expect(container.querySelector('[data-action="add-child"]')).not.toBeNull();
    dialog.remove();
    container.remove();
  });

  it('手機返回手勢：在主選單用掉那一步後，再點進畫面會補回來，下一次返回不會直接離開程式', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mountApp(container);
    await waitFor(() => container.textContent.includes('選擇要填寫的表'));
    const pushSpy = vi.spyOn(history, 'pushState');

    window.dispatchEvent(new PopStateEvent('popstate')); // home screen: nothing to go back to
    expect(pushSpy).not.toHaveBeenCalled();

    container.querySelector('[data-type="assessment"]').click();
    expect(pushSpy).toHaveBeenCalledTimes(1);
    container.querySelector('[data-type="assessment"]')?.click(); // further taps don't stack entries
    expect(pushSpy).toHaveBeenCalledTimes(1);
    container.remove();
  });
});
