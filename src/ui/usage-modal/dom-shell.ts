import type { RuntimeBridgeApi } from '../../contracts/index.ts';
import { createEl } from '../../shared/dom.ts';
import { compact } from '../../shared/format.ts';
import { formatCurrency } from '../../shared/pricing.ts';
import { FONT_CONTROL_CSS } from '../shared/font-popover.ts';
import { scopedSpectrumCss } from '../theme/palettes.ts';
import baseCss from './usage.css';
import sectionsCss from './usage-sections.css';
import type { UsagePalette } from './palette.ts';
import type { UsageDashboardOptions, UsageDomContext, UsageModalState, UsageWindow } from './types.ts';

export function resolveUsageBridge(
  options?: Pick<UsageDashboardOptions, 'bridge'> | null,
): Partial<RuntimeBridgeApi> | undefined {
  return options?.bridge || (window as UsageWindow).agPulseBridge || (window as UsageWindow).agPulseHost;
}

const BACKDROP_STYLE =
  '#usage-dashboard{position:fixed;inset:0;margin:auto;width:min(1040px,calc(100vw - 40px));max-width:none;height:min(820px,calc(100dvh - 64px));max-height:none;border-radius:18px;pointer-events:none;opacity:0;transition:opacity 100ms ease,display 100ms,overlay 100ms;transition-behavior:allow-discrete}#usage-dashboard:is(:popover-open,.\\:popover-open,[open]){pointer-events:auto;opacity:1}@starting-style{#usage-dashboard:popover-open,#usage-dashboard[open]{opacity:0}}#usage-dashboard::backdrop{background:#0006;backdrop-filter:blur(3px);pointer-events:none;opacity:0;transition:opacity 100ms ease,display 100ms,overlay 100ms;transition-behavior:allow-discrete}#usage-dashboard:is(:popover-open,.\\:popover-open,[open])::backdrop{pointer-events:auto;opacity:1}@starting-style{#usage-dashboard:popover-open::backdrop,#usage-dashboard[open]::backdrop{opacity:0}}@media(prefers-reduced-motion:no-preference){#usage-dashboard{scale:.98;transition:opacity 140ms ease,scale 150ms cubic-bezier(.2,.9,.3,1),display 150ms,overlay 150ms;transition-behavior:allow-discrete}#usage-dashboard:is(:popover-open,.\\:popover-open,[open]){scale:1}@starting-style{#usage-dashboard:popover-open,#usage-dashboard[open]{opacity:0;scale:.975}}#usage-dashboard::backdrop{transition:opacity 140ms ease,display 140ms,overlay 140ms;transition-behavior:allow-discrete}}@media(max-width:640px){#usage-dashboard{width:calc(100vw - 12px);height:calc(100dvh - 12px);border-radius:12px}}@media(max-width:480px){#usage-dashboard{width:100vw;height:100dvh;border-radius:0;border-width:0}}';

const DIALOG_STYLE =
  'box-sizing:border-box;overflow:hidden;visibility:visible;padding:0;border:1px solid var(--pulse-border);background:var(--pulse-background);color:var(--pulse-foreground);box-shadow:0 24px 100px #0006';

const FULLPAGE_HOST_STYLE =
  '#usage-dashboard[data-display-mode="fullpage"]{position:static;display:block;width:100%;max-width:none;height:100%;max-height:none;margin:0;padding:0;border:0;border-radius:0;box-shadow:none;background:var(--pulse-background);color:var(--pulse-foreground);overflow:hidden;opacity:1;pointer-events:auto}';

const FULLPAGE_DIALOG_STYLE =
  'box-sizing:border-box;overflow:hidden;visibility:visible;padding:0;border:0;background:var(--pulse-background);color:var(--pulse-foreground);box-shadow:none';

const SWAP_ICON_SVG =
  '<svg class="mode-swap-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 5.5h10M10.5 3 13 5.5 10.5 8M13 10.5H3M5.5 8 3 10.5 5.5 13"/></svg>';

