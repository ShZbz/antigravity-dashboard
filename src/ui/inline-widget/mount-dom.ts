import type {
  CostPreferences,
  InlineCardVisibility,
  QuotaGroup,
  UsageSummarySnapshot,
  UsageTotalsModelCounts,
} from '../../contracts/index.ts';
import { setAttr, setText } from '../../shared/dom.ts';
import { formatCompactTokens, formatExactTokens } from '../shared/session-view-model.ts';
import type { CardInteractionController } from './card-interactions.ts';
import { buildWidgetShellMarkup, toggleHidden } from './cards.ts';
import { WIDGET_CONTAINER_ID } from './composer-probe.ts';
import inlineCss from './inline.css';
import type { LanguageGuideController } from './language-guide.ts';
import { renderGroupSelector, renderModelDonut, renderQuotaSection, selectQuotaGroup } from './model-donut.ts';
import type { WidgetPollingState } from './polling-state.ts';
import {
  formatEstimatedCostFromMap,
  renderSpeedContextCacheCards,
  resolveEffectiveCostPreferences,
} from './speed-card.ts';
import type {
  ComposerMatch,
  UpdateMenuHandle,
  UsageDashboardHandle,
  WidgetBridgeApi,
  WidgetLanguage,
  WidgetSurface,
  WidgetThemeController,
  WidgetThemeFactory,
  WidgetWindow,
} from './types.ts';

export interface MountShadowDomOptions {
  win: WidgetWindow;
  found: ComposerMatch;
  theme: WidgetThemeFactory;
  language: WidgetLanguage;
  surface: WidgetSurface | undefined;
  bridgeHost: WidgetBridgeApi;
  setMarkup: (element: Element | ShadowRoot, markup: string) => void;
  cards: CardInteractionController;
  guide: LanguageGuideController;
  polling: WidgetPollingState;
  onObserveComposer: () => void;
  onOpenUsage?: (trigger: Element | null) => boolean | void;
}

export interface MountedShadowHandles {
  node: HTMLElement;
  root: ShadowRoot;
  themeController: WidgetThemeController;
  updateMenu: UpdateMenuHandle | null;
  usageDashboard: UsageDashboardHandle | null;
}

