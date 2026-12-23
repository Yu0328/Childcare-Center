import { captureDrafts, restoreDrafts } from './unsavedInput.js';
import { defaultDateInPeriod } from './periodFields.js';
import { getIndicatorsForTier, tierFormLabel, previousTier, getIndicator } from '../data/indicators.js';
import { addEntry, deleteEntry, listEntriesForForm, listFormsForChild, updateEntry, updateForm } from '../storage/db.js';
import { loadWord } from './loadWord.js';
import { toRocDate } from '../export/rocDate.js';
import { escapeHtml } from './escapeHtml.js';
import { headerButtonLabel } from './headerButtonLabel.js';
import { keepScroll } from './keepScroll.js';
import { nestedEntryFormDialog, wireNestedEntryForm, wireEditForm } from './formPopup.js';
import { wireRowClickEdit } from './rowClickEdit.js';
import { oneAtATime } from './oneAtATime.js';
import { logProblem } from './problemLog.js';

function statusRadios(id, { fieldAttr, idAttr, checkedStatus }) {
  return `
    <div class="entry-form__radio-group">
      <label class="entry-form__radio">
        <input type="radio" name="status-${escapeHtml(id)}" data-${fieldAttr}="status" data-${idAttr}="${escapeHtml(id)}" value="developed" ${checkedStatus === 'developed' ? 'checked' : ''}> <span class="entry-row__mark entry-row__mark--developed">○</span>已發展
      </label>
      <label class="entry-form__radio">
        <input type="radio" name="status-${escapeHtml(id)}" data-${fieldAttr}="status" data-${idAttr}="${escapeHtml(id)}" value="developing" ${checkedStatus === 'developing' ? 'checked' : ''}> <span class="entry-row__mark entry-row__mark--developing">△</span>發展中
      </label>
      <label class="entry-form__radio">
        <input type="radio" name="status-${escapeHtml(id)}" data-${fieldAttr}="status" data-${idAttr}="${escapeHtml(id)}" value="absent" ${checkedStatus === 'absent' ? 'checked' : ''}> 請假
      </label>
      <label class="entry-form__radio">
        <input type="radio" name="status-${escapeHtml(id)}" data-${fieldAttr}="status" data-${idAttr}="${escapeHtml(id)}" value="courseChanged" ${checkedStatus === 'courseChanged' ? 'checked' : ''}> 更換課程
      </label>
    </div>
  `;
}

const FLAGGED_STATUS_LABELS = { absent: '請假', courseChanged: '更換課程' };

// The flagged status label ("請假"/"更換課程") shows in the 說明 line only, not next to the date —
// a flagged date still renders as a plain (red-colored) date, so the label isn't duplicated
// between the date and whatever the teacher separately typed as the note. When the note is empty,
// or already IS exactly the label (a very common habit in 適性紀錄 — checking 請假 AND typing
// "請假" as the note, carried over verbatim by 彙整), the label alone is shown once rather than
// printing it twice.
function noteLineHtml(entry) {
  const flaggedLabel = FLAGGED_STATUS_LABELS[entry.status];
  if (!flaggedLabel) return escapeHtml(entry.note);
  const note = (entry.note ?? '').trim();
  if (!note || note === flaggedLabel) return escapeHtml(flaggedLabel);
  return `${escapeHtml(flaggedLabel)}　${escapeHtml(entry.note)}`;
}

// "2026-04-02" -> "115/04/02", with the year in its own span so the narrow five-column desktop
// layout can hide it (month/day only, same as the printed form) instead of wrapping mid-date.
function rocDateHtml(date) {
  const roc = toRocDate(date);
  const slash = roc.indexOf('/');
  if (slash < 0) return escapeHtml(roc);
  return `<span class="entry-row__year">${escapeHtml(roc.slice(0, slash + 1))}</span>${escapeHtml(roc.slice(slash + 1))}`;
}