const PAGE_MARKUP = [
  '<header class="top-header">',
  '<div class="brand-group">',
  '<div class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>',
  '<h1 id="title" class="brand-title"></h1>',
  '<span class="live-pill"><span class="live-dot" aria-hidden="true"></span><span id="subtitle"></span></span>',
  '</div>',
  '<nav class="seg header-tabs" role="tablist">',
  '<button id="overview-tab" type="button" role="tab" aria-controls="overview" aria-selected="true"></button>',
  '<button id="details-tab" type="button" role="tab" aria-controls="details" aria-selected="false"></button>',
  '</nav>',
  '<div class="header-right">',
  '<span id="account-switcher-slot"></span>',
  '<button id="refresh" type="button" class="icon-btn" aria-label="Refresh"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg></button>',
  '<button id="settings-trigger" type="button" class="icon-btn" aria-label="Settings" aria-expanded="false" aria-controls="settings-popover"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>',
  '<button id="close" type="button" class="icon-btn" aria-label="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>',
  '</div>',
  '</header>',
  '<section id="usage-waiting" class="usage-waiting" role="status" hidden></section>',
  '<section id="overview" class="view-panel overview-stack" role="tabpanel">',
  '<section id="totals" class="surface-sculpted hero-split"><div id="spotlight-pane" class="spotlight-pane"></div><div id="switcher-stack" class="switcher-stack"></div></section>',
  '<section id="overview-insights" class="surface-sculpted trend-card">',
  '<div class="section-head"><div class="head-left"><h2 id="ov-trend-title" class="section-title"></h2><span id="ov-trend-summary" class="head-meta"></span><button id="ov-pricing-badge" type="button" class="mini-pill-btn ov-pricing-badge"></button></div><div class="head-right"><div id="ov-trend-metric-seg" class="seg seg-sm" role="group"><button type="button" data-trend-metric="tokens" aria-pressed="true"></button><button type="button" data-trend-metric="cost" aria-pressed="false"></button></div><div id="ov-range-controls" class="seg seg-sm" role="group"><button type="button" data-ov-range="30d" aria-pressed="true"></button><button type="button" data-ov-range="month" aria-pressed="false"></button><button type="button" data-ov-range="all" aria-pressed="false"></button></div></div></div>',
  '<div id="ov-trend-stage" class="trend-stage"><div id="ov-peak-pill" class="peak-pill" hidden></div><div id="ov-spark-bars" class="trend-bars"></div><svg id="ov-trend-spline" class="trend-spline-svg" viewBox="0 0 1000 86" preserveAspectRatio="none" aria-hidden="true"></svg></div>',
  '<div id="ov-trend-axis" class="trend-axis"></div>',
  '<div class="trend-foot"><div id="ov-trend-foot-stats" class="trend-foot-stats"></div><span id="ov-trend-hint" class="trend-hint"></span></div>',
  '</section>',
  '<section id="bottom-split" class="bottom-split">',
  '<div id="models-col" class="models-col">',
  '<div class="models-col-top">',
  '<div class="section-head"><div class="head-left"><h2 id="ov-models-title" class="section-title"></h2><span id="ov-model-period-tag" class="period-tag"></span><span id="ov-locked-chip" class="locked-day-chip" hidden><span id="ov-locked-label"></span><button id="ov-locked-clear" type="button" class="chip-x" aria-label="Clear filter">×</button></span></div><div id="ov-model-sort-seg" class="seg seg-sm" role="group"><button type="button" data-ov-model-sort="tokens" aria-pressed="true"></button><button type="button" data-ov-model-sort="cost" aria-pressed="false"></button></div></div>',
  '<div id="ov-model-ribbon" class="model-ribbon"></div>',
  '<div id="ov-top-models" class="model-list"></div>',
  '</div>',
  '<div class="col-foot"><span id="ov-model-foot-text" class="col-foot-text"></span><button id="ov-jump-details" type="button" class="jump-day-btn" hidden></button></div>',
  '</div>',
  '<div class="split-divider" aria-hidden="true"></div>',
  '<div id="heat-col" class="heat-col">',
  '<div class="heat-col-top">',
  '<div class="section-head"><div class="head-left"><h2 id="heat-title" class="section-title"></h2></div><div class="head-right">',
  `<button id="heat-metric-toggle" type="button" class="mini-pill-btn metric-swap-btn" aria-pressed="false"><span id="heat-metric-label"></span>${SWAP_ICON_SVG}</button>`,
  '<div id="heat-granularity-controls" class="seg seg-sm" role="group"><button type="button" data-heat="day" aria-pressed="true"></button><button type="button" data-heat="week" aria-pressed="false"></button></div>',
  '<div class="year-picker"><button id="year" type="button" class="mini-pill-btn year-trigger" aria-label="Year" aria-haspopup="listbox" aria-controls="year-menu" aria-expanded="false"><span id="year-label"></span><svg class="year-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button><div id="year-menu" class="year-menu" role="listbox" aria-label="Year" popover="manual"></div></div>',
  '<button id="heat-expand" type="button" class="mini-pill-btn" aria-expanded="false"><span id="heat-expand-label"></span></button>',
  '</div></div>',
  '<div id="heat-day-stage" class="heat-stage"><div id="heat-months" class="heat-months"></div><div class="heat-body"><div id="heat-weekdays" class="heat-weekdays"></div><div id="heat" class="heat-grid"></div></div></div>',
  '<div id="heat-week-stage" class="week-matrix" hidden></div>',
  '<div class="heat-legend-row"><div class="heat-pager-left"><div id="heat-nav-group" class="heat-nav-group"><button id="heat-prev" type="button" class="heat-icon-btn-xs" aria-label="Earlier"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5"/></svg></button><button id="heat-next" type="button" class="heat-icon-btn-xs" aria-label="Later"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg></button></div><button id="heat-reset" type="button" class="heat-icon-btn-xs" hidden aria-label="Latest"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8a5 5 0 1 0 1.4-3.5L3 6"/><path d="M3 2.5V6h3.5"/></svg></button><span id="heat-legend-hint"></span></div><div class="heat-scale"><span id="less"></span><i class="swatch"></i><i class="swatch" data-level="1"></i><i class="swatch" data-level="2"></i><i class="swatch" data-level="3"></i><i class="swatch" data-level="4"></i><span id="more"></span></div></div>',
  '</div>',
  '<div class="col-foot"><span id="selection-value" class="col-foot-text"></span><button id="selection-details" type="button" class="text-link"></button></div>',
  '</div>',
  '</section>',
  '</section>',
  '<section id="details" class="view-panel details-stack" role="tabpanel" hidden>',
  '<div class="surface-sculpted details-main-card">',
  '<div class="details-top-row">',
  '<div class="detail-picker-row"><div class="picker" id="dim-picker"><button id="dim-trigger" type="button" class="mini-pill-btn picker-trigger" aria-haspopup="listbox" aria-controls="dim-menu" aria-expanded="false"><span id="dim-label"></span><svg class="picker-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button><div id="dim-menu" class="picker-menu" role="listbox" popover="manual"></div></div>',
  `<div class="picker" id="model-view-picker"><button id="model-view-trigger" type="button" class="mini-pill-btn mode-toggle-btn" aria-pressed="false"><span id="model-view-label"></span>${SWAP_ICON_SVG}</button></div>`,
  '<span id="project-scope-note" class="project-scope-note" hidden></span></div>',
  '<div class="chart-controls"><div class="range"><button id="previous" type="button" class="heat-icon-btn" aria-label="Previous">‹</button><strong id="range-label"></strong><button id="next" type="button" class="heat-icon-btn" aria-label="Next">›</button></div><div id="custom-range-controls" class="custom-range-controls" hidden></div><div class="seg seg-sm" id="period-controls"><button type="button" data-period="day"></button><button type="button" data-period="week"></button><button type="button" data-period="month"></button><button type="button" data-period="custom"></button></div></div>',
  '</div>',
  '<div id="detail-summary-row" class="detail-summary-row details-summary-line"><span id="details-sub"></span></div>',
  '<div class="legend" id="legend"></div>',
  `<div class="chart-y-bar"><button id="chart-metric-trigger" type="button" class="mini-pill-btn metric-swap-btn" aria-pressed="false"><span id="chart-metric-label"></span>${SWAP_ICON_SVG}</button></div>`,
  '<div class="chart-wrap"><div class="chart"><div class="axis" id="axis"></div><div class="plot" id="plot"></div></div></div>',
  '<div class="chart-x-foot"><span id="chart-x-title" class="chart-x-title"></span></div>',
  '</div>',
  '<div class="hourly-strip" id="hourly-section"><div class="hourly-bar-head"><button id="hourly-toggle" type="button" class="hourly-toggle" aria-expanded="false"><span id="hourly-toggle-title"></span><span id="hourly-title"></span><span id="hourly-meta" class="muted"></span><span id="hourly-subtitle" class="muted"></span><svg class="hourly-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button><div class="seg seg-sm hourly-mode-seg" id="hourly-mode-controls"><button id="hourly-mode-combined" type="button" data-hourly-mode="combined"></button><button id="hourly-mode-today" type="button" data-hourly-mode="today"></button></div></div><div id="hourly-collapse" class="hourly-collapse"><div class="hourly-collapse-inner"><div id="hourly-content" class="hourly-content"><div class="hourly-chart-wrap" id="hourly-chart"></div></div></div></div></div>',
  '<section class="project-detail-section" id="project-detail-section" hidden></section>',
  '<div class="open-table-section"><div class="table-wrap"><table class="table detail-table"><thead><tr id="table-head"></tr></thead><tbody id="table-body"></tbody></table></div></div>',
  '<div class="manual-section" id="manual-section"><div class="section-head"><h2 id="manual-title" class="section-title"></h2></div><div class="table-wrap"><table class="table detail-table" id="manual-table"><thead><tr id="manual-table-head"></tr></thead><tbody id="manual-table-body"></tbody></table></div></div>',
  '</section>',
  '<div id="manual-modal" class="modal-layer" hidden></div>',
  '<footer class="modal-footer footer"><div class="footer-left"><span id="coverage"></span><button id="alert" type="button" class="warn-chip" aria-expanded="false" aria-controls="alert-popover" hidden><span class="amber-dot" aria-hidden="true"></span><span id="alert-label"></span></button></div><span id="timezone"></span></footer>',
  '<div id="alert-popover" class="alert-popover" popover="manual" role="dialog"><div id="alert-text" class="alert-popover-body"></div></div>',
  '<div class="tip" id="tip" role="status" popover="manual" hidden></div>',
].join('');