export function mountWidgetShadowDom(options: MountShadowDomOptions): MountedShadowHandles {
  const {
    win,
    found,
    theme,
    language,
    bridgeHost,
    setMarkup,
    cards,
    polling,
    onObserveComposer,
  } = options;

  const node = document.createElement('div');
  node.id = WIDGET_CONTAINER_ID;
  node.dataset.scope = found.kind;
  node.style.cssText =
    'display:flex;align-items:center;flex:0 1 auto;min-width:0;max-width:min(100%,var(--pulse-native-room,100%));height:28px;margin:0 5px 0 auto;position:relative;';
  const root = node.attachShadow({ mode: 'open' });
  setMarkup(root, buildWidgetShellMarkup(theme.shadowCss(), inlineCss, language));
  found.row.insertBefore(node, found.branch.nextSibling);

  for (const card of root.querySelectorAll('.card')) {
    const note = document.createElement('p');
    note.className = 'scope-note';
    note.dataset.i18n = 'subagentStats';
    card.querySelector('.heading')?.after(note);
  }

  const languageRow = document.createElement('div');
  languageRow.className = 'card-language';
  setMarkup(
    languageRow,
    '<span>Language / 语言</span><div class="language-options" role="group" aria-label="Language / 语言"><button type="button" class="language-button" id="card-language-en" data-language-choice="en">English</button><button type="button" class="language-button" id="card-language-zh" data-language-choice="zh-CN">简体中文</button></div>',
  );
  root.getElementById('context-card')?.append(languageRow);

  let updateMenu: UpdateMenuHandle | null = null;
  if (win.__agPulseUpdateFactory && typeof bridgeHost.updatePlugin === 'function') {
    updateMenu = win.__agPulseUpdateFactory({
      root,
      row: languageRow,
      language,
      setMarkup,
      request: (input) => polling.updatePlugin(input),
      onOpen: () => cards.hide(),
    });
  }

  const saveNote = document.createElement('p');
  saveNote.className = 'footnote';
  saveNote.id = 'language-save-note';
  languageRow.after(saveNote);

  const guideEl = document.createElement('section');
  guideEl.className = 'language-guide';
  guideEl.id = 'language-guide';
  guideEl.hidden = true;
  guideEl.setAttribute('role', 'region');
  guideEl.setAttribute('aria-label', 'Language / 语言');
  setMarkup(
    guideEl,
    '<div class="guide-heading"><strong>Language <span>/ 语言</span></strong><button type="button" id="guide-close" aria-label="Dismiss language tip / 关闭语言提示" title="Dismiss / 关闭">×</button></div><button type="button" id="guide-open"><span><span>Switch in context details</span><span lang="zh-CN">在上下文详情中切换语言</span></span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h9M8 4l4 4-4 4"/></svg></button><p class="footnote" id="guide-save-note"></p>',
  );
  root.append(guideEl);

  // Escape ancestor stacking/paint contexts; ordinary z-index cannot do this.
  if (typeof HTMLElement.prototype.showPopover === 'function') {
    for (const card of root.querySelectorAll('.card')) card.setAttribute('popover', 'manual');
  }
  if (typeof guideEl.showPopover === 'function') guideEl.setAttribute('popover', 'manual');

  const themeController = theme.attach(node, { embedded: true });
  polling.report('mounted', { editorFound: true, composerFound: true });
  onObserveComposer();
  cards.bindShadowInteractions(root, node);

  const canOpenUsage =
    typeof win.__agPulseUsageFactory === 'function' ||
    typeof bridgeHost.loadUsageUi === 'function';
  if (canOpenUsage) {
    const section = document.createElement('div');
    section.id = 'usage-entry';
    section.hidden = true;
    setMarkup(
      section,
      '<dl class="usage-summary"><div><dt id="usage-today-label"></dt><dd><span class="usage-tokens-line"><strong id="usage-today">—</strong><span class="usage-unit">tok</span></span><span class="usage-cost" id="usage-today-cost">—</span></dd></div><div><dt id="usage-month-label"></dt><dd><span class="usage-tokens-line"><strong id="usage-month">—</strong><span class="usage-unit">tok</span></span><span class="usage-cost" id="usage-month-cost">—</span></dd></div></dl><button type="button" id="open-usage" class="card-footer-btn"><span id="usage-open-label"></span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg></button>',
    );
    root.getElementById('cache-card')?.append(section);
    root.getElementById('open-usage')?.addEventListener('click', () => {
      const trigger = root.querySelector('[data-card=cache]') ?? null;
      options.onOpenUsage?.(trigger);
    });
  }

  return { node, root, themeController, updateMenu, usageDashboard: null };
}

const FORBIDDEN_USAGE_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function addUsageDayModels(
  target: Record<string, UsageTotalsModelCounts>,
  dayModels: UsageSummarySnapshot['days'][number]['models'] | undefined,
): void {
  if (!dayModels || typeof dayModels !== 'object') return;
  for (const [rawModel, counts] of Object.entries(dayModels)) {
    if (!counts || typeof counts !== 'object' || FORBIDDEN_USAGE_MODEL_KEYS.has(rawModel)) continue;
    const uncached = typeof counts.uncached === 'number' && Number.isFinite(counts.uncached) && counts.uncached > 0 ? counts.uncached : 0;
    const cacheRead = typeof counts.cacheRead === 'number' && Number.isFinite(counts.cacheRead) && counts.cacheRead > 0 ? counts.cacheRead : 0;
    const cacheWrite = typeof counts.cacheWrite === 'number' && Number.isFinite(counts.cacheWrite) && counts.cacheWrite > 0 ? counts.cacheWrite : 0;
    const output = typeof counts.output === 'number' && Number.isFinite(counts.output) && counts.output > 0 ? counts.output : 0;
    const total = typeof counts.total === 'number' && Number.isFinite(counts.total) && counts.total > 0 ? counts.total : 0;
    if (uncached + cacheRead + cacheWrite + output + total === 0) continue;
    const prev = target[rawModel];
    if (prev) {
      prev.uncached += uncached;
      prev.cacheRead += cacheRead;
      prev.cacheWrite += cacheWrite;
      prev.output += output;
      prev.total += total;
    } else {
      target[rawModel] = { uncached, cacheRead, cacheWrite, output, total };
    }
  }
}

