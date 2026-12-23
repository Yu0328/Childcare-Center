import { renderChildListView } from './ui/childListView.js';
import { renderFormListView } from './ui/formListView.js';
import { renderFormEditorView } from './ui/formEditorView.js';
import { renderReportTypeSelectView } from './ui/reportTypeSelectView.js';
import { renderParentReportListView } from './ui/parentReportListView.js';
import { renderParentReportEditorView } from './ui/parentReportEditorView.js';
import { renderAggregateCoursePlanView } from './ui/aggregateCoursePlanView.js';
import { renderMonthlyPlanListView } from './ui/monthlyPlanListView.js';
import { renderMonthlyPlanEditorView } from './ui/monthlyPlanEditorView.js';
import { maybeShowMonthlyPlanNotice } from './ui/monthlyPlanNotice.js';
import { listMonthlyCoursePlans } from './storage/monthlyPlanDb.js';
import { renderHelpView } from './ui/helpView.js';
import { exportBackup, importBackup, importHugeBackupFile, HUGE_IMPORT_THRESHOLD_BYTES, ImportRefusedError } from './storage/backup.js';
import { downloadBlob } from './export/downloadBlob.js';
import { todayIsoDate } from './domain/ageTier.js';
import { oneAtATime } from './ui/oneAtATime.js';
import { logProblem, setAppVersion } from './ui/problemLog.js';

const RENDER_FAILED_MESSAGE = '載入失敗，請重新整理頁面';
const EXPORT_FAILED_MESSAGE = '匯出失敗，請再試一次';
const IMPORT_FAILED_MESSAGE = '匯入失敗，請再試一次';
const IMPORT_CONFIRM_MESSAGE = '匯入備份會清除目前所有資料，確定要繼續嗎？';

// The silent auto-update (src/pwa/updatePrompt.js) reloads only here: a reload always lands on
// the home screen, so nothing visible changes. Read off the screen itself via its own marker (the
// sign-in choice shares the .type-select-home styling but must not count: a reload there would cut
// off an open Google sign-in window), so the sync conflict screen and loading placeholder are
// "not home" too.
export function isAtHome(container) {
  return Boolean(container.querySelector(':scope > [data-screen="home"]'));
}

const logUncaught = event => logProblem('未處理的錯誤', event.reason ?? event.error);