const INTRO_MARKUP =
  '<div class="intro-heading"><span class="intro-mark" aria-hidden="true"><svg viewBox="0 0 16 16"><ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 2 10 2 10 0V4M3 8c0 2 10 2 10 0"/></svg></span><h2 id="usage-intro-title"></h2></div><div class="intro-copy"><p id="usage-intro-history"></p><p id="usage-intro-scope"></p><p id="usage-intro-storage"></p></div><div class="intro-bottom"><span id="usage-intro-error" role="status"></span><button id="usage-intro-done" type="button"></button></div>';

export function createDomNode<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  content?: string,
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (content !== undefined) n.textContent = content;
  return n;
}

export interface UsageShellElements {
  dialog: HTMLDialogElement;
  backdrop: HTMLStyleElement;
  view: ShadowRoot;
  page: HTMLElement;
  intro: HTMLElement;
  context: UsageDomContext;
}

export function mountUsageDomShell(options: UsageDashboardOptions, state: UsageModalState): UsageShellElements {
  const { root, language, setMarkup } = options;
  const isFullpage = options.displayMode === 'fullpage';
  const dialog = document.createElement('dialog');
  dialog.id = 'usage-dashboard';
  if (isFullpage) {
    dialog.dataset.displayMode = 'fullpage';
  } else {
    dialog.setAttribute('popover', 'manual');
    dialog.setAttribute('aria-modal', 'true');
  }
  dialog.setAttribute('aria-label', language.language === 'zh-CN' ? '用量统计' : 'Token usage');
  dialog.style.cssText = isFullpage ? FULLPAGE_DIALOG_STYLE : DIALOG_STYLE;

  const shell = document.createElement('div');
  const view = shell.attachShadow({ mode: 'open' });
  shell.style.height = '100%';
  dialog.append(shell);
  root.append(dialog);

  const backdrop = document.createElement('style');
  backdrop.textContent = `${isFullpage ? FULLPAGE_HOST_STYLE : BACKDROP_STYLE}\n${scopedSpectrumCss('#usage-dashboard')}`;
  root.append(backdrop);

  const css = document.createElement('style');
  // Keep usage.css after usage-sections.css so its [hidden], responsive, and reduced-motion rules win.
  css.textContent = `${scopedSpectrumCss('.page')}\n${sectionsCss}\n${baseCss}\n${FONT_CONTROL_CSS}`;
  view.append(css);

  const page = document.createElement('div');
  page.className = 'page';
  if (isFullpage) page.dataset.displayMode = 'fullpage';
  dialog.dataset.pulseStyle = state.themeStyle;
  page.dataset.pulseStyle = state.themeStyle;
  const hostTheme = (root.host as HTMLElement | null)?.dataset?.pulseTheme;
  if (hostTheme === 'light' || hostTheme === 'dark') {
    dialog.dataset.pulseTheme = hostTheme;
    page.dataset.pulseTheme = hostTheme;
  }
  setMarkup(page, PAGE_MARKUP);
  if (isFullpage) {
    const closeBtn = page.querySelector<HTMLButtonElement>('#close');
    if (closeBtn) closeBtn.hidden = true;
  }
  view.append(page);

  const accPicker = createEl('div', {
    id: 'account-picker',
    class: 'account-picker',
    hidden: true,
  });
  const accTrigger = createEl('button', {
    id: 'account-switcher',
    type: 'button',
    class: 'account-switcher',
    'aria-label': 'Account',
    'aria-haspopup': 'listbox',
    'aria-controls': 'account-menu',
    'aria-expanded': 'false',
    hidden: true,
  });
  setMarkup(
    accTrigger,
    '<span id="account-switcher-icon" class="account-trigger-icon" aria-hidden="true"></span><span id="account-switcher-label" class="account-switcher-label"></span><svg class="account-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>',
  );
  const accMenu = createEl('div', {
    id: 'account-menu',
    class: 'account-menu',
    role: 'listbox',
    'aria-label': 'Account',
    popover: 'manual',
  });
  accPicker.append(accTrigger, accMenu);
  page.querySelector('#account-switcher-slot')?.replaceWith(accPicker);
  page.querySelector('#custom-range-controls')?.append(
    createEl('input', { type: 'date', id: 'custom-start', 'aria-label': 'Start date' }),
    createEl('span', { text: '–' }),
    createEl('input', { type: 'date', id: 'custom-end', 'aria-label': 'End date' }),
  );

  // Lazy-mount manual & pricing modal contents on first open to minimize initial DOM nodes & startup latency.
  page.querySelector('#manual-modal')?.after(
    createEl('dialog', {
      id: 'pricing-modal',
      class: 'pricing-dialog',
      'aria-labelledby': 'pricing-modal-title',
    }),
  );

  const intro = document.createElement('section');
  intro.id = 'usage-intro';
  intro.className = 'usage-intro';
  intro.hidden = true;
  intro.setAttribute('aria-labelledby', 'usage-intro-title');
  setMarkup(intro, INTRO_MARKUP);
  page.querySelector('.top-header')?.after(intro);

  const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null => view.getElementById(id) as T | null;
  const text = (id: string, value: string): void => {
    const target = $(id);
    if (target && target.textContent !== value) target.textContent = value;
  };
  const zh = (): boolean => options.language.language === 'zh-CN';
  const w = (cn: string, en: string): string => (zh() ? cn : en);
  const full = (n: number | null | undefined): string => Number(n || 0).toLocaleString(zh() ? 'zh-CN' : 'en-US');
  const compactNum = (n: number | null | undefined): string => {
    const num = Number(n || 0);
    return compact(num, { localeFallback: zh() ? 'zh-CN' : 'en-US' });
  };
  const formatMoney = (
    usd: number,
    opts?: { compact?: boolean; approx?: boolean; unpriced?: boolean },
  ): string => formatCurrency(usd, state.costCurrency, state.costExchangeRate, opts);

  return {
    dialog,
    backdrop,
    view,
    page,
    intro,
    context: { root, dialog, view, page, intro, options, state, $, text, zh, w, full, compactNum, formatMoney },
  };
}