interface PeriodModelsResult {
  todayModels: Record<string, UsageTotalsModelCounts> | undefined;
  monthModels: Record<string, UsageTotalsModelCounts> | undefined;
}

interface PeriodModelsCacheEntry {
  usageRef: UsageSummarySnapshot;
  updatedAt: string;
  today: string;
  daysLength: number;
  viewScope: string;
  todayTokens: number;
  monthTokens: number;
  result: {
    todayModels: Record<string, UsageTotalsModelCounts>;
    monthModels: Record<string, UsageTotalsModelCounts>;
  };
}

let cachedPeriodModels: PeriodModelsCacheEntry | null = null;

function resolvePeriodModels(
  usage: UsageSummarySnapshot | null | undefined,
  usageTotals: NonNullable<WidgetPollingState['data']>['usageTotals'],
): PeriodModelsResult {
  const hasCompleteTotals = Boolean(
    usageTotals &&
      usageTotals.todayModels &&
      typeof usageTotals.todayModels === 'object' &&
      usageTotals.monthModels &&
      typeof usageTotals.monthModels === 'object',
  );
  if (
    hasCompleteTotals &&
    (!usage ||
      (usageTotals!.todayTokens === usage.todayTokens &&
        usageTotals!.monthTokens === usage.monthTokens))
  ) {
    return {
      todayModels: usageTotals!.todayModels,
      monthModels: usageTotals!.monthModels,
    };
  }
  if (usage && Array.isArray(usage.days) && typeof usage.today === 'string' && usage.today.length >= 7) {
    const updatedAt = typeof usage.updatedAt === 'string' ? usage.updatedAt : '';
    const today = usage.today;
    const daysLength = usage.days.length;
    const viewScope = usage.viewScope ?? '';
    const todayTokens = usage.todayTokens;
    const monthTokens = usage.monthTokens;
    if (
      cachedPeriodModels &&
      cachedPeriodModels.today === today &&
      cachedPeriodModels.daysLength === daysLength &&
      cachedPeriodModels.viewScope === viewScope &&
      cachedPeriodModels.todayTokens === todayTokens &&
      cachedPeriodModels.monthTokens === monthTokens &&
      (updatedAt ? cachedPeriodModels.updatedAt === updatedAt : cachedPeriodModels.usageRef === usage)
    ) {
      return cachedPeriodModels.result;
    }
    const monthPrefix = today.slice(0, 7);
    const todayModels: Record<string, UsageTotalsModelCounts> = {};
    const monthModels: Record<string, UsageTotalsModelCounts> = {};
    for (const day of usage.days) {
      if (!day || typeof day.date !== 'string') continue;
      if (day.date === today) addUsageDayModels(todayModels, day.models);
      if (day.date.slice(0, 7) === monthPrefix && day.date <= today) {
        addUsageDayModels(monthModels, day.models);
      }
    }
    const result = { todayModels, monthModels };
    cachedPeriodModels = {
      usageRef: usage,
      updatedAt,
      today,
      daysLength,
      viewScope,
      todayTokens,
      monthTokens,
      result,
    };
    return result;
  }
  return {
    todayModels: usageTotals?.todayModels,
    monthModels: usageTotals?.monthModels,
  };
}

