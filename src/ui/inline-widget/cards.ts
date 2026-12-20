import { setAttr, setHidden, setStyle, setText } from '../../shared/dom.ts';
import type {
  ComposerMatch,
  PreferencesConnection,
  UpdateMenuHandle,
  UsageDashboardHandle,
  WidgetLanguage,
  WidgetThemeController,
  WidgetThemeFactory,
} from './types.ts';

type IconName = 'speed' | 'bolt' | 'cache' | 'branch' | 'five' | 'week' | 'context';

function iconPath(name: IconName): string {
  switch (name) {
    case 'speed':
      return '<path d="M2.5 10.5a6 6 0 1 1 11 0"/><path d="M8 8.5l2.5-2.5"/><circle cx="8" cy="10" r="1" fill="currentColor" stroke="none"/>';
    case 'bolt':
      return '<path d="M8.5 2 4 9h4l-.5 5L12 7H8l.5-5Z"/>';
    case 'cache':
      return '<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v4c0 1.1 2.24 2 5 2s5-.9 5-2V4M3 8v4c0 1.1 2.24 2 5 2s5-.9 5-2V8"/>';
    case 'branch':
      return '<circle cx="4" cy="3.5" r="1.5"/><circle cx="12" cy="8" r="1.5"/><circle cx="12" cy="12.5" r="1.5"/><path d="M4 5v7.5h6.5M4 8h6.5"/>';
    case 'five':
      return '<circle cx="8" cy="8" r="5.6"/><path d="M8 4.7v3.6l2.3 1.4"/>';
    case 'week':
      return '<rect x="2.5" y="3.5" width="11" height="10" rx="2"/><path d="M5 2v3m6-3v3M3 7h10"/>';
    case 'context':
      return '<circle cx="8" cy="8" r="5.6"/><path d="M8 2.4V8l4.8 2.8"/>';
  }
}

function svg(name: IconName): string {
  return `<svg viewBox="0 0 16 16" aria-hidden="true">${iconPath(name)}</svg>`;
}