export function buildManualModalDom(page: HTMLElement): void {
  const modalCard = createEl('div', { class: 'modal-card' });
  const manualForm = createEl('form', { class: 'modal-form', id: 'manual-form' });
  const makeField = (
    rowAttrs: Record<string, string | boolean | null | undefined>,
    lblId: string,
    inputNode: HTMLElement,
  ) => {
    const row = createEl('div', rowAttrs);
    row.append(createEl('label', { for: inputNode.id, id: lblId }), inputNode);
    return row;
  };
  const accRow = makeField({ class: 'form-row', id: 'manual-account-row' }, 'lbl-account', createEl('select', { id: 'manual-account' }));
  const projRow = makeField({ class: 'form-row' }, 'lbl-project', createEl('input', { type: 'text', id: 'manual-project', required: true }));
  const dtRow = makeField({ class: 'form-row' }, 'lbl-datetime', createEl('input', { type: 'datetime-local', id: 'manual-datetime', required: true }));
  const modelRow = makeField(
    { class: 'form-row' },
    'lbl-model',
    createEl('input', { type: 'text', id: 'manual-model', list: 'manual-model-list', required: true }),
  );
  modelRow.append(createEl('datalist', { id: 'manual-model-list' }));
  const twoCol = createEl('div', { class: 'form-row two-col' });
  for (const [fid, lid] of [
    ['manual-prompt', 'lbl-prompt'],
    ['manual-completion', 'lbl-completion'],
  ]) {
    const cell = createEl('div');
    cell.append(createEl('label', { for: fid, id: lid }), createEl('input', { type: 'number', id: fid, min: '0', required: true }));
    twoCol.append(cell);
  }
  const cacheRow = makeField({ class: 'form-row' }, 'lbl-cache', createEl('input', { type: 'number', id: 'manual-cache', min: '0' }));
  const noteRow = makeField({ class: 'form-row' }, 'lbl-note', createEl('input', { type: 'text', id: 'manual-note' }));
  const modalActions = createEl('div', { class: 'modal-actions' });
  modalActions.append(
    createEl('button', { type: 'button', id: 'manual-cancel' }),
    createEl('button', { type: 'submit', id: 'manual-submit', class: 'btn-primary' }),
  );
  manualForm.append(accRow, projRow, dtRow, modelRow, twoCol, cacheRow, noteRow, modalActions);
  modalCard.append(createEl('h3', { class: 'modal-title', id: 'manual-modal-title' }), manualForm);
  page.querySelector('#manual-modal')?.append(modalCard);
}