function entryRow(entry) {
  const flaggedLabel = FLAGGED_STATUS_LABELS[entry.status];
  const mark = flaggedLabel ? '' : entry.status === 'developed' ? '○' : '△';
  const rowClass = entry.status === 'developed' ? ' entry-row--achieved' : flaggedLabel ? ' entry-row--flagged' : '';
  return `
    <li class="entry-row${rowClass}" data-click-edit data-entry="${escapeHtml(entry.id)}">
      <div class="entry-row__top">
        <span class="entry-row__date"><span class="entry-row__mark entry-row__mark--${escapeHtml(entry.status)}">${mark}</span>${rocDateHtml(entry.date)}</span>
        <div class="entry-row__actions">
          <button type="button" class="btn btn--edit btn--small" data-row-edit data-edit-entry="${escapeHtml(entry.id)}" aria-label="編輯觀察紀錄：${escapeHtml(entry.indicatorCode)} ${escapeHtml(entry.date)}">編輯</button>
          <button type="button" class="btn--delete-circle" data-delete-entry="${escapeHtml(entry.id)}" aria-label="刪除觀察紀錄：${escapeHtml(entry.indicatorCode)} ${escapeHtml(entry.date)}">×</button>
        </div>
      </div>
      <p class="entry-row__note">${noteLineHtml(entry)}</p>
      <div class="entry-form" data-entry-edit-form-for="${escapeHtml(entry.id)}" hidden>
        <label class="entry-form__field">日期 <input type="date" data-entry-edit-field="date" data-entry-id="${escapeHtml(entry.id)}" value="${escapeHtml(entry.date)}"></label>
        ${statusRadios(entry.id, { fieldAttr: 'entry-edit-field', idAttr: 'entry-id', checkedStatus: entry.status })}
        <textarea class="entry-form__note" data-entry-edit-field="note" data-entry-id="${escapeHtml(entry.id)}" placeholder="觀察敘述">${escapeHtml(entry.note)}</textarea>
        <div class="entry-form__actions">
          <button type="button" class="btn btn--primary btn--small" data-entry-edit-save-for="${escapeHtml(entry.id)}">儲存</button>
          <button type="button" class="btn btn--outline btn--small" data-entry-edit-cancel-for="${escapeHtml(entry.id)}">取消</button>
        </div>
        <p class="field-error" data-error></p>
      </div>
    </li>
  `;
}

function indicatorBlock(indicator, entries, period) {
  const addEntryFormHtml = `
    <div class="entry-form" data-entry-form-for="${escapeHtml(indicator.code)}">
      <label class="entry-form__field">日期 <input type="date" data-entry-field="date" data-indicator-code="${escapeHtml(indicator.code)}" value="${escapeHtml(defaultDateInPeriod(period))}"></label>
      ${statusRadios(indicator.code, { fieldAttr: 'entry-field', idAttr: 'indicator-code', checkedStatus: 'developed' })}
      <textarea class="entry-form__note" data-entry-field="note" data-indicator-code="${escapeHtml(indicator.code)}" placeholder="觀察敘述"></textarea>
      <div class="entry-form__actions">
        <button type="button" class="btn btn--primary btn--small" data-entry-save-for="${escapeHtml(indicator.code)}">儲存</button>
      </div>
      <p class="field-error" data-error></p>
    </div>
  `;
  return `
    <div class="indicator-block" data-indicator-code="${escapeHtml(indicator.code)}">
      <h4 class="indicator-block__title"><span class="indicator-block__code">${escapeHtml(indicator.code)}</span>${escapeHtml(indicator.description)}</h4>
      <ul class="entry-list">${entries.map(entryRow).join('')}</ul>
      <button type="button" class="btn btn--outline btn--small" data-add-entry-for="${escapeHtml(indicator.code)}">＋ 新增觀察紀錄</button>
      ${nestedEntryFormDialog(addEntryFormHtml)}
    </div>
  `;
}