export function buildWidgetShellMarkup(
  themeShadowCss: string,
  inlineCss: string,
  language: WidgetLanguage,
): string {
  const t = language.t;
  const quotaSections = (['five', 'week'] as const)
    .map(
      (name) =>
        `<section class="quota-section" data-i18n-aria="${name}" aria-label="${t(name)}"><div class="quota-title"><span>${svg(name)}<span data-i18n="${name}">${t(name)}</span></span><strong id="${name}-balance">—</strong><span class="dim" data-i18n="remaining">remaining</span></div><div class="track" role="progressbar" data-i18n-aria="${name}" id="${name}-track"><i id="${name}-fill"></i></div><dl><div><dt data-i18n="resetIn">Resets in</dt><dd class="reset" id="${name}-countdown">—</dd></div><div><dt data-i18n="resetTime">Reset time (UTC+8)</dt><dd id="${name}-reset">—</dd></div></dl><p class="footnote" id="${name}-note" hidden></p></section>`,
    )
    .join('');

  return `<style>${themeShadowCss}\n${inlineCss}</style><div class="bar" data-i18n-aria="strip" aria-label="Dashboard statistics">
      <span class="dot" id="dot" title="Connecting"></span>
      <div class="capsule">
        <button class="chip" data-card="speed" data-i18n-aria="session" hidden aria-controls="speed-card" aria-expanded="false">${svg('bolt')}<span class="rounds dim" id="rounds"></span><strong id="tps">—</strong><span class="chip-unit">tok/s</span></button>
        <button class="chip" data-card="cache" data-i18n-aria="cacheTitle" hidden aria-controls="cache-card" aria-expanded="false">${svg('cache')}<span class="cache-total" id="cache-total">—</span><span class="chip-sep dim" aria-hidden="true">·</span><strong class="cache-hit-val" id="cache-rate">—</strong></button>
        <button class="chip" data-card="context" data-i18n-aria="context" hidden aria-controls="context-card" aria-expanded="false"><span class="context-ring" id="context-ring" aria-hidden="true"></span><span class="context-label" data-i18n="contextShort">Ctx</span><strong id="context-percent">—</strong></button>
      </div>
    </div><section class="card precision-card" id="speed-card" role="region" data-i18n-aria="session" aria-label="Session statistics" hidden>
      <div class="heading"><span class="heading-title heading-title--accent">${svg('speed')}<span data-i18n="session">${t('session')}</span></span><span class="tag" id="samples">—</span></div>
      <div class="hero-row">
        <div class="hero-primary">
          <div class="hero-value-line"><strong class="hero-number" id="session-rate">—</strong><span class="hero-unit hero-unit--accent" id="session-rate-unit">tok/s</span></div>
          <span class="hero-caption" data-i18n="sessionAvgSpeed">${t('sessionAvgSpeed')}</span>
        </div>
        <div class="hero-stats">
          <div class="hero-stat-row"><span class="hero-stat-label" data-i18n="latestRequest">${t('latestRequest')}</span><strong class="hero-stat-value" id="latest-rate">—</strong></div>
          <div class="hero-stat-row"><span class="hero-stat-label" data-i18n="ttftShort">${t('ttftShort')}</span><strong class="hero-stat-value" id="ttft">—</strong></div>
        </div>
      </div>
      <div class="split-block" id="time-split-block">
        <div class="split-head"><span class="split-title" data-i18n="timeSplit">${t('timeSplit')}</span><span class="split-total" id="time-total">—</span></div>
        <div class="split-bar" aria-hidden="true"><span class="split-seg split-seg--accent" id="time-bar-model" data-nonzero="false" style="width:0%"></span><span class="split-seg split-seg--secondary" id="time-bar-tool" data-nonzero="false" style="width:0%"></span></div>
        <div class="split-legend split-legend--2">
          <div class="split-legend-item"><span class="split-legend-label"><i class="legend-dot legend-dot--accent" aria-hidden="true"></i><span data-i18n="modelTimeShort">${t('modelTimeShort')}</span></span><span class="split-legend-val" id="model-time">—</span></div>
          <div class="split-legend-item"><span class="split-legend-label"><i class="legend-dot legend-dot--secondary" aria-hidden="true"></i><span data-i18n="toolTimeShort">${t('toolTimeShort')}</span></span><span class="split-legend-val" id="tool-time">—</span></div>
        </div>
      </div>
      <div class="split-block" id="output-split-block">
        <div class="split-head"><span class="split-title" data-i18n="outputSplit">${t('outputSplit')}</span><span class="split-total" id="tokens">—</span></div>
        <div class="split-bar" aria-hidden="true"><span class="split-seg split-seg--accent" id="output-bar-response" data-nonzero="false" style="width:0%"></span><span class="split-seg split-seg--secondary" id="output-bar-thinking" data-nonzero="false" style="width:0%"></span></div>
        <div class="split-legend split-legend--2">
          <div class="split-legend-item"><span class="split-legend-label"><i class="legend-dot legend-dot--accent" aria-hidden="true"></i><span data-i18n="responseOutputShort">${t('responseOutputShort')}</span></span><span class="split-legend-val" id="response-output-val">—</span></div>
          <div class="split-legend-item"><span class="split-legend-label"><i class="legend-dot legend-dot--secondary" aria-hidden="true"></i><span data-i18n="thinkingOutputShort">${t('thinkingOutputShort')}</span></span><span class="split-legend-val" id="thinking-output-val">—</span></div>
        </div>
      </div>
      <p class="footnote" id="rate-note" hidden>${t('responseBasis')}</p>
      <div id="sidebar-entry"><button type="button" id="open-sidebar" class="card-footer-btn"><span id="sidebar-open-label" data-i18n="openSidebar">${t('openSidebar')}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg></button></div>
    </section><section class="card precision-card" id="cache-card" role="region" data-i18n-aria="cacheTitle" aria-label="Token usage" hidden>
      <div class="heading"><span class="heading-title heading-title--mint">${svg('cache')}<span data-i18n="cacheTitle">${t('cacheTitle')}</span></span><span class="tag" id="cache-coverage" data-i18n="currentSession">${t('currentSession')}</span></div>
      <div class="hero-row hero-row--tokens">
        <div class="hero-primary">
          <div class="hero-value-line"><strong class="hero-number" id="cache-hero-total">—</strong><span class="hero-unit">tok</span></div>
          <span class="hero-caption" data-i18n="sessionTotal">${t('sessionTotal')}</span>
        </div>
        <div class="hero-cost">
          <strong class="hero-cost-value" id="session-cost">—</strong>
          <span class="hero-caption" data-i18n="estimatedCost">${t('estimatedCost')}</span>
        </div>
      </div>
      <div class="split-block" id="token-split-block">
        <div class="split-head"><span class="split-title" data-i18n="tokenMix">${t('tokenMix')}</span><span class="split-hit" id="cache-detail-rate">—</span></div>
        <div class="split-bar" id="token-split-bar" aria-hidden="true"><span class="split-seg split-seg--mint" id="token-bar-read" data-nonzero="false" style="width:0%"></span><span class="split-seg split-seg--accent" id="token-bar-miss" data-nonzero="false" style="width:0%"></span><span class="split-seg split-seg--amber" id="token-bar-write" data-nonzero="false" hidden style="width:0%"></span><span class="split-seg split-seg--purple" id="token-bar-output" data-nonzero="false" style="width:0%"></span></div>
        <div class="token-legend" id="token-legend" data-cols="3">
          <div class="token-legend-item"><span class="split-legend-label"><i class="legend-dot legend-dot--mint" aria-hidden="true"></i><span data-i18n="cacheRead">${t('cacheRead')}</span></span><strong class="token-legend-val" id="cache-read">—</strong></div>
          <div class="token-legend-item"><span class="split-legend-label"><i class="legend-dot legend-dot--accent" aria-hidden="true"></i><span data-i18n="cacheMissShort">${t('cacheMissShort')}</span></span><strong class="token-legend-val" id="cache-miss">—</strong></div>
          <div class="token-legend-item" id="cache-write-row" hidden><span class="split-legend-label"><i class="legend-dot legend-dot--amber" aria-hidden="true"></i><span data-i18n="cacheWrite">${t('cacheWrite')}</span></span><strong class="token-legend-val" id="cache-write">—</strong></div>
          <div class="token-legend-item token-legend-item--end"><span class="split-legend-label"><i class="legend-dot legend-dot--purple" aria-hidden="true"></i><span data-i18n="cacheOutput">${t('cacheOutput')}</span></span><strong class="token-legend-val" id="cache-output">—</strong></div>
        </div>
      </div>
      <div class="subagent-strip" id="subagent-rollup-strip" hidden>
        <div class="subagent-strip-left">${svg('branch')}<span id="subagent-rollup-text">—</span></div>
        <div class="subagent-strip-right"><span class="subagent-strip-label" data-i18n="taskTotalShort">${t('taskTotalShort')}</span><strong class="subagent-strip-cost" id="task-total-cost">—</strong></div>
      </div>
      <div id="model-mix-compact" class="model-mix-compact" data-signature="hidden" hidden><div class="model-mix-head"><span data-i18n="modelMixCompactTitle">${t('modelMixCompactTitle')}</span><span class="tag" id="model-mix-count"></span></div><div class="model-mix-body"><svg class="model-mix-svg" id="model-mix-svg" viewBox="0 0 36 36" aria-hidden="true"><circle class="model-mix-track" cx="18" cy="18" r="14"></circle></svg><div class="model-mix-legend" id="model-mix-legend"></div></div></div>
      <p class="footnote" id="cache-note" hidden></p>
    </section><section class="card context-card" id="context-card" role="region" data-i18n-aria="context" hidden>
      <div class="heading"><span>${svg('context')}<span data-i18n="context">Context window</span></span></div>
      <strong id="context-summary">—</strong><p id="context-tokens">—</p>
      <div class="track" role="progressbar" data-i18n-aria="context" id="context-track"><i id="context-fill"></i></div>
      <dl><div><dt data-i18n="contextModel">Sampled model</dt><dd id="context-model">—</dd></div></dl>
      <div class="heading quota-heading"><span data-i18n="group">Quota group</span><div class="toolbar"><button class="group-trigger" data-i18n-aria="group" aria-haspopup="listbox" aria-expanded="false">Quota ▾</button><div class="group-menu" role="listbox" data-i18n-aria="selectGroup" hidden></div><button class="refresh" data-i18n-aria="refresh" aria-label="Refresh quota" title="Refresh quota"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 6a5.1 5.1 0 1 0 .1 4M12.8 2.5V6H9.2"/></svg></button></div></div>
      <div class="quota-details">${quotaSections}</div>
    </section>`;
}

