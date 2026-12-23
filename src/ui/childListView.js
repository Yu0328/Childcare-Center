import { addChild, listChildren, deleteChild, listFormsForChild } from '../storage/db.js';
import { listParentReportsForChild } from '../storage/parentReportDb.js';
import { escapeHtml } from './escapeHtml.js';
import { headerButtonLabel } from './headerButtonLabel.js';
import { loadWord } from './loadWord.js';
import { renderImportPreviewView } from './importPreviewView.js';
import { renderParentReportImportPreviewView } from './parentReportImportPreviewView.js';
import { birthDateSelectsHtml, wireBirthDateSelects, parseBirthDateSelects } from './birthDateField.js';
import { processImportQueue } from './importQueue.js';
import { keepScroll } from './keepScroll.js';
import { calculateAgeInMonths, todayIsoDate } from '../domain/ageTier.js';
import { toRocDate } from '../export/rocDate.js';
import { wireScrollShade } from './scrollShade.js';
import { formPopupMarkup, wireFormPopup } from './formPopup.js';
import { oneAtATime } from './oneAtATime.js';
import { logProblem } from './problemLog.js';

export async function renderChildListView(
  container,
  { onSelectChild, confirmDelete = message => (typeof confirm === 'function' ? confirm(message) : false), onBack, reportType }
) {
  // Oldest first (earliest birthdate); a child with no birthdate sorts to the end.
  const children = (await listChildren()).sort((a, b) =>
    (a.birthDate || '9999-99-99').localeCompare(b.birthDate || '9999-99-99')
  );
  const today = todayIsoDate();
  const isParentReport = reportType === 'parent-report';
  // A child gets the 新 badge if any of their forms/reports for *this* screen's type (matching
  // whichever list the badge on that form/report itself would show) was created by docx import
  // and hasn't been opened yet — not a separate flag of its own, just an aggregate over children.
  const listForType = isParentReport ? listParentReportsForChild : listFormsForChild;
  const newChildIds = new Set(
    (
      await Promise.all(
        children.map(async child => ((await listForType(child.id)).some(item => item.isNew) ? child.id : null))
      )
    ).filter(id => id !== null)
  );

  container.innerHTML = `
    <div class="page-header page-header--editor">
      ${onBack ? `<button type="button" class="btn btn--ghost" data-action="back">${headerButtonLabel('← 返回選擇表單', '← 返回')}</button>` : ''}
      <h2 class="page-header__title">幼兒列表</h2>
      ${
        // The docx-import button only makes sense when picking a child to open a form/report.
        // In pure "管理幼兒" mode (no onSelectChild) it's just noise, so drop it.
        !onSelectChild
          ? ''
          : isParentReport
            ? `<button type="button" class="btn btn--purple" data-action="import-parent-report-docx">${headerButtonLabel('適性紀錄匯入', '匯入')}</button>
               <input type="file" accept=".docx" data-field="import-parent-report-file" multiple hidden>`
            : `<button type="button" class="btn btn--purple" data-action="import-docx">${headerButtonLabel('適性總表匯入', '匯入')}</button>
               <input type="file" accept=".docx" data-field="import-file" multiple hidden>`
      }
    </div>
    <p class="field-error field-error--center" data-error="import"></p>
    <div class="tab-layout">
      <div class="entry-list-wrap">
        <ul class="card-list card-list--rows">
          ${children
            .map(child => {
              const meta = child.birthDate
                ? `${escapeHtml(toRocDate(child.birthDate))}　·　${calculateAgeInMonths(child.birthDate, today)} 個月`
                : '未填出生日期';
              return `<li class="card-list__row">
                  <button type="button" class="card-list__item" data-child-id="${escapeHtml(child.id)}">
                    <span class="card-list__name">${escapeHtml(child.name)}${newChildIds.has(child.id) ? '<span class="new-badge">新</span>' : ''}</span>
                    <span class="card-list__meta">${meta}</span>
                  </button>
                  <button type="button" class="card-list__delete" data-delete-child="${escapeHtml(child.id)}" aria-label="刪除${escapeHtml(child.name)}">×</button>
                </li>`;
            })
            .join('') || '<li class="card-list__empty">目前還沒有幼兒資料，請在「新增幼兒」表單新增</li>'}
        </ul>
        <p class="field-error" data-error="delete"></p>
      </div>
      ${formPopupMarkup({
        formHtml: `
          <form class="panel-form" data-action="add-child">
            <h3 class="panel-form__title">新增幼兒</h3>
            <label class="panel-form__field">姓名 <input data-field="name" required></label>
            <label class="panel-form__field">
              出生日期
              ${birthDateSelectsHtml({ yearFieldName: 'birthDate-year', monthFieldName: 'birthDate-month', dayFieldName: 'birthDate-day' })}
            </label>
            <button type="submit" class="btn btn--primary">新增</button>
          </form>
        `,
        fabLabel: '新增幼兒',
      })}
    </div>
  `;

  wireScrollShade(container.querySelector('.card-list--rows'));
  wireFormPopup(container);

  if (onBack) {
    container.querySelector('[data-action="back"]').addEventListener('click', onBack);
  }

  wireBirthDateSelects(container, { yearFieldName: 'birthDate-year', monthFieldName: 'birthDate-month', dayFieldName: 'birthDate-day' });

  if (onSelectChild) {
    for (const child of children) {
      container.querySelector(`[data-child-id="${child.id}"]`).addEventListener('click', () => onSelectChild(child));
    }
  }

  for (const child of children) {
    container.querySelector(`[data-delete-child="${child.id}"]`).addEventListener('click', oneAtATime(async () => {
      if (!confirmDelete(`確定要刪除「${child.name}」的所有資料嗎？此操作無法復原。`)) return;
      try {
        await deleteChild(child.id);
        await keepScroll(() => renderChildListView(container, { onSelectChild, confirmDelete, onBack, reportType }));
      } catch (err) {
        logProblem('幼兒：刪除', err);
        container.querySelector('[data-error="delete"]').textContent = '刪除失敗，請再試一次';
      }
    }));
  }

  container.querySelector('[data-action="add-child"]').addEventListener('submit', oneAtATime(async event => {
    event.preventDefault();
    const name = container.querySelector('[data-field="name"]').value;
    const birthDate = parseBirthDateSelects(container, { yearFieldName: 'birthDate-year', monthFieldName: 'birthDate-month', dayFieldName: 'birthDate-day' });
    if (!birthDate) {
      const form = container.querySelector('[data-action="add-child"]');
      let errorEl = form.querySelector('[data-error]');
      if (!errorEl) {
        errorEl = document.createElement('p');
        errorEl.dataset.error = '';
        errorEl.className = 'field-error';
        form.insertAdjacentElement('afterbegin', errorEl);
      }
      errorEl.textContent = '請選擇完整的出生日期';
      return;
    }
    try {
      await addChild({ name, birthDate });
      await keepScroll(() => renderChildListView(container, { onSelectChild, confirmDelete, onBack, reportType }));
    } catch (err) {
      logProblem('幼兒：新增', err);
      const form = container.querySelector('[data-action="add-child"]');
      let errorEl = form.querySelector('[data-error]');
      if (!errorEl) {
        errorEl = document.createElement('p');
        errorEl.dataset.error = '';
        errorEl.className = 'field-error';
        form.insertAdjacentElement('afterbegin', errorEl);
      }
      errorEl.textContent = '新增失敗，請再試一次';
    }
  }));

  if (onSelectChild && isParentReport) {
    const fileInput = container.querySelector('[data-field="import-parent-report-file"]');
    container.querySelector('[data-action="import-parent-report-docx"]').addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', async () => {
      if (fileInput.files.length === 0) return;
      // backToList's re-render replaces this whole container's markup — including this very
      // fileInput element — with a fresh one, so there's no stale selection left to clear here.
      await processImportQueue(fileInput.files, {
        parseFn: async file => (await loadWord()).parseParentReportDocxImport(file),
        renderPreview: renderParentReportImportPreviewView,
        container,
        backToList: () => renderChildListView(container, { onSelectChild, confirmDelete, onBack, reportType }),
      });
    });
  } else if (onSelectChild) {
    const fileInput = container.querySelector('[data-field="import-file"]');
    container.querySelector('[data-action="import-docx"]').addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', async () => {
      if (fileInput.files.length === 0) return;
      await processImportQueue(fileInput.files, {
        parseFn: async file => (await loadWord()).parseDocxImport(file),
        renderPreview: renderImportPreviewView,
        container,
        backToList: () => renderChildListView(container, { onSelectChild, confirmDelete, onBack, reportType }),
      });
    });
  }
}
