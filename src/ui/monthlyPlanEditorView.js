import { showToast } from './toast.js';
import { getChild, listChildren } from '../storage/db.js';
import {
  listPlanSlotsForPlan, listPlanSlotItems, listChildItemOverridesForPlan,
  getOrCreatePlanSlot, addPlanSlotItem, updatePlanSlotItem, deletePlanSlotItem, setChildItemOverride,
  updateMonthlyCoursePlan, deleteChildItemOverridesForChild, deleteChildOnlyItemsForChild, itemsOnDay, listItemsOnDay,
  splitSharedItems,
} from '../storage/monthlyPlanDb.js';
import { childItemCounts, copyMonthlyPlan } from '../domain/copyMonthlyPlan.js';
import { renderCopyFromChildPanel } from './copyFromChildPanel.js';
import { buildMonthlyCalendar, weekIndexLabel } from '../domain/monthlyCalendar.js';
import { seedDefaultPlanSlots, PRESET_WEEKDAYS } from '../domain/monthlyCoursePlan.js';
import { parsePeriod } from './periodFields.js';
import { TIERS, getIndicatorsForTier, getIndicator, tierFormLabel } from '../data/indicators.js';
import { calculateAgeInMonths, suggestTier } from '../domain/ageTier.js';
import { escapeHtml } from './escapeHtml.js';
import { loadIndicatorProgress } from '../domain/indicatorProgress.js';
import { headerButtonLabel } from './headerButtonLabel.js';
import { isMobile, fabIconHtml, nestedEntryFormDialog, wireNestedEntryForm, wireFabDrag, lockBodyScroll, unlockBodyScroll, closeOnBackdropClick } from './formPopup.js';
import { loadWord } from './loadWord.js';
import { downloadBlob } from '../export/downloadBlob.js';
import { oneAtATime } from './oneAtATime.js';
import { discardInput } from './unsavedInput.js';
import { applyTapOrder, finalChildIds } from '../domain/childOrder.js';
import { logProblem } from './problemLog.js';

// Loads everything the render pass needs in one pass: the plan's still-existing children (a
// child deleted elsewhere after being added to this plan is silently skipped rather than
// crashing the render), every slot+items for every tier in play, and every override for the
// plan (grouped by "childId:itemId" for O(1) lookup while rendering cells).
async function loadEditorData(plan) {
  // Belt-and-suspenders: childIds should never contain a falsy id (deleteChild in db.js cascades
  // to plans, and backup.js's import filters dead references), but a null/undefined id reaching
  // getChild() would throw synchronously (IndexedDB's store.get(null) raises a DataError) and take
  // down the whole render, so it's dropped here too rather than trusted from upstream.
  const validChildIds = plan.childIds.filter(Boolean);
  const childResults = await Promise.all(validChildIds.map(id => getChild(id)));
  const children = childResults.filter(Boolean);

  // Plans from before 2026-11 may still hold tier-shared items; each child gets their own copy.
  await splitSharedItems(plan, children);

  const slots = await listPlanSlotsForPlan(plan.id);
  const itemsBySlotId = {};
  for (const slot of slots) {
    itemsBySlotId[slot.id] = await listPlanSlotItems(slot.id);
  }

  const overrides = await listChildItemOverridesForPlan(plan.id);
  const overrideByKey = new Map(overrides.map(o => [`${o.childId}:${o.itemId}`, o]));

  const { year, month } = parsePeriod(plan.period);
  const weeks = buildMonthlyCalendar(year + 1911, month);

  // Read once per open: nothing on this screen changes a 總表 or 適性紀錄.
  const progress = await loadIndicatorProgress(children.map(c => c.id));

  return { children, slots, itemsBySlotId, overrideByKey, weeks, progress };
}

// 指標 picker marks (see indicatorProgress.js). A native <select> can't draw a coloured dot on a
// phone (option styling is ignored) and an emoji dot is a 3D blob on Windows, so only the dropdown
// is drawn: the closed field is still the real <select> (so it looks exactly like every other
// select), with a see-through button over it that opens the drawn list instead of the native one.
// The <select> still holds the value — the rest of the form, and its tests, read and set it as before.
const PROGRESS_MARKS = [
  ['achieved', '已達成'],
  ['developing', '未達成'],
  ['none', '還沒做過'],
];
const progressDotHtml = state => `<span class="progress-dot progress-dot--${state}"></span>`;
const progressLabelHtml = (state, label) => `${progressDotHtml(state)}${label}`;
const PROGRESS_LEGEND = PROGRESS_MARKS.map(([state, label]) => `<span>${progressLabelHtml(state, label)}</span>`).join('');
const NO_INDICATOR_LABEL = '（不選指標，純活動）';

function itemHtml(item, override) {
  const classes = ['monthly-calendar__item'];
  if (override?.notAchieved) classes.push('monthly-calendar__item--not-achieved');
  if (override?.replaced) classes.push('monthly-calendar__item--replaced');

  const label = item.indicatorCode
    ? item.activityName
      ? `${escapeHtml(item.indicatorCode)}【${escapeHtml(item.activityName)}】${escapeHtml(item.indicatorText || '')}`
      : `${escapeHtml(item.indicatorCode)}${escapeHtml(item.indicatorText || '')}`
    : escapeHtml(item.activityName);

  // Same default as the Word export: a struck-out item with nothing typed reads 請假.
  const replacementHtml = override?.replaced
    ? `<span class="monthly-calendar__replacement">${escapeHtml(override.replacementText || '請假')}</span>`
    : '';

  return `<div class="${classes.join(' ')}" data-item-id="${escapeHtml(item.id)}">${label}${replacementHtml}</div>`;
}