export function toggleHidden(el: HTMLElement | null | undefined, hidden: boolean): void {
  setHidden(el as { hidden: boolean } | null | undefined, hidden);
}

export function cardVisibility(element: HTMLElement, visible: boolean): void {
  if (visible) {
    toggleHidden(element, false);
    if (element.hasAttribute('popover') && !element.matches(':popover-open')) {
      element.showPopover();
    }
  } else {
    if (element.hasAttribute('popover') && element.matches(':popover-open')) {
      element.hidePopover();
    }
    toggleHidden(element, true);
  }
}

export function positionGuidePopover(root: ShadowRoot | null): void {
  const tip = root?.getElementById('language-guide') as HTMLElement | null;
  const button = root?.querySelector<HTMLElement>('[data-card="context"]');
  if (!tip || tip.hidden || !button || button.hidden) return;
  const rect = button.getBoundingClientRect();
  const width = Math.min(244, innerWidth - 24);
  setStyle(tip, 'width', `${width}px`);
  const left = Math.max(12, Math.min(innerWidth - width - 12, rect.left + rect.width / 2 - width / 2));
  setStyle(tip, 'left', `${left}px`);
  setStyle(tip, '--guide-anchor', `${Math.max(16, Math.min(width - 16, rect.left + rect.width / 2 - left))}px`);
  const curHeight = tip.offsetHeight;
  const above = rect.top - 22;
  const below = innerHeight - rect.bottom - 22;
  const height = tip.scrollHeight + curHeight - tip.clientHeight;
  const useAbove = height <= above || above >= below;
  const maxH = Math.max(80, useAbove ? above : below);
  const nextMax = `${maxH}px`;
  const prevMax = tip.style.getPropertyValue('max-height');
  setStyle(tip, 'max-height', nextMax);
  const tipH = prevMax !== nextMax ? tip.offsetHeight : Math.min(height, maxH);
  setStyle(tip, 'top', `${Math.max(12, useAbove ? rect.top - tipH - 10 : rect.bottom + 10)}px`);
  setAttr(tip, 'data-side', useAbove ? 'above' : 'below');
}