export function renderWidgetTree(params: {
  node?: HTMLElement | null;
  root: ShadowRoot;
  polling: WidgetPollingState;
  usageDashboard: UsageDashboardHandle | null;
  cards: CardInteractionController;
  chosen: string | null;
  composer: ComposerMatch | null;
  surface: WidgetSurface | undefined;
  language: WidgetLanguage;
  cardVisibility?: InlineCardVisibility;
  costPreferences?: CostPreferences;
  onSelectGroup: (groupId: string, trigger: HTMLElement | null) => void;
  onAfterRender: (group: QuotaGroup | undefined) => void;
}): QuotaGroup | undefined {
  const { node, root, polling, usageDashboard, cards, chosen, composer, surface, language, cardVisibility } = params;
  const data = polling.data;
  if (!data) return undefined;
  polling.syncConversation();
  const costPrefs = resolveEffectiveCostPreferences(params.costPreferences, data.preferences);

  const usageEntry = root.getElementById('usage-entry');
  if (usageEntry || usageDashboard) {
    const usageSummary = data.usage ?? data.usageTotals;
    toggleHidden(usageEntry, !usageSummary);
    const todayEl = root.getElementById('usage-today');
    const monthEl = root.getElementById('usage-month');
    const todayVal = usageSummary?.todayTokens;
    const monthVal = usageSummary?.monthTokens;
    setText(todayEl, formatCompactTokens(todayVal));
    setAttr(
      todayEl,
      'title',
      typeof todayVal === 'number' && Number.isFinite(todayVal) && todayVal >= 0
        ? formatExactTokens(todayVal)
        : null,
    );
    setText(monthEl, formatCompactTokens(monthVal));
    setAttr(
      monthEl,
      'title',
      typeof monthVal === 'number' && Number.isFinite(monthVal) && monthVal >= 0
        ? formatExactTokens(monthVal)
        : null,
    );

    const { todayModels, monthModels } = resolvePeriodModels(data.usage, data.usageTotals);
    const todayCost = formatEstimatedCostFromMap(todayModels, todayVal, costPrefs, { allowZero: true });
    const monthCost = formatEstimatedCostFromMap(monthModels, monthVal, costPrefs, { allowZero: true });
    const todayCostEl = root.getElementById('usage-today-cost');
    const monthCostEl = root.getElementById('usage-month-cost');
    setText(todayCostEl, todayCost.text);
    setAttr(todayCostEl, 'title', todayCost.title || null);
    setText(monthCostEl, monthCost.text);
    setAttr(monthCostEl, 'title', monthCost.title || null);

    usageDashboard?.update(data.usage);
  }
  if (cards.hasOpenGroupMenu) return undefined;

  const groups = data.groups || [];
  const activeGroup = selectQuotaGroup(groups, chosen, composer, data);
  renderGroupSelector(root, groups, activeGroup, language, params.onSelectGroup);

  const { visibleCount } = renderSpeedContextCacheCards({
    root,
    data,
    composer,
    lastConversation: polling.lastConversation,
    surface,
    language,
    cardVisibility,
    costPreferences: costPrefs,
  });
  node?.classList.toggle('cards-all-hidden', visibleCount === 0);

  const muModels = Array.isArray(data.speed?.modelUsage?.models) ? data.speed.modelUsage.models : [];
  renderModelDonut(root, muModels, language);
  renderQuotaSection(root, activeGroup, data, composer, language);

  const dot = root.getElementById('dot');
  setAttr(dot, 'class', `dot ${data.connection}`);
  setAttr(
    dot,
    'title',
    language.t(data.connection === 'live' ? 'live' : data.connection === 'stale' ? 'stale' : 'offline'),
  );
  params.onAfterRender(activeGroup);
  return activeGroup;
}

const SIDECAR_PANEL_SELECTOR =
  '[data-testid="sidecar-iframe-slot"],[data-testid="sidecar-iframe"],[data-testid="aux-pane-split"],[data-sidecar-id]';

const COMPOSER_AND_HEADER_STRUCTURAL_SELECTOR =
  '[contenteditable="true"],[data-cascade-id],[data-testid="model-selector-trigger"],[data-testid="agent-input-box"],[id="antigravity.agentSidePanelInputBox"],[aria-label="Message input"],[data-testid="pane-titlebar-toolbar"],[data-testid="toggle-aux-sidebar"]';

const STRUCTURAL_HOST_SELECTOR = `${COMPOSER_AND_HEADER_STRUCTURAL_SELECTOR},${SIDECAR_PANEL_SELECTOR}`;