export function renderOnboardingGuide(ctx: UsageDomContext, palette: UsagePalette): void {
  const { options, state, intro, $, text, w } = ctx;
  const replayGuide = (window as UsageWindow).__agPulseUsageGuidePreview === true;
  const signature = `${options.language.language}|${palette.themeSignature(ctx.root.host)}`;
  if (replayGuide && signature !== state.guideSignature) {
    state.guideDismissed = false;
    state.guideError = false;
  }
  state.guideSignature = signature;
  intro.hidden = state.guideDismissed;
  text('usage-intro-title', w('先了解你的用量统计', 'About your token usage'));
  text(
    'usage-intro-history',
    w(
      '自动汇总当前账号可读取的本地历史对话，再持续记录新请求；已删除或缺失的历史可能无法补齐。',
      'Available local conversations for this account are imported automatically, then new requests are recorded. Deleted or missing history may leave gaps.',
    ),
  );
  text(
    'usage-intro-scope',
    w(
      '统计仅代表本机已记录的 Token 用量，不是账户账单；天、周、月均按 UTC+8 划分。',
      'Totals cover usage recorded on this device, not account billing. Days, weeks and months use UTC+8.',
    ),
  );
  text(
    'usage-intro-storage',
    w(
      '只在本地保存时间、模型和用量，不保存对话正文。删除对话不会扣除已记录的用量。',
      'Only times, models and usage counters are saved locally, never conversation text. Deleting a chat does not subtract usage already recorded.',
    ),
  );
  text('usage-intro-done', state.guideSaving ? w('保存中…', 'Saving…') : w('知道了', 'Got it'));
  text('usage-intro-error', state.guideError ? w('未能保存，请再试一次。', 'Could not save. Please try again.') : '');
  const doneBtn = $<HTMLButtonElement>('usage-intro-done');
  if (doneBtn) {
    doneBtn.disabled = state.guideSaving;
    doneBtn.setAttribute('aria-busy', String(state.guideSaving));
  }
}