export function positionCardPopover(root: ShadowRoot | null, cardName: string | null): void {
  positionGuidePopover(root);
  if (!root || !cardName) return;
  const button = root.querySelector<HTMLElement>(`[data-card="${cardName}"]`);
  const card = root.getElementById(`${cardName}-card`) as HTMLElement | null;
  if (!button || !card) return;
  const rect = button.getBoundingClientRect();
  const width = Math.min(324, window.innerWidth - 24);
  setStyle(card, 'width', `${width}px`);
  const roomAbove = rect.top - 21;
  const roomBelow = window.innerHeight - rect.bottom - 21;
  setStyle(card, 'overflow-y', 'auto');
  setStyle(
    card,
    'left',
    `${Math.min(window.innerWidth - width - 12, Math.max(12, rect.left + rect.width / 2 - width / 2))}px`,
  );
  // scrollHeight includes clipped content. Expanding maxHeight to measure it
  // on every poll used to reset scrollTop and then shrink the card again.
  const curHeight = card.offsetHeight;
  const height = card.scrollHeight + curHeight - card.clientHeight;
  const useAbove = height <= roomAbove || roomAbove >= roomBelow;
  const maxH = Math.max(80, useAbove ? roomAbove : roomBelow);
  const nextMax = `${maxH}px`;
  const prevMax = card.style.getPropertyValue('max-height');
  setStyle(card, 'max-height', nextMax);
  const cardH = prevMax !== nextMax ? card.offsetHeight : Math.min(height, maxH);
  setStyle(card, 'top', `${Math.max(12, useAbove ? rect.top - cardH - 9 : rect.bottom + 9)}px`);
}