const GENERIC_INTERACTIVE_SELECTOR = 'button,[role="button"],a[href],input,select';

const IMPACT_NONE = 0;
const IMPACT_LAYOUT = 1;
const IMPACT_COMPOSER = 2;
const IMPACT_SIDEBAR = 4;
const IMPACT_ALL = IMPACT_LAYOUT | IMPACT_COMPOSER | IMPACT_SIDEBAR;
const EMPTY_SIDEBAR_TARGETS: readonly (Element | null)[] = [];

function matchesOrContains(el: Element, selector: string): boolean {
  return el.matches(selector) || (el.childElementCount !== 0 && Boolean(el.querySelector(selector)));
}

function isFloatingOverlayNode(el: Element, target: Node): boolean {
  const isPortalRoot = target === document.body || target === document.documentElement;
  const isInlineFixed = (el as HTMLElement).style?.position === 'fixed';
  if (!isPortalRoot && !isInlineFixed) return false;
  return matchesOrContains(el, GENERIC_INTERACTIVE_SELECTOR);
}

function classifyStructuralNodeList(nodes: NodeList, target: Node): number {
  let impact = IMPACT_NONE;
  for (const candidate of nodes) {
    if (candidate.nodeType !== 1) continue;
    const el = candidate as Element;
    if (matchesOrContains(el, STRUCTURAL_HOST_SELECTOR)) {
      if (matchesOrContains(el, COMPOSER_AND_HEADER_STRUCTURAL_SELECTOR)) {
        impact |= IMPACT_COMPOSER | IMPACT_LAYOUT;
      }
      if (matchesOrContains(el, SIDECAR_PANEL_SELECTOR)) {
        impact |= IMPACT_SIDEBAR;
      }
    } else if (isFloatingOverlayNode(el, target)) {
      impact |= IMPACT_LAYOUT;
    }
    if (impact === IMPACT_ALL) return IMPACT_ALL;
  }
  return impact;
}

