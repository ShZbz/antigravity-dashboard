import type { UsageBucketCounts } from '../../contracts/index.ts';
import type { CostBreakdownResult } from '../../shared/pricing.ts';
import { modelCostInBucket, modelsMapCostInBucket } from './aggregator.ts';
import { buildProjectIndexMap, formatProjectDisplayName } from '../shared/privacy.ts';
import { createDomNode } from './dom-shell.ts';
import { modelLabel, type UsagePalette } from './palette.ts';
import type { UsageDomContext, UsageTotalsResult } from './types.ts';

export interface TooltipController {
  show(bucket: UsageTotalsResult, target: Element, activeItem?: string | null): void;
  showNodes(target: Element, nodes: readonly Node[]): void;
  hide(): void;
  highlightItem(item: string | null): void;
  invalidateHighlightCache(): void;
  bindBucket(button: HTMLButtonElement, bucket: UsageTotalsResult, onSelect: (bucket: UsageTotalsResult) => void): void;
}

export function createTooltipController(ctx: UsageDomContext, palette: UsagePalette): TooltipController {
  const { $, dialog, state, options, w, full, compactNum, formatMoney } = ctx;
  let tipTarget: Element | null = null;
  let tipItem: string | null = null;
  let highlightCachePlot: HTMLElement | null = null;
  let highlightCacheDim: string | null = null;
  const highlightMap = new Map<string, HTMLElement[]>();
  let activeHighlighted: HTMLElement[] = [];

  const invalidateHighlightCache = (): void => {
    highlightCachePlot = null;
    highlightCacheDim = null;
    highlightMap.clear();
    activeHighlighted = [];
  };

  const bucketModelCost = (bucket: UsageTotalsResult, model: string): CostBreakdownResult =>
    modelCostInBucket(bucket, model, state.customModelPrices, true);

  const bucketModelsMapCost = (
    modelsMap: Record<string, UsageBucketCounts> | undefined,
    totalTokens: number,
  ): CostBreakdownResult => modelsMapCostInBucket(modelsMap, totalTokens, state.customModelPrices);

  const highlightItem = (item: string | null): void => {
    const plot = $('plot');
    if (!plot) return;
    if (!item && activeHighlighted.length === 0 && !plot.dataset.highlight) return;
    for (let i = 0; i < activeHighlighted.length; i++) {
      delete activeHighlighted[i].dataset.highlight;
    }
    activeHighlighted = [];
    if (!item) {
      delete plot.dataset.highlight;
      return;
    }
    plot.dataset.highlight = item;
    const dim = state.dimension;
    if (highlightCachePlot !== plot || highlightCacheDim !== dim) {
      highlightMap.clear();
      const attr = dim === 'user' ? 'user' : dim === 'project' ? 'project' : 'model';
      for (const bar of plot.querySelectorAll<HTMLElement>('.bar-segment')) {
        const key = bar.dataset[attr];
        if (!key) continue;
        let list = highlightMap.get(key);
        if (!list) {
          list = [];
          highlightMap.set(key, list);
        }
        list.push(bar);
      }
      highlightCachePlot = plot;
      highlightCacheDim = dim;
    }
    const matched = highlightMap.get(item);
    if (matched) {
      for (let i = 0; i < matched.length; i++) {
        matched[i].dataset.highlight = 'true';
      }
      activeHighlighted = matched;
    }
  };

  const hidePopoverIfOpen = (tip: HTMLElement): void => {
    try {
      if (typeof tip.hidePopover === 'function' && tip.matches(':popover-open')) tip.hidePopover();
    } catch {
      // Ignore if Popover API is unavailable or element is disconnected.
    }
  };

  const revealTip = (tip: HTMLElement, target: Element): void => {
    tip.hidden = false;
    try {
      if (tip.isConnected && typeof tip.showPopover === 'function' && !tip.matches(':popover-open')) {
        tip.showPopover();
      }
    } catch {
      // Ignore if Popover API is unavailable or element cannot enter top layer.
    }
    const anchor = target.classList?.contains('bar-column') ? target.querySelector('.stack') || target : target;
    const rect = anchor.getBoundingClientRect();
    const bounds = dialog.getBoundingClientRect();
    const r = tip.getBoundingClientRect();
    const left = Math.max(
      bounds.left + 12,
      Math.min(bounds.right - r.width - 12, rect.left + rect.width / 2 - r.width / 2),
    );
    const aboveTop = rect.top - r.height - 10;
    const top =
      aboveTop >= bounds.top + 12
        ? aboveTop
        : Math.min(bounds.bottom - r.height - 12, Math.max(bounds.top + 12, rect.bottom + 10));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };

  const hide = (): void => {
    const tip = $('tip');
    if (tip) {
      hidePopoverIfOpen(tip);
      tip.hidden = true;
    }
    tipTarget = null;
    tipItem = null;
    highlightItem(null);
  };

  const show = (bucket: UsageTotalsResult, target: Element, activeItem: string | null = null): void => {
    const tip = $('tip');
    if (!tip) return;
    if (!tip.hidden && tipTarget === target && tipItem === activeItem) return;
    tipTarget = target;
    tipItem = activeItem;
    highlightItem(activeItem);

    const hasModels = Object.keys(bucket.models || {}).length > 0;
    const hasUsers = Object.keys(bucket.users || {}).length > 0;
    const hasProjects = Object.keys(bucket.projects || {}).length > 0;
    const isDetails = state.tab === 'details';
    const showProject = isDetails && state.dimension === 'project' && (hasProjects || !hasModels);
    const showUser = !showProject && isDetails && state.dimension === 'user' && (hasUsers || !hasModels);
    const showModel = !showProject && !showUser;
    const activeModelViewMode = isDetails ? state.modelViewMode : 'simple';

    const projectEntries = showProject
      ? Object.entries(bucket.projects || {}).map(([pKey, r]) => ({
          pKey,
          r,
          cost: bucketModelsMapCost(bucket.projectModels?.[pKey], r.total),
        }))
      : [];
    const userEntries = showUser
      ? Object.entries(bucket.users || {}).map(([u, r]) => ({
          u,
          r,
          cost: bucketModelsMapCost(bucket.userModels?.[u], r.total),
        }))
      : [];
    const modelEntries = showModel
      ? Object.entries(bucket.models || {}).map(([model, r]) => ({
          model,
          r,
          cost: bucketModelCost(bucket, model),
        }))
      : [];

    let totalCostUsd = 0;
    let hasUnpriced = false;
    let hasPriced = false;
    const activeEntries: ReadonlyArray<{ r: UsageBucketCounts; cost: CostBreakdownResult }> = showProject
      ? projectEntries
      : showUser
        ? userEntries
        : modelEntries;
    for (const entry of activeEntries) {
      totalCostUsd += entry.cost.costUsd;
      if (!entry.cost.complete) hasUnpriced = true;
      if (entry.cost.costUsd > 0 || (entry.r.total > 0 && entry.cost.complete)) hasPriced = true;
    }

    const allUnpriced =
      bucket.total > 0 &&
      totalCostUsd === 0 &&
      (hasUnpriced || activeEntries.length === 0) &&
      !hasPriced;
    const totalCostText = allUnpriced ? formatMoney(0, { unpriced: true }) : formatMoney(totalCostUsd, { approx: true });
    const tipNodes: Node[] = [
      createDomNode('div', 'tip-title', bucket.from === bucket.to ? bucket.from : `${bucket.from} – ${bucket.to}`),
      createDomNode('strong', '', `${full(bucket.total)} Token`),
      createDomNode('div', 'tip-cost', totalCostText),
    ];
    if (bucket.requestsKnown !== false) {
      tipNodes.push(createDomNode('div', 'muted', w(`${bucket.requests} 次请求`, `${bucket.requests} requests`)));
    }
    tip.replaceChildren(...tipNodes);

    const useCostShare = state.tab === 'details' && state.chartMetric === 'cost';
    const formatEntryAmount = (r: UsageBucketCounts, cost: CostBreakdownResult): HTMLSpanElement => {
      const costStr =
        !cost.complete && cost.costUsd === 0 && r.total > 0
          ? formatMoney(0, { unpriced: true })
          : formatMoney(cost.costUsd, { compact: true });
      const shareStr = useCostShare
        ? totalCostUsd > 0
          ? `${((cost.costUsd / totalCostUsd) * 100).toFixed(1)}%`
          : '0%'
        : bucket.total
          ? `${((r.total / bucket.total) * 100).toFixed(1)}%`
          : '0%';
      const primary = useCostShare ? `${costStr} · ${compactNum(r.total)}` : `${compactNum(r.total)} · ${costStr}`;
      const amount = createDomNode('span', '', primary);
      amount.append(createDomNode('span', 'model-share', shareStr));
      return amount;
    };

    if (showProject) {
      const projMeta = new Map((state.projectOverview?.projects || []).map((p) => [p.projectKey, p]));
      const projectIndexMap = state.hideAccountInfo
        ? buildProjectIndexMap(state.projectOverview?.projects, state.value?.manualEntries)
        : new Map<string, number>();
      projectEntries.sort((a, b) =>
        useCostShare ? b.cost.costUsd - a.cost.costUsd || b.r.total - a.r.total : b.r.total - a.r.total,
      );
      for (const { pKey, r, cost } of projectEntries) {
        const meta = projMeta.get(pKey);
        const row = createDomNode('div', `tip-model${activeItem ? (activeItem === pKey ? ' active' : ' dimmed') : ''}`);
        const label = createDomNode('span');
        const dot = createDomNode('i', 'dot');
        dot.style.setProperty('--model-color', palette.projectColor(pKey));
        const projLabel = formatProjectDisplayName({
          projectKey: pKey,
          name: meta?.name,
          kind: meta?.kind,
          hideAccountInfo: state.hideAccountInfo,
          projectIndexMap,
          lang: options.language.language,
        });
        label.append(dot, document.createTextNode(projLabel));
        row.append(label, formatEntryAmount(r, cost));
        tip.append(row);
      }
    } else if (showUser) {
      userEntries.sort((a, b) =>
        useCostShare ? b.cost.costUsd - a.cost.costUsd || b.r.total - a.r.total : b.r.total - a.r.total,
      );
      for (const { u, r, cost } of userEntries) {
        const row = createDomNode('div', `tip-model${activeItem ? (activeItem === u ? ' active' : ' dimmed') : ''}`);
        const label = createDomNode('span');
        const dot = createDomNode('i', 'dot');
        dot.style.setProperty('--model-color', palette.userColor(u));
        if (u === 'legacy') dot.classList.add('legacy');
        label.append(dot, document.createTextNode(palette.userDisplayName(u, state.value, w, state.hideAccountInfo)));
        row.append(label, formatEntryAmount(r, cost));
        tip.append(row);
      }
    } else {
      modelEntries.sort((a, b) =>
        useCostShare
          ? b.cost.costUsd - a.cost.costUsd || b.r.total - a.r.total
          : b.r.total - a.r.total,
      );
      for (const { model, r, cost } of modelEntries) {
        const row = createDomNode('div', `tip-model${activeItem ? (activeItem === model ? ' active' : ' dimmed') : ''}`);
        const label = createDomNode('span');
        const dot = createDomNode('i', 'dot');
        dot.style.setProperty('--model-color', palette.modelColor(model, activeModelViewMode));
        label.append(dot, document.createTextNode(modelLabel(model, activeModelViewMode)));
        row.append(label, formatEntryAmount(r, cost));
        tip.append(row);
      }
    }

    revealTip(tip, target);
  };

  const bindBucket = (
    button: HTMLButtonElement,
    bucket: UsageTotalsResult,
    onSelect: (selected: UsageTotalsResult) => void,
  ): void => {
    button.setAttribute('aria-label', `${bucket.from === bucket.to ? bucket.from : `${bucket.from} – ${bucket.to}`}: ${full(bucket.total)} Token`);
    button.addEventListener('pointerenter', () => show(bucket, button));
    button.addEventListener('pointerleave', hide);
    button.addEventListener('focus', () => show(bucket, button));
    button.addEventListener('blur', hide);
    button.addEventListener('pointermove', (event) => {
      const seg = (event.target as Element | null)?.closest?.('.bar-segment') as HTMLElement | null;
      const item =
        state.dimension === 'user'
          ? seg?.dataset.user || null
          : state.dimension === 'project'
            ? seg?.dataset.project || null
            : seg?.dataset.model || null;
      show(bucket, button, item);
    });
    button.addEventListener('click', () => onSelect(bucket));
  };

  const showNodes = (target: Element, nodes: readonly Node[]): void => {
    const tip = $('tip');
    if (!tip) return;
    tipTarget = target;
    tipItem = null;
    tip.replaceChildren(...nodes);
    revealTip(tip, target);
  };

  return { show, showNodes, hide, highlightItem, invalidateHighlightCache, bindBucket };
}