export function mountApp(container, { gate, version = '' } = {}) {
  setAppVersion(version);
  // The same function each time, so mounting again doesn't listen twice.
  window.addEventListener('error', logUncaught);
  window.addEventListener('unhandledrejection', logUncaught);
  // Asks the browser not to evict this site's data when space runs low. A no is fine: nothing changes.
  navigator.storage?.persist?.().catch(() => {});

  function showRenderError(err) {
    logProblem('載入畫面', err);
    container.textContent = '';
    const message = document.createElement('p');
    message.dataset.error = 'render';
    message.className = 'field-error field-error--center';
    // See the export-failure handler below for why the raw error is appended rather than just
    // showing the generic message.
    message.textContent = `${RENDER_FAILED_MESSAGE}（${err?.message || err}）`;
    container.appendChild(message);
  }

  // Shows a delayed "載入中…" placeholder so a slow load (e.g. the child list fanning out over
  // every child's forms) doesn't leave the previous screen sitting there with no feedback. The
  // 180ms delay means a fast navigation — the common case — never flashes it.
  function runView(render) {
    const timer = setTimeout(() => {
      container.innerHTML = '<p class="view-loading" role="status">載入中…</p>';
    }, 180);
    const work = () =>
      render()
        .catch(showRenderError)
        .finally(() => clearTimeout(timer));
    // Cross-fade between screens where supported (Firefox falls back to the plain swap).
    // prefers-reduced-motion is honored via the ::view-transition rules in styles.css.
    if (document.startViewTransition) {
      // A fast follow-up navigation aborts this transition; its ready/finished promises then
      // reject — catch both so they don't surface as unhandled rejections.
      const transition = document.startViewTransition(work);
      transition.ready.catch(() => {});
      transition.finished.catch(() => {});
    } else {
      work();
    }
  }

  function showReportTypeSelect() {
    runView(() => renderReportTypeSelectView(container, {
      onSelectType: type => (type === 'monthly-plan' ? showMonthlyPlanList() : showChildList(type)),
      onManageChildren: showManageChildren,
      onShowHelp: showHelp,
    }));
  }

  // `gate` is only passed by the hosted build — that's where web-only features exist.
  function showHelp() {
    runView(() => renderHelpView(container, { onBack: showReportTypeSelect, hosted: Boolean(gate) }));
  }

  function showMonthlyPlanList() {
    runView(async () => {
      await renderMonthlyPlanListView(container, {
        onSelectPlan: plan => showMonthlyPlanEditor(plan),
        onBack: showReportTypeSelect,
      });
      // One-time 「月計畫的排課方式改了」 (2026-11), for anyone who already had a plan.
      maybeShowMonthlyPlanNotice({ hasPlans: (await listMonthlyCoursePlans()).length > 0 });
    });
  }

  function showMonthlyPlanEditor(plan) {
    runView(() => renderMonthlyPlanEditorView(container, { plan, onBack: showMonthlyPlanList }));
  }

  function showManageChildren() {
    runView(() => renderChildListView(container, { onBack: showReportTypeSelect, reportType: 'assessment' }));
  }

  function showChildList(reportType) {
    runView(() => renderChildListView(container, {
      onSelectChild: child => (reportType === 'parent-report' ? showParentReportList(child) : showFormList(child)),
      onBack: showReportTypeSelect,
      reportType,
    }));
  }

  function showFormList(child) {
    runView(() => renderFormListView(container, {
      child,
      onSelectForm: form => showFormEditor(child, form),
      onBack: () => showChildList('assessment'),
      onAggregate: () => showAggregateSelect(child),
    }));
  }

  function showAggregateSelect(child) {
    runView(() => renderAggregateCoursePlanView(container, {
      child,
      onCreated: form => showFormEditor(child, form),
      onBack: () => showFormList(child),
    }));
  }

  function showFormEditor(child, form) {
    runView(() => renderFormEditorView(container, { child, form, onBack: () => showFormList(child) }));
  }

  function showParentReportList(child) {
    runView(() => renderParentReportListView(container, {
      child,
      onSelectReport: report => showParentReportEditor(child, report),
      onBack: () => showChildList('parent-report'),
    }));
  }

  function showParentReportEditor(child, report) {
    runView(() => renderParentReportEditorView(container, { child, report, onBack: () => showParentReportList(child) }));
  }

  // Only live once the app proper has been entered: on the hosted build's sign-in choice screen
  // it would jump straight past it, and on the sync conflict screen it would strand the sync waiting on an answer that can never come.
  let entered = false;
  const homeButton = document.getElementById('home-button');
  if (homeButton) {
    homeButton.addEventListener('click', () => {
      if (!entered || container.querySelector('.conflict-view')) return;
      showReportTypeSelect();
    });
  }

  // A phone's back gesture used to leave the app altogether, since the app never adds browser
  // history. One extra history entry is kept at all times: the gesture uses it up, and is turned
  // into closing the open popup, or into the screen's own ← 返回 — then the entry is put back. On
  // the home screen (no ← 返回) it isn't, so the next back leaves — until the teacher taps into the
  // app again, which puts it back.
  container.addEventListener('click', () => armBackGesture(), true);
  let historyWired = false;
  let historyArmed = false;
  function armBackGesture() {
    if (!historyWired || historyArmed) return;
    historyArmed = true;
    history.pushState({ cform: true }, '');
  }
  function wireBackGesture() {
    if (historyWired || typeof history === 'undefined') return;
    historyWired = true;
    armBackGesture();
    window.addEventListener('popstate', () => {
      if (!container.isConnected) return;
      historyArmed = false;
      // Only a popup covering the screen — desktop shows the add form as an always-open,
      // non-modal <dialog open> panel, which must stay put. Searched page-wide: the 匯出 今天
      // check popup sits outside the app container.
      const isModal = dialog => { try { return dialog.matches(':modal'); } catch { return false; } };
      const openDialog = [...document.querySelectorAll('dialog[open]')].find(isModal);
      if (openDialog) {
        armBackGesture();
        openDialog.close();
        return;
      }
      const back = container.querySelector('[data-action="back"]');
      if (!back) return;
      armBackGesture();
      back.click();
    });
  }

  // The hosted build passes a `gate` so the sign-in choice screen can run before the app. Kept
  // as an injected hook rather than an import so the offline build's
  // bundle contains no login or sync code at all.
  function enter() {
    entered = true;
    wireBackGesture();
    showReportTypeSelect();
  }

  if (gate) gate(container, { onDone: enter });
  else enter();
}

// The hosted build re-wires the backup controls on every guest header repaint, so this document
// listener is added once and closes whichever 備份 menu is open rather than one captured menu.
let outsideClickWired = false;
function closeBackupMenusOnOutsideClick() {
  if (outsideClickWired) return;
  outsideClickWired = true;
  document.addEventListener('click', event => {
    for (const menu of document.querySelectorAll('details.backup-menu[open]')) {
      if (!menu.contains(event.target)) menu.open = false;
    }
  });
}