function classifyRelevantMutation(
  record: MutationRecord,
  node: HTMLElement | null,
  headerNode: HTMLElement | null,
  composer: ComposerMatch | null,
  sidebarTargets: readonly (Element | null)[],
): number {
  const target = record.target;
  if (target === node || node?.contains(target)) return IMPACT_NONE;
  if (target === headerNode || headerNode?.contains(target)) return IMPACT_NONE;
  if (!node?.isConnected && !headerNode?.isConnected) return IMPACT_ALL;
  if ((node && !node.isConnected) || (headerNode && !headerNode.isConnected)) return IMPACT_ALL;

  const composerRow = composer?.row ?? node?.parentElement ?? null;
  const composerScope = composer?.box ?? composer?.row.parentElement ?? node?.parentElement ?? null;
  const headerScope = headerNode?.parentElement ?? null;
  const inComposerRow = Boolean(
    (node && target === node.parentElement) ||
      (composerRow && (target === composerRow || composerRow.contains(target))),
  );
  const inComposerScope =
    inComposerRow || Boolean(composerScope && (target === composerScope || composerScope.contains(target)));
  const inHeaderScope = Boolean(headerScope && (target === headerScope || headerScope.contains(target)));

  if (record.type === 'attributes') {
    const attr = record.attributeName;
    const targetEl = target.nodeType === 1 ? (target as Element) : null;
    if (attr === 'data-sidecar-id') return IMPACT_SIDEBAR;
    if (attr === 'data-cascade-id' || attr === 'contenteditable') return IMPACT_COMPOSER | IMPACT_LAYOUT;
    if (attr === 'data-testid') {
      if (targetEl?.matches(SIDECAR_PANEL_SELECTOR)) return IMPACT_SIDEBAR;
      return IMPACT_ALL;
    }

    const hitsSidebarTarget = Boolean(
      sidebarTargets.some((el) => el && (target === el || target.contains(el))),
    );

    if (attr === 'hidden' || attr === 'inert') {
      if ((node && target.contains(node)) || (headerNode && target.contains(headerNode))) {
        return IMPACT_ALL;
      }
      if (inComposerScope || inHeaderScope) return IMPACT_COMPOSER | IMPACT_LAYOUT;
      if (hitsSidebarTarget) return IMPACT_SIDEBAR;
      if (targetEl) {
        if (targetEl.matches(COMPOSER_AND_HEADER_STRUCTURAL_SELECTOR)) return IMPACT_COMPOSER | IMPACT_LAYOUT;
        if (targetEl.matches(SIDECAR_PANEL_SELECTOR)) return IMPACT_SIDEBAR;
      }
      return IMPACT_NONE;
    }

    if (attr === 'style' || attr === 'class') {
      if (targetEl) {
        if (targetEl.matches(COMPOSER_AND_HEADER_STRUCTURAL_SELECTOR)) return IMPACT_COMPOSER | IMPACT_LAYOUT;
        if (targetEl.matches(SIDECAR_PANEL_SELECTOR)) return IMPACT_SIDEBAR;
      }
      if (inComposerScope) return IMPACT_LAYOUT;
      if (inHeaderScope) return IMPACT_COMPOSER | IMPACT_LAYOUT;
      if (hitsSidebarTarget) return IMPACT_SIDEBAR;
      return IMPACT_NONE;
    }

    // Remaining observed attributes: data-tooltip-id, aria-label, role
    if (targetEl) {
      if (targetEl.matches(COMPOSER_AND_HEADER_STRUCTURAL_SELECTOR)) return IMPACT_COMPOSER | IMPACT_LAYOUT;
      if (targetEl.matches(SIDECAR_PANEL_SELECTOR)) return IMPACT_SIDEBAR;
      if ((inComposerScope || inHeaderScope) && targetEl.matches(GENERIC_INTERACTIVE_SELECTOR)) {
        return IMPACT_COMPOSER | IMPACT_LAYOUT;
      }
    }
    return IMPACT_NONE;
  }

  // childList mutation
  for (const removed of record.removedNodes) {
    if (
      removed === node ||
      removed === headerNode ||
      (removed.nodeType === 1 &&
        ((node && (removed as Element).contains(node)) ||
          (headerNode && (removed as Element).contains(headerNode))))
    ) {
      return IMPACT_ALL;
    }
  }

  const editor = composer?.editor ?? null;
  const insideEditor = Boolean(editor && (target === editor || editor.contains(target)));
  if (!insideEditor && (inComposerScope || inHeaderScope)) {
    for (const added of record.addedNodes) {
      if (added.nodeType === 1) return IMPACT_COMPOSER | IMPACT_LAYOUT;
    }
    for (const removed of record.removedNodes) {
      if (removed.nodeType === 1) return IMPACT_COMPOSER | IMPACT_LAYOUT;
    }
    if (inComposerRow) return IMPACT_LAYOUT;
    return IMPACT_NONE;
  }

  let impact = IMPACT_NONE;
  if (sidebarTargets.some((el) => el && target === el)) {
    for (const added of record.addedNodes) {
      if (added.nodeType === 1) {
        impact |= IMPACT_SIDEBAR;
        break;
      }
    }
    if (!(impact & IMPACT_SIDEBAR)) {
      for (const removed of record.removedNodes) {
        if (removed.nodeType === 1) {
          impact |= IMPACT_SIDEBAR;
          break;
        }
      }
    }
  }

  impact |= classifyStructuralNodeList(record.addedNodes, target);
  if (impact === IMPACT_ALL) return IMPACT_ALL;
  impact |= classifyStructuralNodeList(record.removedNodes, target);
  return impact;
}

const DISCOVERY_OBSERVE_OPTS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: [
    'style',
    'class',
    'hidden',
    'inert',
    'data-cascade-id',
    'data-testid',
    'data-sidecar-id',
    'data-tooltip-id',
    'aria-label',
    'role',
    'contenteditable',
  ],
};