// isLocal: this entry lives on THIS form (an unresolved-code entry left here by 彙整, or one the
// teacher added directly below) — editable/deletable from here. A previous-tier entry lives on a
// different form instead; edit/delete it there, not here. getIndicator returns undefined for an
// unresolved code — same activityName fallback as the Word export (see docxExport.js), so the
// original activity label isn't just missing on screen when the code doesn't resolve.
function remarkBlock(entry) {
  const indicator = getIndicator(entry.indicatorCode);
  const mark = FLAGGED_STATUS_LABELS[entry.status] ? '' : entry.status === 'developed' ? '○' : '△';
  return `
    <div class="indicator-block" data-indicator-code="${escapeHtml(entry.indicatorCode)}"${entry.isLocal ? ' data-click-edit' : ''}>
      <div class="entry-row__top">
        <h4 class="indicator-block__title"><span class="indicator-block__code">${escapeHtml(entry.indicatorCode)}</span>${escapeHtml(indicator?.description ?? entry.activityName ?? '')}</h4>
        ${
          entry.isLocal
            ? `<div class="entry-row__actions">
                <button type="button" class="btn btn--edit btn--small" data-row-edit data-edit-remark="${escapeHtml(entry.id)}" aria-label="編輯備註：${escapeHtml(entry.indicatorCode)} ${escapeHtml(entry.date)}">編輯</button>
                <button type="button" class="btn--delete-circle" data-delete-remark="${escapeHtml(entry.id)}" aria-label="刪除備註：${escapeHtml(entry.indicatorCode)} ${escapeHtml(entry.date)}">×</button>
              </div>`
            : ''
        }
      </div>
      <p class="entry-row__date"><span class="entry-row__mark entry-row__mark--${escapeHtml(entry.status)}">${mark}</span>${rocDateHtml(entry.date)}</p>
      <p class="entry-row__note">${noteLineHtml(entry)}</p>
      ${
        entry.isLocal
          ? `<div class="entry-form" data-remark-edit-form-for="${escapeHtml(entry.id)}" hidden>
              <label class="entry-form__field">標籤 <input type="text" data-remark-edit-field="code" data-remark-id="${escapeHtml(entry.id)}" value="${escapeHtml(entry.indicatorCode)}"></label>
              <label class="entry-form__field">活動名稱（找不到對應指標時顯示） <input type="text" data-remark-edit-field="activityName" data-remark-id="${escapeHtml(entry.id)}" value="${escapeHtml(entry.activityName ?? '')}"></label>
              <label class="entry-form__field">日期 <input type="date" data-remark-edit-field="date" data-remark-id="${escapeHtml(entry.id)}" value="${escapeHtml(entry.date)}"></label>
              ${statusRadios(`remark-edit-${entry.id}`, { fieldAttr: 'remark-edit-field', idAttr: 'remark-id', checkedStatus: entry.status })}
              <input type="text" class="entry-form__note" data-remark-edit-field="note" data-remark-id="${escapeHtml(entry.id)}" placeholder="備註內容" value="${escapeHtml(entry.note)}">
              <div class="entry-form__actions">
                <button type="button" class="btn btn--primary btn--small" data-remark-edit-save-for="${escapeHtml(entry.id)}">儲存</button>
                <button type="button" class="btn btn--outline btn--small" data-remark-edit-cancel-for="${escapeHtml(entry.id)}">取消</button>
              </div>
              <p class="field-error" data-error></p>
            </div>`
          : ''
      }
    </div>
  `;
}

// This child's still-developing (未完成) entries recorded against their previous tier's
// indicators — a child moving up a tier can still have open items from before, and they'd
// otherwise never show up on any form again once the new tier's form takes over.
async function previousTierDevelopingEntries(childId, tier) {
  const prevTier = previousTier(tier);
  if (!prevTier) return [];
  const forms = (await listFormsForChild(childId)).filter(f => f.tier === prevTier);
  const entriesPerForm = await Promise.all(forms.map(f => listEntriesForForm(f.id)));
  return entriesPerForm.flat().filter(entry => entry.status === 'developing');
}