export function wireBackupControls({
  exportButton,
  importInput,
  messageContainer = exportButton.closest('header') || exportButton.parentNode,
  // In the hosted build, exportButton sits nested inside the guest-mode sync header rather than
  // directly under the actions row — target the header's actions row itself (always visible)
  // rather than exportButton's immediate parent, which the progress bar would otherwise be too
  // cramped/hidden inside.
  progressContainer = exportButton.closest('.app-header__actions') || exportButton.parentNode,
  confirmImport = message => (typeof confirm === 'function' ? confirm(message) : false),
  reload = () => window.location.reload(),
  // The hosted build refuses once this tab's database is no longer the guest's (another tab adopted it):
  // importing deletes the database first.
  canImport = () => true,
}) {
  const menu = exportButton.closest('details');
  if (menu) {
    exportButton.addEventListener('click', () => { menu.open = false; });
    importInput.addEventListener('change', () => { menu.open = false; });
    closeBackupMenusOnOutsideClick();
  }

  // Export and import controls can live in different DOM branches (e.g. the import input is
  // wrapped in its own <label>), so feedback always targets one shared container rather than
  // each control's own parent — otherwise a success on one control can clear the other's message.
  function showMessage(text) {
    let errorEl = messageContainer.querySelector('[data-error="backup"]');
    if (!text) {
      if (errorEl) errorEl.remove();
      return;
    }
    if (!errorEl) {
      errorEl = document.createElement('p');
      errorEl.dataset.error = 'backup';
      errorEl.className = 'field-error';
      messageContainer.appendChild(errorEl);
    }
    errorEl.textContent = text;
  }

  // Exporting can take a while once 點滴分享 photos pile up across children, so show a small
  // fill bar to the left of the export button (updated per-child by exportBackup's onProgress
  // callback) instead of leaving it looking unresponsive. A custom div pair rather than a
  // native <progress> — <progress>'s fill can't be given a smooth CSS transition consistently
  // across browsers, and per-child steps without one look like a jumpy snap rather than a glide.
  function showProgress(done, total) {
    let bar = progressContainer.querySelector('[data-progress="backup"]');
    if (!bar) {
      bar = document.createElement('div');
      bar.dataset.progress = 'backup';
      bar.className = 'backup-progress';
      bar.innerHTML = '<div class="backup-progress__fill"></div>';
      progressContainer.insertBefore(bar, progressContainer.firstChild);
    }
    const percent = total > 0 ? (done / total) * 100 : 100;
    bar.firstElementChild.style.width = `${percent}%`;
  }
  function hideProgress() {
    progressContainer.querySelector('[data-progress="backup"]')?.remove();
  }

  exportButton.addEventListener('click', oneAtATime(async () => {
    try {
      const parts = await exportBackup(showProgress);
      const blob = new Blob(parts, { type: 'application/json' });
      downloadBlob(blob, `${todayIsoDate()}_備份.json`);
      showMessage('');
    } catch (err) {
      logProblem('匯出備份', err);
      // The generic message alone gives no way to diagnose device-specific failures (e.g. Safari-only
      // bugs already found this way) — showing the actual error inline means the person hitting it can
      // just read/relay it instead of needing devtools access, which may not even be reachable on iOS.
      showMessage(`${EXPORT_FAILED_MESSAGE}（${err?.message || err}）`);
    } finally {
      hideProgress();
    }
  }));

  importInput.addEventListener('change', async () => {
    const file = importInput.files[0];
    if (!file) return;
    const REFUSED = '這台裝置的資料剛在其他分頁變更，請重新整理頁面後再匯入。';
    if (!canImport()) {
      importInput.value = '';
      showMessage(REFUSED);
      return;
    }

    // Importing wipes every existing record, so always ask first.
    if (!confirmImport(IMPORT_CONFIRM_MESSAGE)) {
      importInput.value = '';
      return;
    }

    try {
      // A file at/above the threshold can't be read via file.text() at all (same V8
      // string-length ceiling exportBackup() used to hit) — stream it instead.
      if (file.size >= HUGE_IMPORT_THRESHOLD_BYTES) {
        await importHugeBackupFile(file, { canClear: canImport });
      } else {
        const text = await file.text();
        // Asked again right before the wipe: another tab may have taken this database during the confirm.
        await importBackup(text, { canClear: canImport });
      }
      showMessage('');
    } catch (err) {
      logProblem('匯入備份', err);
      // Do not reload after a failed import: the store may be half-written and a reload
      // would hide that behind a fresh render.
      importInput.value = '';
      showMessage(err instanceof ImportRefusedError ? REFUSED : `${IMPORT_FAILED_MESSAGE}（${err?.message || err}）`);
      return;
    }

    reload();
  });

}