export function localizeWidgetTree(
  root: ShadowRoot,
  node: HTMLElement,
  language: WidgetLanguage,
  preferences: PreferencesConnection,
  updateMenu: UpdateMenuHandle | null,
  updateGuide: () => void,
): void {
  const t = language.t;
  setAttr(node, 'lang', language.language);
  for (const e of root.querySelectorAll<HTMLElement>('[data-i18n]')) {
    const value = t(e.dataset.i18n || '');
    if (e.textContent !== value) e.textContent = value;
  }
  for (const e of root.querySelectorAll<HTMLElement>('[data-i18n-aria]')) {
    setAttr(e, 'aria-label', t(e.dataset.i18nAria || ''));
  }
  for (const e of root.querySelectorAll<HTMLElement>('[data-i18n-aria][title]')) {
    setAttr(e, 'title', t(e.dataset.i18nAria || ''));
  }
  for (const button of root.querySelectorAll<HTMLElement>('[data-language-choice]')) {
    setAttr(button, 'aria-pressed', button.dataset.languageChoice === language.language);
    setAttr(button, 'data-save-failed', preferences.error);
    setAttr(button, 'title', preferences.error ? t('languageSaveFailed') : button.textContent);
  }
  setText(root.getElementById('language-save-note'), preferences.error ? t('languageSaveFailed') : '');
  setText(root.getElementById('usage-today-label'), t('usageToday'));
  setText(root.getElementById('usage-month-label'), t('usageMonth'));
  setText(root.getElementById('usage-open-label'), t('viewUsageStats'));
  setText(root.getElementById('sidebar-open-label'), t('openSidebar'));
  updateMenu?.localize();
  updateGuide();
}

export function parkUsageModalNode(
  node: HTMLElement | null,
  usageDashboard: UsageDashboardHandle | null,
): boolean {
  if (!usageDashboard?.isOpen || !node) return false;
  if (!node.isConnected || !node.getClientRects().length) {
    node.dataset.layout = 'blocked';
    document.body.append(node);
    usageDashboard.restoreModal();
  }
  return true;
}

export function prepareComposerMatch(
  found: ComposerMatch,
  previous: ComposerMatch | null,
  captureNative: (f: ComposerMatch) => ComposerMatch['native'],
  nativeReserve: ((f: ComposerMatch) => number) | undefined,
): ComposerMatch {
  found.native =
    previous?.branch === found.branch && previous?.anchor === found.anchor
      ? previous.native
      : captureNative(found);
  if (found.kind === 'ide' && found.native && nativeReserve) {
    found.native.reserve = nativeReserve(found);
  }
  return found;
}

export function reattachWidgetNode(params: {
  node: HTMLElement;
  found: ComposerMatch;
  theme: WidgetThemeFactory;
  themeController: WidgetThemeController | null;
  hostTheme: Parameters<WidgetThemeController['setHostTheme']>[0];
  resetDensity: () => void;
  hideCards: () => void;
  observeComposer: () => void;
  fit: () => void;
  position: () => void;
}): WidgetThemeController {
  const { node, found, theme, themeController, hostTheme } = params;
  params.resetDensity();
  params.hideCards();
  found.row.insertBefore(node, found.branch.nextSibling);
  params.observeComposer();
  themeController?.dispose();
  const nextTheme = theme.attach(node, { embedded: true });
  if (hostTheme) nextTheme.setHostTheme(hostTheme);
  params.fit();
  params.position();
  return nextTheme;
}