// Every remark source combined: this child's still-developing entries from their previous tier's
// form (isLocal: false — edit/delete those at the source), plus any of THIS form's own entries
// whose indicator code doesn't match one of this tier's own indicators at all (isLocal: true) —
// either because 彙整 filed an unresolvable one here as-is (see aggregateCoursePlan.js), or
// because the teacher added it directly via the 備註 section's own "＋ 新增備註" form.
// A previous-tier entry this form also holds its own copy of (e.g. both forms were imported from
// Word, where this form's 備註 section carried it) is listed once, as the editable own copy. The
// year is left out of the match: Word only prints MM/DD, so the two imports can infer different
// years for the very same record.
function remarkMatchKey(entry) {
  return [entry.indicatorCode, String(entry.date ?? '').slice(5), entry.status, (entry.note ?? '').trim()].join('|');
}

async function remarkEntries(childId, tier, ownEntries, ownIndicatorCodes) {
  const ownOrphaned = ownEntries
    .filter(entry => !ownIndicatorCodes.has(entry.indicatorCode))
    .map(entry => ({ ...entry, isLocal: true }));
  const ownKeys = new Set(ownOrphaned.map(remarkMatchKey));
  const previousTierEntries = (await previousTierDevelopingEntries(childId, tier))
    .filter(entry => !ownKeys.has(remarkMatchKey(entry)))
    .map(entry => ({ ...entry, isLocal: false }));
  return [...previousTierEntries, ...ownOrphaned];
}