function dayCellHtml(child, tier, week, day, data) {
  const items = itemsOnDay(data.slots, data.itemsBySlotId, { tier, weekIndex: week.weekIndex, weekday: day.weekday, childId: child.id });
  const itemsHtml = items
    .map(item => itemHtml(item, data.overrideByKey.get(`${child.id}:${item.id}`)))
    .join('');

  return `
    <button
      type="button"
      class="monthly-calendar__day${PRESET_WEEKDAYS.has(day.weekday) ? ' monthly-calendar__day--preset' : ''}"
      data-child-id="${escapeHtml(child.id)}"
      data-tier="${escapeHtml(tier)}"
      data-week-index="${week.weekIndex}"
      data-weekday="${day.weekday}"
    >
      <span class="monthly-calendar__date">${escapeHtml(day.dateLabel)}</span>
      ${itemsHtml}
    </button>
  `;
}

function childCalendarHtml(child, tier, data, hidden) {
  const ageMonths = calculateAgeInMonths(child.birthDate, `${data.weeks[0].days[0].isoDate}`);
  return `
    <section class="monthly-calendar" data-child-id="${escapeHtml(child.id)}" ${hidden ? 'hidden' : ''}>
      <h3 class="monthly-calendar__title">${escapeHtml(child.name)}　${ageMonths}M　${escapeHtml(tierFormLabel(tier))}</h3>
      <div class="monthly-calendar__weeks">
        ${data.weeks
          .map(
            week => `
              <div class="monthly-calendar__week">
                <div class="monthly-calendar__week-range">第${weekIndexLabel(week.weekIndex)}週　${escapeHtml(week.dateRange)}</div>
                <div class="monthly-calendar__days">
                  ${week.days.map(day => dayCellHtml(child, tier, week, day, data)).join('')}
                </div>
              </div>
            `
          )
          .join('')}
      </div>
    </section>
  `;
}

// One child's calendar at a time (every child's month stacked was far too long a page on phones);
// remembered per plan so a re-render (e.g. after 管理幼兒) stays on the same child.
const activeChildByPlan = new Map();

// Below this width a side-by-side edit panel squeezes the 5-column calendar down to 3-4 characters
// per line, so the panel becomes a popup instead (same as phones) and the calendar keeps the full
// width. Must match the 1280px breakpoint in styles.css's monthly-plan section.
const PANEL_POPUP_QUERY = '(max-width: 1279px)';
const IDLE_PANEL_HINT = '點選左側日期格子開始規劃';

// The child picker. On a phone the names fold behind a single 「name ▾」 button (styles.css), so a
// class of many children still takes one line until it's opened.
function planToolbarHtml(children, activeId) {
  if (children.length < 2) return '';
  const activeName = children.find(c => c.id === activeId)?.name ?? '';
  return `
    <div class="monthly-plan-toolbar">
      <button type="button" class="child-switch__current" data-child-switch-toggle aria-expanded="false">
        <span data-child-switch-current>${escapeHtml(activeName)}</span> ▾
      </button>
      <div class="child-switch" role="group" aria-label="選擇幼兒">
        ${children
          .map(c => `<button type="button" class="child-switch__button" data-switch-child="${escapeHtml(c.id)}" aria-pressed="${c.id === activeId}">${escapeHtml(c.name)}</button>`)
          .join('')}
      </div>
    </div>
  `;
}

function copyConfirmMessage(targetName, sourceName, currentCount, sourceCount) {
  return currentCount > 0
    ? `${targetName}目前的 ${currentCount} 筆會換成${sourceName}的 ${sourceCount} 筆，未達成、請假的勾選不會複製。\n確定要套用嗎？`
    : `要把${sourceName}的 ${sourceCount} 筆套用給${targetName}嗎？`;
}