// Once mounted, drop global style/class/role attribute churn;
// ResizeObserver on composer/aux-split + childList/structural attributes handle reflows.
const MOUNTED_OBSERVE_OPTS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: [
    'hidden',
    'inert',
    'data-cascade-id',
    'data-testid',
    'data-sidecar-id',
    'data-tooltip-id',
    'aria-label',
    'contenteditable',
  ],
};

export type HostLifecycleUnbind = (() => void) & {
  syncObserverMode: () => void;
};

export function bindHostLifecycleListeners(params: {
  getNode: () => HTMLElement | null;
  getHeaderNode?: () => HTMLElement | null;
  getComposer?: () => ComposerMatch | null;
  getSidebarTargets?: () => readonly (Element | null)[];
  expectsHeader?: boolean;
  shouldTrackScroll?: () => boolean;
  scheduleLayout: (dirtyComposer?: boolean, forceFit?: boolean) => void;
  onSidebarMutation?: () => void;
  hideCards: () => void;
}): HostLifecycleUnbind {
  const {
    getNode,
    getHeaderNode,
    getComposer,
    getSidebarTargets,
    expectsHeader = false,
    shouldTrackScroll,
    scheduleLayout,
    onSidebarMutation,
    hideCards,
  } = params;
  let observerMode: 'discovery' | 'mounted' | null = null;
  let disposed = false;

  const isFullyMounted = (node: HTMLElement | null, headerNode: HTMLElement | null): boolean =>
    Boolean(node?.isConnected) && (!expectsHeader || Boolean(headerNode?.isConnected));

  const observer = new MutationObserver((records) => {
    const node = getNode();
    const headerNode = getHeaderNode?.() ?? null;
    syncObserverMode();
    if (!node?.isConnected && !headerNode?.isConnected) {
      if (records.length > 0) {
        onSidebarMutation?.();
        scheduleLayout(true, true);
      }
      return;
    }
    if ((node && !node.isConnected) || (headerNode && !headerNode.isConnected)) {
      onSidebarMutation?.();
      scheduleLayout(true, true);
      return;
    }
    const composer = getComposer?.() ?? null;
    const sidebarTargets = getSidebarTargets?.() ?? EMPTY_SIDEBAR_TARGETS;
    let impact = IMPACT_NONE;
    for (const record of records) {
      impact |= classifyRelevantMutation(record, node, headerNode, composer, sidebarTargets);
      if (impact === IMPACT_ALL) break;
    }
    if (impact === IMPACT_NONE) return;
    if (impact & IMPACT_SIDEBAR) {
      onSidebarMutation?.();
    }
    if (impact & IMPACT_COMPOSER) {
      scheduleLayout(true, true);
    } else if (impact & IMPACT_LAYOUT) {
      scheduleLayout(false, true);
    } else if (impact & IMPACT_SIDEBAR) {
      scheduleLayout(false, false);
    }
  });

  const syncObserverMode = (): void => {
    if (disposed || !document.documentElement) return;
    const nextMode = isFullyMounted(getNode(), getHeaderNode?.() ?? null) ? 'mounted' : 'discovery';
    if (nextMode === observerMode) return;
    observerMode = nextMode;
    observer.disconnect();
    observer.observe(
      document.documentElement,
      nextMode === 'mounted' ? MOUNTED_OBSERVE_OPTS : DISCOVERY_OBSERVE_OPTS,
    );
  };
  syncObserverMode();

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') hideCards();
  };
  const onPointer = (e: PointerEvent): void => {
    const node = getNode();
    if (node && !e.composedPath().includes(node)) hideCards();
  };
  const onResize = (): void => {
    scheduleLayout(false, false);
  };
  const onScroll = (): void => {
    const node = getNode();
    if (!node?.isConnected) {
      scheduleLayout(true, true);
    } else if (shouldTrackScroll?.()) {
      scheduleLayout(false, false);
    }
  };
  document.addEventListener('keydown', onKey);
  document.addEventListener('pointerdown', onPointer);
  window.addEventListener('resize', onResize, { passive: true });
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });

  const unbind = (): void => {
    disposed = true;
    observer.disconnect();
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('pointerdown', onPointer);
    document.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onResize);
  };
  return Object.assign(unbind, { syncObserverMode });
}