export async function renderFormEditorView(
  container,
  { child, form, onBack, confirmDelete = message => (typeof confirm === 'function' ? confirm(message) : false) }
) {
  // Opening the form for editing is "having seen it" — clears the 新 badge shown on
  // formListView.js's row for a form created via docx import. Mutating the passed-in `form`
  // (not just the DB) avoids repeating this write on every re-render this view does internally
  // (e.g. after adding/editing an entry, which re-invokes this function with the same `form`).
  if (form.isNew) {
    await updateForm(form.id, { isNew: false });
    form.isNew = false;
  }

  const indicators = getIndicatorsForTier(form.tier);
  const entries = await listEntriesForForm(form.id);
  const ownIndicatorCodes = new Set(indicators.map(i => i.code));
  const ownEntries = entries.filter(entry => ownIndicatorCodes.has(entry.indicatorCode));

  const entriesByIndicatorCode = {};
  for (const entry of ownEntries) {
    (entriesByIndicatorCode[entry.indicatorCode] ??= []).push(entry);
  }

  const domains = [...new Map(indicators.map(i => [i.domainName, i.domain])).entries()];
  const remarks = await remarkEntries(child.id, form.tier, entries, ownIndicatorCodes);

  // Preserve which domain cards the teacher has collapsed across this view's own re-renders
  // (every add/edit/delete rebuilds the whole thing). First render: everything open, same as
  // before this became collapsible. Same technique as developmentRecordTabView.js.
  const previousCards = [...container.querySelectorAll('.domain-card')];
  const hadPreviousRender = previousCards.length > 0;
  const previouslyOpen = new Set(previousCards.filter(el => el.open).map(el => el.dataset.domain || 'remark'));
  const isOpen = key => !hadPreviousRender || previouslyOpen.has(key);
  // Desktop shows one domain at a time via the tab bar (hidden on mobile, where the cards stack);
  // keep the teacher on the same tab across re-renders.
  const previousActive = container.querySelector('.domain-card--active');
  const activeKey = previousActive ? previousActive.dataset.domain || 'remark' : String(domains[0]?.[1]);
  const tabKeys = [...domains.map(([name, id]) => [name, String(id)]), ['備註', 'remark']];

  container.innerHTML = `
    <div class="page-header page-header--editor">
      <button type="button" class="btn btn--ghost" data-action="back">${headerButtonLabel('← 返回適性總表列表', '← 返回')}</button>
      <h2 class="page-header__title">${escapeHtml(child.name)}　${escapeHtml(form.tier)} 階段<span class="page-header__period">${escapeHtml(form.period)}</span></h2>
      <button type="button" class="btn btn--purple" data-action="export">${headerButtonLabel('匯出 Word', '匯出')}</button>
    </div>
    <p class="field-error field-error--center" data-error="export"></p>
    <div class="tabs tabs--domains" role="tablist">
      ${tabKeys
        .map(
          ([label, key]) =>
            `<button type="button" class="tabs__button${key === activeKey ? ' tabs__button--active' : ''}" data-domain-tab="${key}" role="tab">${escapeHtml(label)}</button>`
        )
        .join('')}
    </div>
    <div class="domain-grid domain-grid--tabbed">
      ${domains
        .map(
          ([domainName, domainId]) => `
            <details class="domain-card${String(domainId) === activeKey ? ' domain-card--active' : ''}" data-domain="${domainId}" ${isOpen(String(domainId)) || String(domainId) === activeKey ? 'open' : ''}>
              <summary class="domain-card__title">${escapeHtml(domainName)}</summary>
              <div class="domain-card__body">
                ${indicators
                  .filter(i => i.domainName === domainName)
                  .map(indicator => indicatorBlock(indicator, entriesByIndicatorCode[indicator.code] || [], form.period))
                  .join('')}
              </div>
            </details>
          `
        )
        .join('')}
      <details class="domain-card${activeKey === 'remark' ? ' domain-card--active' : ''}" data-remark-section ${isOpen('remark') || activeKey === 'remark' ? 'open' : ''}>
        <summary class="domain-card__title">備註</summary>
        <div class="domain-card__body">
          ${remarks.map(remarkBlock).join('')}
          <button type="button" class="btn btn--outline btn--small" data-action="add-remark">＋ 新增備註</button>
          <div class="entry-form" data-remark-form hidden>
            <label class="entry-form__field">標籤 <input type="text" data-remark-field="code" placeholder="例：Ⅳ-5-4 或自訂文字"></label>
            <label class="entry-form__field">活動名稱（找不到對應指標時顯示） <input type="text" data-remark-field="activityName" placeholder="例：我大大了"></label>
            <label class="entry-form__field">日期 <input type="date" data-remark-field="date"></label>
            ${statusRadios('remark', { fieldAttr: 'remark-field', idAttr: 'remark-id', checkedStatus: 'developed' })}
            <input type="text" class="entry-form__note" data-remark-field="note" placeholder="備註內容">
            <div class="entry-form__actions">
              <button type="button" class="btn btn--primary btn--small" data-action="save-remark">儲存</button>
            </div>
            <p class="field-error" data-error></p>
          </div>
        </div>
      </details>
    </div>
  `;

  // Every add/edit/delete below re-renders this whole (very tall, 5-column) view — keepScroll
  // holds the teacher's place instead of snapping back to the top after each save.
  // Several add/edit forms can be open at once on desktop; text typed into the others survives the
  // redraw (savedFrom: the button whose own form was just saved — that one starts fresh).
  const rerender = async savedFrom => {
    const drafts = captureDrafts(container, savedFrom?.closest('.entry-form, .panel-form') ?? null);
    await keepScroll(() => renderFormEditorView(container, { child, form, onBack, confirmDelete }));
    restoreDrafts(container, drafts);
  };

  container.querySelector('[data-action="back"]').addEventListener('click', onBack);
  wireRowClickEdit(container);

  for (const tab of container.querySelectorAll('[data-domain-tab]')) {
    tab.addEventListener('click', () => {
      const key = tab.dataset.domainTab;
      for (const other of container.querySelectorAll('[data-domain-tab]')) {
        other.classList.toggle('tabs__button--active', other === tab);
      }
      for (const card of container.querySelectorAll('.domain-grid--tabbed > .domain-card')) {
        const isActive = (card.dataset.domain || 'remark') === key;
        card.classList.toggle('domain-card--active', isActive);
        // The collapse toggle is hidden on desktop, so a card collapsed earlier must be reopened
        // here or its tab would show nothing.
        if (isActive) card.open = true;
      }
    });
  }

  container.querySelector('[data-action="export"]').addEventListener('click', oneAtATime(async () => {
    const errorEl = container.querySelector('[data-error="export"]');
    try {
      const freshEntries = await listEntriesForForm(form.id);
      const { generateDocxBlob, downloadDocx } = await loadWord();
      const blob = await generateDocxBlob({
        child, form, indicators,
        entries: freshEntries,
        previousTierEntries: await remarkEntries(child.id, form.tier, freshEntries, ownIndicatorCodes),
      });
      downloadDocx(blob, `${child.name}-${tierFormLabel(form.tier)}-${form.period}.docx`);
      if (errorEl) errorEl.textContent = '';
    } catch (err) {
      logProblem('總表：匯出', err);
      if (errorEl) errorEl.textContent = `匯出失敗，請再試一次（${err?.message || err}）`;
    }
  }));

  container.querySelector('[data-action="add-remark"]').addEventListener('click', () => {
    const remarkForm = container.querySelector('[data-remark-form]');
    remarkForm.hidden = !remarkForm.hidden;
  });

  container.querySelector('[data-action="save-remark"]').addEventListener('click', oneAtATime(async () => {
    const errorEl = container.querySelector('[data-remark-form] [data-error]');
    const code = container.querySelector('[data-remark-field="code"]').value;
    const activityName = container.querySelector('[data-remark-field="activityName"]').value;
    const date = container.querySelector('[data-remark-field="date"]').value;
    const radios = container.querySelectorAll('input[name="status-remark"]');
    const statusInput = Array.from(radios).find(r => r.checked);
    const status = statusInput ? statusInput.value : 'developed';
    const note = container.querySelector('[data-remark-field="note"]').value;
    try {
      await addEntry({ formId: form.id, indicatorCode: code, date, status, note, activityName: activityName || undefined });
      await rerender(container.querySelector('[data-action="save-remark"]'));
    } catch (err) {
      logProblem('總表：新增', err);
      if (errorEl) errorEl.textContent = '新增失敗，請再試一次';
    }
  }));

  for (const entry of remarks.filter(r => r.isLocal)) {
    container.querySelector(`[data-delete-remark="${entry.id}"]`).addEventListener('click', oneAtATime(async () => {
      if (!confirmDelete(`確定要刪除這筆備註嗎？此操作無法復原。`)) return;
      try {
        await deleteEntry(entry.id);
        await rerender();
      } catch (err) {
        logProblem('總表：刪除', err);
        const errorEl = container.querySelector('[data-remark-form] [data-error]');
        if (errorEl) errorEl.textContent = '刪除失敗，請再試一次';
      }
    }));

    wireEditForm(
      container.querySelector(`[data-edit-remark="${entry.id}"]`),
      container.querySelector(`[data-remark-edit-form-for="${entry.id}"]`),
      container.querySelector(`[data-remark-edit-cancel-for="${entry.id}"]`)
    );

    container.querySelector(`[data-remark-edit-save-for="${entry.id}"]`).addEventListener('click', oneAtATime(async () => {
      const code = container.querySelector(`[data-remark-edit-field="code"][data-remark-id="${entry.id}"]`).value;
      const activityName = container.querySelector(`[data-remark-edit-field="activityName"][data-remark-id="${entry.id}"]`).value;
      const date = container.querySelector(`[data-remark-edit-field="date"][data-remark-id="${entry.id}"]`).value;
      const radios = container.querySelectorAll(`input[name="status-remark-edit-${escapeHtml(entry.id)}"]`);
      const statusInput = Array.from(radios).find(r => r.checked);
      const status = statusInput ? statusInput.value : 'developed';
      const note = container.querySelector(`[data-remark-edit-field="note"][data-remark-id="${entry.id}"]`).value;
      try {
        await updateEntry(entry.id, { indicatorCode: code, date, status, note, activityName: activityName || undefined });
        await rerender(container.querySelector(`[data-remark-edit-save-for="${entry.id}"]`));
      } catch (err) {
        logProblem('總表：更新', err);
        const errorEl = container.querySelector(`[data-remark-edit-form-for="${entry.id}"] [data-error]`);
        if (errorEl) errorEl.textContent = '更新失敗，請再試一次';
      }
    }));
  }

  for (const indicator of indicators) {
    wireNestedEntryForm(
      container.querySelector(`[data-add-entry-for="${indicator.code}"]`),
      container.querySelector(`[data-entry-form-for="${indicator.code}"]`)
    );

    container.querySelector(`[data-entry-save-for="${indicator.code}"]`).addEventListener('click', oneAtATime(async () => {
      const date = container.querySelector(`[data-entry-field="date"][data-indicator-code="${indicator.code}"]`).value;
      const radios = container.querySelectorAll(`input[name="status-${escapeHtml(indicator.code)}"]`);
      const statusInput = Array.from(radios).find(r => r.checked);
      const status = statusInput ? statusInput.value : 'developed';
      const note = container.querySelector(`[data-entry-field="note"][data-indicator-code="${indicator.code}"]`).value;
      try {
        await addEntry({ formId: form.id, indicatorCode: indicator.code, date, status, note });
        await rerender(container.querySelector(`[data-entry-save-for="${indicator.code}"]`));
      } catch (err) {
        logProblem('總表：新增', err);
        const entryForm = container.querySelector(`[data-entry-form-for="${indicator.code}"]`);
        const errorEl = entryForm.querySelector('[data-error]');
        if (errorEl) errorEl.textContent = '新增失敗，請再試一次';
      }
    }));
  }

  // Only this tier's own entries got an indicator block rendered above — a remark (previous-tier,
  // or an unresolved-code entry left on this form by 彙整) has no delete/edit buttons to wire.
  for (const entry of ownEntries) {
    container.querySelector(`[data-delete-entry="${entry.id}"]`).addEventListener('click', oneAtATime(async () => {
      if (!confirmDelete(`確定要刪除「${entry.indicatorCode} ${entry.date}」這筆觀察紀錄嗎？此操作無法復原。`)) return;
      try {
        await deleteEntry(entry.id);
        await rerender();
      } catch (err) {
        logProblem('總表：刪除', err);
        const indicatorBlockEl = container.querySelector(`[data-indicator-code="${entry.indicatorCode}"]`);
        let errorEl = indicatorBlockEl.querySelector('[data-error="delete"]');
        if (!errorEl) {
          errorEl = document.createElement('p');
          errorEl.dataset.error = 'delete';
          errorEl.className = 'field-error';
          indicatorBlockEl.appendChild(errorEl);
        }
        errorEl.textContent = '刪除失敗，請再試一次';
      }
    }));

    wireEditForm(
      container.querySelector(`[data-edit-entry="${entry.id}"]`),
      container.querySelector(`[data-entry-edit-form-for="${entry.id}"]`),
      container.querySelector(`[data-entry-edit-cancel-for="${entry.id}"]`)
    );

    container.querySelector(`[data-entry-edit-save-for="${entry.id}"]`).addEventListener('click', oneAtATime(async () => {
      const date = container.querySelector(`[data-entry-edit-field="date"][data-entry-id="${entry.id}"]`).value;
      const radios = container.querySelectorAll(`input[name="status-${escapeHtml(entry.id)}"]`);
      const statusInput = Array.from(radios).find(r => r.checked);
      const status = statusInput ? statusInput.value : 'developed';
      const note = container.querySelector(`[data-entry-edit-field="note"][data-entry-id="${entry.id}"]`).value;
      try {
        await updateEntry(entry.id, { date, status, note });
        await rerender(container.querySelector(`[data-entry-edit-save-for="${entry.id}"]`));
      } catch (err) {
        logProblem('總表：更新', err);
        const errorEl = container.querySelector(`[data-entry-edit-form-for="${entry.id}"] [data-error]`);
        if (errorEl) errorEl.textContent = '更新失敗，請再試一次';
      }
    }));
  }
}