export async function renderMonthlyPlanEditorView(
  container,
  { plan, onBack, confirmDelete = message => (typeof confirm === 'function' ? confirm(message) : false), confirmCopy }
) {
  // See formEditorView.js's identical guard: opening the plan clears the 新 badge shown on
  // monthlyPlanListView.js's row, and mutating `plan` (not just the DB) prevents repeating this
  // write on every re-render this view does internally (same `plan` reference each time).
  if (plan.isNew) {
    await updateMonthlyCoursePlan(plan.id, { isNew: false });
    plan.isNew = false;
  }

  const data = await loadEditorData(plan);
  let selected = null; // { child, tier, week, day }
  // The 指標 list reopens where the last pick was (not at the top) after 新增 or on another day.
  let lastPickedIndicator = '';
  const remembered = activeChildByPlan.get(plan.id);
  const activeChildId = data.children.some(c => c.id === remembered) ? remembered : data.children[0]?.id;
  const showOneChild = data.children.length > 1;
  const panelAsPopup = typeof matchMedia === 'function' && matchMedia(PANEL_POPUP_QUERY).matches;
  const allChildren = await listChildren();

  container.innerHTML = `
    <div class="page-header page-header--editor">
      <button type="button" class="btn btn--ghost" data-action="back">${headerButtonLabel('← 返回課程月計畫列表', '← 返回')}</button>
      <h2 class="page-header__title">${escapeHtml(plan.period)} 課程月計畫</h2>
      <div class="page-header__actions">
        <button type="button" class="btn btn--purple" data-action="copy-monthly-plan">${headerButtonLabel('套用其他幼兒月計畫', '套用')}</button>
        <button type="button" class="btn btn--purple" data-action="manage-children">${headerButtonLabel('管理幼兒', '管理')}</button>
        <button type="button" class="btn btn--purple" data-action="export-docx">${headerButtonLabel('匯出 Word', '匯出')}</button>
      </div>
    </div>
    <p class="field-error field-error--center" data-error="export"></p>
    <div data-copy-plan-host></div>
    ${planToolbarHtml(data.children, activeChildId)}
    <div class="tab-layout">
      <div class="monthly-calendar-list">
        ${data.children.map(child => childCalendarHtml(child, plan.childTiers[child.id], data, showOneChild && child.id !== activeChildId)).join('')}
      </div>
      <div class="monthly-plan-side">
        ${nestedEntryFormDialog(`
        <form class="panel-form" data-manage-children-form>
          <div data-manage-children-pick>
          <h3 class="panel-form__title">選擇本月計畫涵蓋的幼兒</h3>
          <fieldset class="panel-form__field">
            <legend class="child-order__legend">幼兒 <button type="button" class="btn btn--small child-order__sort-button" data-action="sort-children">⇅ 排順序</button></legend>
            <div class="panel-form__checkbox-list">
              ${allChildren
                .map(
                  c =>
                    `<label class="panel-form__checkbox">
                      <input type="checkbox" data-manage-child-checkbox="${escapeHtml(c.id)}" ${plan.childIds.includes(c.id) ? 'checked' : ''}> ${escapeHtml(c.name)}
                    </label>`
                )
                .join('')}
            </div>
          </fieldset>
          <div class="entry-form__actions">
            <button type="button" class="btn btn--primary btn--small" data-action="save-children">儲存</button>
            <button type="button" class="btn btn--outline btn--small" data-action="cancel-manage-children">取消</button>
          </div>
          <p class="field-error" data-error="manage-children"></p>
          </div>
          <div data-sort-children hidden>
            <h3 class="panel-form__title">排順序</h3>
            <p class="child-order__hint">依序點選幼兒</p>
            <div class="child-order__list" data-sort-list></div>
            <div class="entry-form__actions">
              <button type="button" class="btn btn--primary btn--small" data-action="sort-done">完成</button>
              <button type="button" class="btn btn--outline btn--small" data-action="sort-cancel">取消</button>
            </div>
          </div>
        </form>
        `, panelAsPopup)}
        ${nestedEntryFormDialog(`
        <div class="panel-form" data-panel>
          <h3 class="panel-form__title" data-panel-header>${IDLE_PANEL_HINT}</h3>
          <div data-panel-items></div>
        </div>
        `, panelAsPopup)}
      </div>
    </div>
    ${isMobile() ? `<button type="button" class="fab" data-action="open-panel-popup" hidden aria-label="編輯這天的計畫">${fabIconHtml()}</button>` : ''}
  `;

  container.querySelector('[data-action="back"]').addEventListener('click', onBack);

  let currentChildId = activeChildId;
  const currentChild = () => data.children.find(c => c.id === currentChildId);

  // Phone only (styles.css): the folded name list.
  function setNamesOpen(open) {
    const toolbar = container.querySelector('.monthly-plan-toolbar');
    toolbar?.classList.toggle('monthly-plan-toolbar--open', open);
    container.querySelector('[data-child-switch-toggle]')?.setAttribute('aria-expanded', String(open));
  }

  container.querySelector('[data-child-switch-toggle]')?.addEventListener('click', () => {
    setNamesOpen(!container.querySelector('.monthly-plan-toolbar').classList.contains('monthly-plan-toolbar--open'));
  });

  container.querySelectorAll('[data-switch-child]').forEach(button => {
    button.addEventListener('click', () => {
      const tapped = data.children.find(c => String(c.id) === button.dataset.switchChild); // dataset is a string, ids may be numbers
      currentChildId = tapped.id;
      activeChildByPlan.set(plan.id, tapped.id);
      setNamesOpen(false);
      container.querySelector('[data-child-switch-current]').textContent = tapped.name;
      container.querySelectorAll('[data-switch-child]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
      container.querySelectorAll('.monthly-calendar').forEach(section => { section.hidden = section.dataset.childId !== button.dataset.switchChild; });
      // The open cell belongs to the previous child — drop it so the panel (and the FAB) can't
      // keep editing that child's items while another child's calendar is on screen.
      selected = null;
      container.querySelectorAll('.monthly-calendar__day--selected').forEach(el => el.classList.remove('monthly-calendar__day--selected'));
      container.querySelector('[data-panel-header]').textContent = IDLE_PANEL_HINT;
      renderPanelItems();
      updateFabVisibility();
      renderCopyPanel();
    });
  });

  // 套用其他幼兒月計畫: replaces the shown child's whole month with a copy of another child's.
  function renderCopyPanel() {
    const target = currentChild();
    if (!target) return;
    const counts = childItemCounts(plan, data.slots, data.itemsBySlotId);
    const sources = data.children.filter(c => c.id !== target.id && counts.get(c.id) > 0);
    // Redrawn whenever counts or the shown child change; a fresh button drops the last wiring.
    const oldTrigger = container.querySelector('[data-action="copy-monthly-plan"]');
    const trigger = oldTrigger.cloneNode(true);
    oldTrigger.replaceWith(trigger);
    renderCopyFromChildPanel(container.querySelector('[data-copy-plan-host]'), {
      trigger,
      title: '套用其他幼兒月計畫',
      emptyText: '這份月計畫裡沒有其他已排課的幼兒。',
      sources: sources.map(c => ({ id: c.id, label: `${c.name}（${counts.get(c.id)} 筆）` })),
      confirmMessage: async id => {
        const source = data.children.find(c => c.id === id);
        return copyConfirmMessage(target.name, source.name, counts.get(target.id), counts.get(id));
      },
      copy: id => copyMonthlyPlan({ plan, targetChildId: target.id, sourceChildId: id }),
      onChange: () => renderMonthlyPlanEditorView(container, { plan, onBack, confirmDelete, confirmCopy }),
      confirmCopy,
    });
  }
  renderCopyPanel();

  const manageChildrenForm = container.querySelector('[data-manage-children-form]');

  wireNestedEntryForm(container.querySelector('[data-action="manage-children"]'), manageChildrenForm);

  // 排順序: the order 儲存 will write; changed only by 完成 in the sort view (see childOrder.js).
  let childOrder = [...plan.childIds];
  let tapped = [];
  const pickView = manageChildrenForm.querySelector('[data-manage-children-pick]');
  const sortView = manageChildrenForm.querySelector('[data-sort-children]');
  const checkedChildIds = () =>
    allChildren.filter(c => manageChildrenForm.querySelector(`[data-manage-child-checkbox="${c.id}"]`)?.checked).map(c => c.id);
  const showSortView = show => {
    pickView.hidden = show;
    sortView.hidden = !show;
  };
  const renderSortList = () => {
    const nameById = new Map(allChildren.map(c => [c.id, c.name]));
    // Tapped children move to the top, so the list always reads as the order 完成 will give.
    sortView.querySelector('[data-sort-list]').innerHTML = applyTapOrder(finalChildIds(childOrder, checkedChildIds()), tapped)
      .map(id => {
        const n = tapped.indexOf(id) + 1;
        return `<button type="button" class="child-order__item" data-sort-child="${escapeHtml(id)}" aria-pressed="${n > 0}">
          <span class="child-order__number" data-sort-number>${n > 0 ? n : ''}</span>${escapeHtml(nameById.get(id) ?? '')}
        </button>`;
      })
      .join('');
  };

  manageChildrenForm.querySelector('[data-action="sort-children"]').addEventListener('click', () => {
    tapped = [];
    renderSortList();
    showSortView(true);
  });
  sortView.querySelector('[data-sort-list]').addEventListener('click', event => {
    const button = event.target.closest('[data-sort-child]');
    if (!button) return;
    const id = allChildren.find(c => String(c.id) === button.dataset.sortChild)?.id;
    tapped = tapped.includes(id) ? tapped.filter(t => t !== id) : [...tapped, id];
    renderSortList();
  });
  sortView.querySelector('[data-action="sort-done"]').addEventListener('click', () => {
    childOrder = applyTapOrder(finalChildIds(childOrder, checkedChildIds()), tapped);
    showSortView(false);
  });
  sortView.querySelector('[data-action="sort-cancel"]').addEventListener('click', () => showSortView(false));
  // A popup closed by ×, Esc or a backdrop tap reopens on the checkbox view with the saved order:
  // the checkbox view shows no numbers, so a kept-but-unsaved order would be saved unseen.
  container.querySelector('[data-action="manage-children"]').addEventListener('click', () => {
    childOrder = [...plan.childIds];
    showSortView(false);
  });

  container.querySelector('[data-action="cancel-manage-children"]').addEventListener('click', () => {
    childOrder = [...plan.childIds];
    showSortView(false);
    discardInput(manageChildrenForm);
    const dialog = manageChildrenForm.closest('dialog.form-popup');
    if (dialog) dialog.close();
    else manageChildrenForm.hidden = true;
  });

  // The always-visible desktop panel must never be hidden by default (unlike a nested add-form),
  // so this is wired by hand instead of via wireNestedEntryForm — its desktop fallback assumes
  // hide-until-clicked, which is wrong here.
  const panelDialog = container.querySelector('[data-panel]').closest('dialog.form-popup');
  if (panelDialog) {
    unlockBodyScroll(); // see formPopup.js's wireFormPopup — a fresh render's dialog starts closed
    panelDialog.querySelector('[data-action="close-form-popup"]').addEventListener('click', () => panelDialog.close());
    closeOnBackdropClick(panelDialog);
    panelDialog.addEventListener('close', unlockBodyScroll);
  }

  function openPanelPopup() {
    panelDialog?.showModal();
    if (panelDialog) lockBodyScroll();
  }

  function updateFabVisibility() {
    const fab = container.querySelector('[data-action="open-panel-popup"]');
    if (fab) fab.hidden = !selected;
  }

  const panelFab = container.querySelector('[data-action="open-panel-popup"]');
  if (panelFab) {
    wireFabDrag(panelFab);
    panelFab.addEventListener('click', () => openPanelPopup());
  }

  // Native `dblclick` is unreliable for a double-tap gesture on real mobile browsers (its timing
  // window is tighter and less consistent than what a finger tap actually produces), so double-tap
  // is detected by hand here: two clicks on the same cell within DOUBLE_TAP_WINDOW_MS count as one.
  const DOUBLE_TAP_WINDOW_MS = 500;
  let lastTapKey = null;
  let lastTapTime = 0;

  function handleCellTap(child, tier, week, day) {
    const key = `${child.id}:${week.weekIndex}:${day.weekday}`;
    const now = Date.now();
    const isDoubleTap = key === lastTapKey && now - lastTapTime < DOUBLE_TAP_WINDOW_MS;
    lastTapKey = isDoubleTap ? null : key;
    lastTapTime = now;
    // Phones keep double-tap (a single tap there is often just scrolling past); mid-size screens
    // have no FAB, so a single click opens the popup directly.
    selectCell(child, tier, week, day).then(() => {
      if (isDoubleTap || !isMobile()) openPanelPopup();
    });
  }

  container.querySelector('[data-action="export-docx"]').addEventListener('click', oneAtATime(async () => {
    const errorEl = container.querySelector('[data-error="export"]');
    try {
      const { generateMonthlyPlanDocxBlob } = await loadWord();
      const blob = await generateMonthlyPlanDocxBlob({
        plan, children: data.children, slots: data.slots, itemsBySlotId: data.itemsBySlotId,
        overrides: [...data.overrideByKey.values()],
      });
      downloadBlob(blob, `${plan.period}課程月計畫.docx`);
      if (errorEl) errorEl.textContent = '';
    } catch (err) {
      logProblem('月計畫：匯出', err);
      if (errorEl) errorEl.textContent = `匯出失敗，請再試一次（${err?.message || err}）`;
    }
  }));

  container.querySelector('[data-action="save-children"]').addEventListener('click', oneAtATime(async () => {
    try {
      const allChildren = await listChildren();
      const newChildIds = finalChildIds(
        childOrder,
        allChildren.filter(c => container.querySelector(`[data-manage-child-checkbox="${c.id}"]`)?.checked).map(c => c.id)
      );
      const removedChildIds = plan.childIds.filter(id => !newChildIds.includes(id));

      const { year, month } = parsePeriod(plan.period);
      const asOfDate = `${year + 1911}-${String(month).padStart(2, '0')}-01`;
      const newChildTiers = { ...plan.childTiers };
      for (const childId of newChildIds) {
        if (newChildTiers[childId]) continue;
        const child = allChildren.find(c => c.id === childId);
        newChildTiers[childId] = suggestTier(child.birthDate, asOfDate);
      }
      for (const childId of removedChildIds) {
        delete newChildTiers[childId];
      }

      const updatedPlan = await updateMonthlyCoursePlan(plan.id, { childIds: newChildIds, childTiers: newChildTiers });

      const weeks = buildMonthlyCalendar(year + 1911, month);
      // Only the newcomers: a child already here may have deleted a preset day on purpose.
      const addedIds = newChildIds.filter(id => !plan.childIds.includes(id));
      await seedDefaultPlanSlots({ plan: { ...updatedPlan, childIds: addedIds }, weeks });

      for (const childId of removedChildIds) {
        await deleteChildItemOverridesForChild(plan.id, childId);
        await deleteChildOnlyItemsForChild(plan.id, childId);
      }

      await renderMonthlyPlanEditorView(container, { plan: updatedPlan, onBack });
    } catch (err) {
      logProblem('月計畫：更新', err);
      container.querySelector('[data-error="manage-children"]').textContent = '更新失敗，請再試一次';
    }
  }));

  // Reselecting the cell already open (via the FAB reopening it, or a repeated double-tap) skips
  // the panel re-render, so any unsaved typed input in the add-item form survives — only a genuine
  // change of cell should wipe it.
  async function selectCell(child, tier, week, day) {
    const sameAsSelected =
      selected && selected.child.id === child.id && selected.tier === tier &&
      selected.week.weekIndex === week.weekIndex && selected.day.weekday === day.weekday;
    // Kept as the same object on a reselect, so a load still in flight for it isn't taken as stale.
    if (!sameAsSelected) selected = { child, tier, week, day };
    container.querySelectorAll('.monthly-calendar__day--selected').forEach(el => el.classList.remove('monthly-calendar__day--selected'));
    container.querySelector(
      `.monthly-calendar__day[data-child-id="${child.id}"][data-week-index="${week.weekIndex}"][data-weekday="${day.weekday}"]`
    ).classList.add('monthly-calendar__day--selected');
    container.querySelector('[data-panel-header]').textContent = `${child.name}　第${weekIndexLabel(week.weekIndex)}週　${day.dateLabel}`;
    if (!sameAsSelected) await renderPanelItems();
    updateFabVisibility();
  }

  function indicatorGroups(tier) {
    const byDomain = new Map();
    for (const indicator of getIndicatorsForTier(tier)) {
      if (!byDomain.has(indicator.domainName)) byDomain.set(indicator.domainName, []);
      byDomain.get(indicator.domainName).push(indicator);
    }
    return [...byDomain.entries()];
  }

  function indicatorOptionsHtml(tier) {
    return (
      `<option value="">${NO_INDICATOR_LABEL}</option>` +
      indicatorGroups(tier)
        .map(([, group]) => group.map(i => `<option value="${escapeHtml(i.code)}">${escapeHtml(i.code)} ${escapeHtml(i.description)}</option>`).join(''))
        .join('')
    );
  }

  function indicatorRowHtml(code, text, state) {
    return `<button type="button" class="indicator-picker__option indicator-picker__option--${state || 'plain'}" role="option" data-pick-indicator="${escapeHtml(code)}">${state ? progressDotHtml(state) : ''}<span>${text}</span></button>`;
  }

  function indicatorListHtml(tier, childProgress) {
    return (
      indicatorRowHtml('', NO_INDICATOR_LABEL, '') +
      indicatorGroups(tier)
        .map(
          ([domainName, group]) =>
            `<div class="indicator-picker__group">${escapeHtml(domainName)}</div>` +
            group.map(i => indicatorRowHtml(i.code, `${escapeHtml(i.code)} ${escapeHtml(i.description)}`, childProgress.get(i.code) || 'none')).join('')
        )
        .join('')
    );
  }


  // Read-only summary by default (code badge + activity + description, corner 編輯/× actions —
  // same card pattern as courseplanTabView.js's entryCard) with the actual editable fields tucked
  // into a hidden form revealed by 編輯, rather than always-open inputs: keeps the panel from
  // reading as a wall of unlabeled boxes when nothing is being edited, and gives the delete button
  // a fixed, low-key spot instead of wrapping onto its own line.
  function panelItemRowHtml(item, override) {
    const summaryText = item.indicatorCode
      ? item.activityName
        ? `【${escapeHtml(item.activityName)}】${escapeHtml(item.indicatorText || '')}`
        : escapeHtml(item.indicatorText || '')
      : escapeHtml(item.activityName);

    return `
      <div class="indicator-block" data-panel-item="${escapeHtml(item.id)}">
        <h4 class="indicator-block__title">
          ${item.indicatorCode ? `<span class="indicator-block__code">${escapeHtml(item.indicatorCode)}</span>` : ''}
          ${summaryText}
          <span class="indicator-block__actions">
            <button type="button" class="btn btn--edit btn--small" data-edit-item="${escapeHtml(item.id)}" aria-label="編輯${escapeHtml(item.activityName)}">編輯</button>
            <button type="button" class="btn--delete-circle" data-delete-item="${escapeHtml(item.id)}" aria-label="刪除${escapeHtml(item.activityName)}">×</button>
          </span>
        </h4>
        <div class="entry-form" data-item-edit-form-for="${escapeHtml(item.id)}" hidden>
          <label class="panel-form__field">
            活動名稱
            <input data-item-edit-field="activityName" data-item-id="${escapeHtml(item.id)}" value="${escapeHtml(item.activityName)}">
          </label>
          <label class="panel-form__field">
            指標內容／說明
            <textarea data-item-edit-field="indicatorText" data-item-id="${escapeHtml(item.id)}" rows="2">${escapeHtml(item.indicatorText || '')}</textarea>
          </label>
          <div class="entry-form__actions">
            <button type="button" class="btn btn--primary btn--small" data-item-edit-save-for="${escapeHtml(item.id)}">儲存</button>
            <button type="button" class="btn btn--outline btn--small" data-item-edit-cancel-for="${escapeHtml(item.id)}">取消</button>
          </div>
        </div>
        <div class="entry-form__checkbox-row">
          <label class="entry-form__checkbox">
            <input type="checkbox" data-override-field="notAchieved" data-item-id="${escapeHtml(item.id)}" ${override?.notAchieved ? 'checked' : ''}> 未達成
          </label>
          <label class="entry-form__checkbox">
            <input type="checkbox" data-override-field="replaced" data-item-id="${escapeHtml(item.id)}" ${override?.replaced ? 'checked' : ''}> 請假／其他活動代替
          </label>
          <input
            type="text"
            data-override-field="replacementText"
            data-item-id="${escapeHtml(item.id)}"
            placeholder="替代活動內容"
            value="${escapeHtml(override?.replacementText || '')}"
            ${override?.replaced ? '' : 'disabled'}
          >
        </div>
      </div>
    `;
  }

  async function renderPanelItems() {
    const panelItems = container.querySelector('[data-panel-items]');
    if (!selected) {
      panelItems.innerHTML = '';
      return;
    }
    const loadingFor = selected;
    const { child, tier, week, day } = selected;
    const slot = await getOrCreatePlanSlot({ planId: plan.id, tier, weekIndex: week.weekIndex, weekday: day.weekday });
    const items = await listItemsOnDay(plan.id, { tier, weekIndex: week.weekIndex, weekday: day.weekday, childId: child.id });
    const allOverrides = await listChildItemOverridesForPlan(plan.id);
    // Another day was clicked while this one loaded: its own load paints the panel, not this stale one.
    if (selected !== loadingFor) return;
    const overrideByItemId = new Map(allOverrides.filter(o => o.childId === child.id).map(o => [o.itemId, o]));

    // Lets staff pick an indicator from a tier other than this cell's own tier — a child may not
    // have caught up to their assigned tier yet, so the teacher plans with an earlier tier's
    // indicator instead. Starts on the cell's own tier and only affects which options the 指標
    // select shows; the item is still saved into this cell's own slot regardless of which tier
    // its indicator came from.
    let indicatorTier = tier;
    const childProgress = data.progress.get(child.id) || new Map();

    panelItems.innerHTML = `
      ${items.map(item => panelItemRowHtml(item, overrideByItemId.get(item.id))).join('')}
      <form class="entry-form" data-action="add-item">
        <div class="panel-form__field">
          指標所屬年齡層
          <div class="tier-switch">
            ${TIERS.map(
              t =>
                `<button type="button" class="tier-switch__btn${t.code === tier ? ' tier-switch__btn--active' : ''}" data-indicator-tier="${escapeHtml(t.code)}">${escapeHtml(t.label)}</button>`
            ).join('')}
          </div>
        </div>
        <div class="panel-form__field">
          指標
          <span class="indicator-progress-legend" data-indicator-legend>${PROGRESS_LEGEND}</span>
          <div class="indicator-picker">
            <select data-field="new-item-indicator" tabindex="-1">${indicatorOptionsHtml(tier)}</select>
            <button type="button" class="indicator-picker__toggle" data-indicator-picker-toggle aria-label="選擇指標" aria-haspopup="listbox" aria-expanded="false"></button>
            <div class="indicator-picker__list" role="listbox" data-indicator-picker-list hidden>${indicatorListHtml(tier, childProgress)}</div>
          </div>
        </div>
        <div class="indicator-progress-roster" data-indicator-roster></div>
        <label class="panel-form__field">活動名稱 <input data-field="new-item-activity-name"></label>
        <label class="panel-form__field">指標內容 <textarea data-field="new-item-indicator-text" rows="2"></textarea></label>
        <button type="submit" class="btn btn--primary btn--small" data-add-submit>新增</button>
        <p class="field-error" data-error></p>
      </form>
    `;

    panelItems.querySelectorAll('[data-indicator-tier]').forEach(btn => {
      btn.addEventListener('click', () => {
        indicatorTier = btn.dataset.indicatorTier;
        panelItems.querySelectorAll('[data-indicator-tier]').forEach(b => b.classList.toggle('tier-switch__btn--active', b === btn));
        panelItems.querySelector('[data-field="new-item-indicator"]').innerHTML = indicatorOptionsHtml(indicatorTier);
        pickerList.innerHTML = indicatorListHtml(indicatorTier, childProgress);
        renderPickerCurrent('');
        renderRoster('');
      });
    });

    // Who among the children sharing this cell's tier has already got the picked indicator.
    function renderRoster(code) {
      const classmates = data.children.filter(c => plan.childTiers[c.id] === tier);
      panelItems.querySelector('[data-indicator-roster]').innerHTML = !code
        ? ''
        : PROGRESS_MARKS.map(([state, label]) => {
            const names = classmates.filter(c => (data.progress.get(c.id)?.get(code) || 'none') === state).map(c => escapeHtml(c.name));
            return names.length
              ? `<div class="indicator-progress-roster__row"><b>${progressLabelHtml(state, label)}</b><span>${names.join('、')}</span></div>`
              : '';
          }).join('');
    }

    const indicatorSelect = panelItems.querySelector('[data-field="new-item-indicator"]');
    const pickerToggle = panelItems.querySelector('[data-indicator-picker-toggle]');
    const pickerList = panelItems.querySelector('[data-indicator-picker-list]');
    function renderPickerCurrent(code) {
      const row = [...pickerList.querySelectorAll('[data-pick-indicator]')].find(r => r.dataset.pickIndicator === code);
      pickerList.querySelectorAll('[data-pick-indicator]').forEach(r => r.setAttribute('aria-selected', String(r === row)));
    }
    // Floats like a native select's dropdown (position: fixed, so it neither stretches nor gets
    // clipped by the scrolling panel): below the button, or above it when there's more room there,
    // as tall as that room allows. Like a native one, it closes on a tap outside, Esc, a resize, or
    // a scroll of anything but itself — it's pinned to where the button was when it opened.
    function placePickerList() {
      const rect = pickerToggle.getBoundingClientRect();
      const margin = 8;
      const below = window.innerHeight - rect.bottom - margin;
      const above = rect.top - margin;
      const openUp = below < 240 && above > below;
      Object.assign(pickerList.style, {
        left: `${rect.left}px`,
        width: `${rect.width}px`,
        top: openUp ? '' : `${rect.bottom + 2}px`,
        bottom: openUp ? `${window.innerHeight - rect.top + 2}px` : '',
        maxHeight: `${Math.min(openUp ? above : below, 480)}px`,
      });
    }
    function closeOnOutside(event) {
      if (!pickerList.contains(event.target) && !pickerToggle.contains(event.target)) setPickerOpen(false);
    }
    function closeOnScroll(event) {
      if (!pickerList.contains(event.target)) setPickerOpen(false);
    }
    function closePicker() {
      setPickerOpen(false);
    }
    function setPickerOpen(open) {
      pickerList.hidden = !open;
      pickerToggle.setAttribute('aria-expanded', String(open));
      const listen = open ? 'addEventListener' : 'removeEventListener';
      document[listen]('pointerdown', closeOnOutside, true);
      document[listen]('scroll', closeOnScroll, true);
      window[listen]('resize', closePicker);
      if (!open) return;
      placePickerList();
      // The picked indicator, else the last one picked (if this tier's list has it), mid-list.
      // Sets scrollTop rather than scrollIntoView, which could scroll the page and close the list.
      const code = indicatorSelect.value || lastPickedIndicator;
      const row = [...pickerList.querySelectorAll('[data-pick-indicator]')].find(r => code && r.dataset.pickIndicator === code);
      if (row) pickerList.scrollTop = row.offsetTop - (pickerList.clientHeight - row.offsetHeight) / 2;
    }
    renderPickerCurrent('');
    pickerToggle.addEventListener('click', () => setPickerOpen(pickerList.hidden));
    pickerList.addEventListener('click', event => {
      const row = event.target.closest('[data-pick-indicator]');
      if (!row) return;
      indicatorSelect.value = row.dataset.pickIndicator;
      indicatorSelect.dispatchEvent(new Event('change'));
      setPickerOpen(false);
      pickerToggle.focus();
    });
    pickerList.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        setPickerOpen(false);
        pickerToggle.focus();
      }
    });

    indicatorSelect.addEventListener('change', event => {
      if (event.target.value) lastPickedIndicator = event.target.value;
      renderPickerCurrent(event.target.value);
      renderRoster(event.target.value);
      const indicator = getIndicator(event.target.value);
      if (!indicator) return;
      // activityName is the indicator's own official 【活動名稱】 label (not a copy of the
      // description) — 25個月以上's indicators have none in their source document, so this is ''
      // for those and the field is left blank rather than duplicating the description into it.
      panelItems.querySelector('[data-field="new-item-activity-name"]').value = indicator.activityName;
      panelItems.querySelector('[data-field="new-item-indicator-text"]').value = indicator.description;
    });

    panelItems.querySelector('[data-action="add-item"]').addEventListener('submit', oneAtATime(async event => {
      event.preventDefault();
      const indicatorCode = panelItems.querySelector('[data-field="new-item-indicator"]').value || null;
      const activityName = panelItems.querySelector('[data-field="new-item-activity-name"]').value;
      const indicatorText = panelItems.querySelector('[data-field="new-item-indicator-text"]').value;
      // Activity name is only mandatory when no indicator is picked (it's then the item's only
      // label) — an indicator-backed item can rely on the indicator's own description instead
      // (25個月以上's indicators have no activity name to fill in at all).
      if (!indicatorCode && !activityName) {
        panelItems.querySelector('[data-action="add-item"] [data-error]').textContent = '請輸入活動名稱或選擇指標';
        return;
      }
      try {
        await addPlanSlotItem({ slotId: slot.id, indicatorCode, activityName, indicatorText, childId: child.id });
        await refreshCellAndPanel();
      } catch (err) {
        logProblem('月計畫：新增', err);
        panelItems.querySelector('[data-action="add-item"] [data-error]').textContent = '新增失敗，請再試一次';
      }
    }));

    for (const item of items) {
      panelItems.querySelector(`[data-edit-item="${item.id}"]`).addEventListener('click', () => {
        const form = panelItems.querySelector(`[data-item-edit-form-for="${item.id}"]`);
        form.hidden = !form.hidden;
      });
      panelItems.querySelector(`[data-item-edit-cancel-for="${item.id}"]`).addEventListener('click', () => {
        const form = panelItems.querySelector(`[data-item-edit-form-for="${item.id}"]`);
        discardInput(form);
        form.hidden = true;
      });
      panelItems.querySelector(`[data-item-edit-save-for="${item.id}"]`).addEventListener('click', oneAtATime(async () => {
        const activityName = panelItems.querySelector(`[data-item-edit-field="activityName"][data-item-id="${escapeHtml(item.id)}"]`).value;
        const indicatorText = panelItems.querySelector(`[data-item-edit-field="indicatorText"][data-item-id="${escapeHtml(item.id)}"]`).value;
        await updatePlanSlotItem(item.id, { activityName, indicatorText });
        await refreshCellAndPanel();
      }));
      panelItems.querySelector(`[data-delete-item="${item.id}"]`).addEventListener('click', oneAtATime(async () => {
        const message = `確定要刪除${child.name}的「${item.activityName || item.indicatorCode}」嗎？此操作無法復原。`;
        if (!confirmDelete(message)) return;
        await deletePlanSlotItem(item.id);
        await refreshCellAndPanel();
      }));

      const notAchievedBox = panelItems.querySelector(`[data-override-field="notAchieved"][data-item-id="${escapeHtml(item.id)}"]`);
      const replacedBox = panelItems.querySelector(`[data-override-field="replaced"][data-item-id="${escapeHtml(item.id)}"]`);
      const replacementInput = panelItems.querySelector(`[data-override-field="replacementText"][data-item-id="${escapeHtml(item.id)}"]`);

      async function saveOverride() {
        try {
          await setChildItemOverride({
            planId: plan.id,
            childId: child.id,
            itemId: item.id,
            notAchieved: notAchievedBox.checked,
            replaced: replacedBox.checked,
            replacementText: replacementInput.value,
          });
          await refreshCellAndPanel();
        } catch (err) {
          logProblem('月計畫：儲存', err);
          console.error(err);
          showToast('儲存失敗，請再試一次');
        }
      }

      notAchievedBox.addEventListener('change', saveOverride);
      replacedBox.addEventListener('change', () => {
        replacementInput.disabled = !replacedBox.checked;
        saveOverride();
      });
      replacementInput.addEventListener('change', saveOverride);
    }
  }

  // Re-reads the plan's items and rewrites the selected child's cell (items belong to one child,
  // so no other cell changes), then redraws the panel.
  async function refreshCellAndPanel() {
    const { child, tier, week, day } = selected;
    const freshSlots = await listPlanSlotsForPlan(plan.id);
    const freshItemsBySlotId = {};
    for (const slot of freshSlots) {
      freshItemsBySlotId[slot.id] = await listPlanSlotItems(slot.id);
    }
    const freshOverrides = await listChildItemOverridesForPlan(plan.id);
    const freshOverrideByKey = new Map(freshOverrides.map(o => [`${o.childId}:${o.itemId}`, o]));
    // Write back onto the shared `data` object itself (not just a local copy) so every consumer
    // of `data` — the export button included — sees post-edit state without needing a full
    // renderMonthlyPlanEditorView re-render.
    data.slots = freshSlots;
    data.itemsBySlotId = freshItemsBySlotId;
    data.overrideByKey = freshOverrideByKey;

    const cellSelector =
      `.monthly-calendar__day[data-child-id="${child.id}"][data-week-index="${week.weekIndex}"][data-weekday="${day.weekday}"]`;
    container.querySelector(cellSelector).outerHTML = dayCellHtml(child, tier, week, day, data);
    container.querySelector(cellSelector).addEventListener('click', () => handleCellTap(child, tier, week, day));
    renderCopyPanel(); // the 套用 picker's counts
    await renderPanelItems();
  }

  for (const child of data.children) {
    for (const week of data.weeks) {
      for (const day of week.days) {
        const cell = container.querySelector(
          `.monthly-calendar__day[data-child-id="${child.id}"][data-week-index="${week.weekIndex}"][data-weekday="${day.weekday}"]`
        );
        cell.addEventListener('click', () => handleCellTap(child, plan.childTiers[child.id], week, day));
      }
    }
  }
}
