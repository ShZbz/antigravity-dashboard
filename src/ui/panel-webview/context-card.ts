import { createEl, setAttr, setHidden, setStyle, setText } from '../../shared/dom.ts';
import { compact, count } from '../../shared/format.ts';
import {
  bindInteractiveDonutEvents,
  clampRatio,
  syncInteractiveDonutFocus,
  type DonutFocusState,
} from '../shared/interactive-donut.ts';
import { createDonutSegment } from '../shared/model-donut.ts';
import {
  SECTION_LABEL_KEYS,
  buildContextSlices,
  buildConversationBreakdownItems,
  contextBreakdownSignature,
  formatSharePct,
  type ContextDonutSlice,
} from './context-breakdown.ts';
import { formatClock } from './timeline-helpers.ts';
import type { PanelDomContext, PanelSpeedMetrics, PanelState } from './types.ts';

interface ContextCardDomCache {
  slices: ContextDonutSlice[];
  defaultCenterValue: string;
  defaultCenterLabel: string;
  segments: Map<string, SVGCircleElement>;
  rows: Map<string, HTMLButtonElement>;
  focusState: DonutFocusState;
  lastCenterSig: string | null;
}

const contextCardCaches = new WeakMap<PanelState, ContextCardDomCache>();

function getContextCache(state: PanelState): ContextCardDomCache {
  let cache = contextCardCaches.get(state);
  if (!cache) {
    cache = {
      slices: [],
      defaultCenterValue: '—',
      defaultCenterLabel: '—',
      segments: new Map(),
      rows: new Map(),
      focusState: { activeSeg: null, activeRow: null, pressedRow: null },
      lastCenterSig: null,
    };
    contextCardCaches.set(state, cache);
  }
  return cache;
}

export function updateContextDonutFocus(ctx: PanelDomContext): void {
  const { $, state } = ctx;
  const svg = $('context-donut-svg');
  const wrap = $('context-donut-wrap');
  if (!svg) return;

  const cache = getContextCache(state);
  const focusId = state.ctxSliceHoverId || state.ctxSliceActiveId;
  const focused = focusId ? cache.slices.find((s) => s.id === focusId) ?? null : null;

  syncInteractiveDonutFocus({
    svg,
    focusedId: focused?.id ?? null,
    pinnedId: state.ctxSliceActiveId,
    hasSegmentFocus: Boolean(focused && !focused.isFree),
    getSegment: (id) => cache.segments.get(id) ?? null,
    getRow: (id) => cache.rows.get(id) ?? null,
    focusState: cache.focusState,
  });

  if (focused) {
    const pctText = formatSharePct(focused.share, focused.tokens);
    const labelText = `${compact(focused.tokens)} · ${focused.label}`;
    const titleText = `${focused.label}: ${count(focused.tokens)} tok (${pctText})`;
    const sig = `F|${pctText}|${labelText}|${titleText}`;
    if (sig !== cache.lastCenterSig) {
      cache.lastCenterSig = sig;
      setText($('context-donut-value'), pctText);
      setText($('context-donut-label'), labelText);
      setAttr(wrap, 'title', titleText);
    }
  } else {
    const sig = `D|${cache.defaultCenterValue}|${cache.defaultCenterLabel}`;
    if (sig !== cache.lastCenterSig) {
      cache.lastCenterSig = sig;
      setText($('context-donut-value'), cache.defaultCenterValue);
      setText($('context-donut-label'), cache.defaultCenterLabel);
      setAttr(wrap, 'title', '');
    }
  }
}

function renderBreakdownRows(
  host: HTMLElement | null,
  items: ReadonlyArray<{
    label: string;
    meta?: string;
    tokens: number;
    ratio: number;
    dotColor?: string;
    barColor?: string;
  }>,
): void {
  if (!host) return;
  const frag = document.createDocumentFragment();
  for (const item of items) {
    const li = createEl('li', { class: 'context-bd-item' });
    const rowTop = createEl('div', { class: 'context-bd-row' });
    const left = createEl('span', { class: 'context-bd-label-wrap' });
    if (item.dotColor) {
      const dot = createEl('span', { class: 'context-bd-dot' });
      dot.style.background = item.dotColor;
      left.append(dot);
    }
    const lbl = createEl('span', { class: 'context-bd-label' });
    lbl.textContent = item.label;
    left.append(lbl);
    if (item.meta) {
      const metaEl = createEl('span', { class: 'context-bd-count' });
      metaEl.textContent = item.meta;
      left.append(metaEl);
    }
    const val = createEl('span', { class: 'context-bd-val' });
    val.textContent = compact(item.tokens);
    val.title = `${count(item.tokens)} tokens`;
    rowTop.append(left, val);

    const barTrack = createEl('div', { class: 'context-bd-bar' });
    const barFill = createEl('i', { class: 'context-bd-bar-fill' });
    barFill.style.width = `${Math.max(2, Math.min(100, item.ratio * 100)).toFixed(1)}%`;
    if (item.barColor) barFill.style.background = item.barColor;
    barTrack.append(barFill);

    li.append(rowTop, barTrack);
    frag.append(li);
  }
  host.replaceChildren(frag);
}

export function renderContextCard(ctx: PanelDomContext, speed: PanelSpeedMetrics | null): void {
  const { $, state, language } = ctx;
  const t = language.t;
  const context = speed?.context ?? null;
  const breakdown = context?.breakdown ?? null;
  const hasCapacity = typeof context?.usedFraction === 'number';
  const activeModel = speed?.activeModel || null;
  const usedPct = hasCapacity && context?.usedFraction != null ? Math.round(context.usedFraction * 100) : null;
  const toneColor =
    hasCapacity && (context?.usedFraction ?? 0) >= 0.9
      ? 'var(--pulse-danger)'
      : hasCapacity && (context?.usedFraction ?? 0) >= 0.8
        ? 'var(--pulse-warning)'
        : '';

  // 1. Strip context chip
  const stripPctEl = $('strip-context-pct');
  setText(stripPctEl, usedPct !== null ? `${usedPct}%` : '—');
  setStyle(stripPctEl, 'color', toneColor);
  setText(
    $('strip-context-size'),
    context
      ? `${compact(context.usedTokens)} / ${context.maxTokens === null ? '—' : compact(context.maxTokens)}`
      : '—',
  );
  setAttr(
    $('context-tab'),
    'title',
    context
      ? t('contextTokens', {
          used: count(context.usedTokens),
          max: context.maxTokens === null ? '—' : count(context.maxTokens),
        })
      : t('contextUnknown'),
  );

  // 2. Card headline & compaction tag
  const checkpoints = breakdown?.conversation?.checkpointCount ?? 0;
  const compactedBadge = $('context-compacted-badge');
  setHidden(compactedBadge, checkpoints <= 0);
  if (checkpoints > 0) {
    setText(
      compactedBadge,
      checkpoints === 1
        ? t('contextCompactedBadge')
        : t('contextCompactedCount', { count: checkpoints }),
    );
  }

  setText(
    $('context-summary'),
    usedPct !== null ? t('contextUsedShort', { used: usedPct }) : t('contextUnknown'),
  );
  setText(
    $('context-tokens'),
    context
      ? t('contextTokensOf', {
          used: compact(context.usedTokens),
          max: context.maxTokens === null ? '—' : compact(context.maxTokens),
        })
      : '—',
  );

  // 3. Multi-segment horizontal bars (both strip chip and context card)
  const ratio = hasCapacity && context?.usedFraction != null ? clampRatio(context.usedFraction) : 0;
  const fillScale = String(ratio);

  const hasSegmented = Boolean(
    hasCapacity &&
      context?.maxTokens &&
      breakdown &&
      (breakdown.instructionsAndToolsTokens > 0 || breakdown.conversationTokens > 0),
  );
  let overheadPct = 0;
  let convPct = 0;
  if (hasSegmented && context?.maxTokens && breakdown) {
    let oShare = clampRatio(breakdown.instructionsAndToolsTokens / context.maxTokens);
    let cShare = clampRatio(breakdown.conversationTokens / context.maxTokens);
    const totalShare = oShare + cShare;
    if (totalShare > 1) {
      oShare /= totalShare;
      cShare /= totalShare;
    }
    overheadPct = oShare * 100;
    convPct = cShare * 100;
  }

  const stripTrack = $('strip-context-track');
  const stripOverhead = $('strip-context-overhead');
  const stripFill = $('strip-context-fill');
  stripTrack?.classList.toggle('has-breakdown', hasSegmented);
  if (hasSegmented) {
    setStyle(stripOverhead, 'width', `${overheadPct.toFixed(2)}%`);
    setStyle(stripFill, 'width', `${convPct.toFixed(2)}%`);
    setStyle(stripFill, '--fill-scale', '1');
    setStyle(stripFill, 'background', toneColor);
  } else {
    setStyle(stripOverhead, 'width', '0%');
    setStyle(stripFill, 'width', '');
    setStyle(stripFill, '--fill-scale', fillScale);
    setStyle(stripFill, 'background', toneColor);
  }
  setAttr(
    stripTrack,
    'aria-valuenow',
    hasCapacity && context?.usedFraction != null ? String(Math.min(100, context.usedFraction * 100)) : null,
  );

  const ctxTrack = $('context-track');
  const ctxOverheadFill = $('context-fill-overhead');
  const ctxConvFill = $('context-fill-conversation');
  const ctxFill = $('context-fill');
  ctxTrack?.classList.toggle('has-breakdown', hasSegmented);
  setStyle(ctxOverheadFill, 'width', hasSegmented ? `${overheadPct.toFixed(2)}%` : '0%');
  setStyle(ctxConvFill, 'width', hasSegmented ? `${convPct.toFixed(2)}%` : '0%');
  setStyle(ctxConvFill, 'background', toneColor);
  setStyle(ctxFill, '--fill-scale', fillScale);
  setStyle(ctxFill, 'background', toneColor);
  if (hasCapacity && context?.usedFraction != null) {
    setAttr(ctxTrack, 'aria-valuenow', String(Math.min(100, context.usedFraction * 100)));
    setAttr(ctxTrack, 'aria-valuemin', '0');
    setAttr(ctxTrack, 'aria-valuemax', '100');
  } else {
    setAttr(ctxTrack, 'aria-valuenow', null);
  }

  // 4. Compact context-only metadata footer
  setText($('context-model'), context?.model || activeModel || '—');
  const msgCount = breakdown?.conversation?.messageCount ?? 0;
  setHidden($('context-active-items-row'), msgCount <= 0);
  if (msgCount > 0) {
    const itemsText =
      checkpoints > 0
        ? `${t('contextItemsCount', { count: msgCount })} · ${t('contextCompactedCount', { count: checkpoints })}`
        : t('contextItemsCount', { count: msgCount });
    setText($('context-active-items'), itemsText);
  }
  const sampledClock = context?.sampledAt ? formatClock(ctx, context.sampledAt) : null;
  setHidden($('context-sampled-at-row'), !sampledClock);
  if (sampledClock) setText($('context-sampled-at'), sampledClock);

  // 5. Donut chart + legend + default-collapsed <details> disclosures
  const visualWrap = $('context-visual-breakdown');
  const disclosuresWrap = $('context-disclosures');
  const cache = getContextCache(state);

  if (!context || !breakdown) {
    setHidden(visualWrap, true);
    setHidden(disclosuresWrap, true);
    state.lastCtxBreakdownSig = null;
    cache.slices = [];
    return;
  }

  setHidden(visualWrap, false);
  const { slices, denom } = buildContextSlices(ctx, context, breakdown);
  cache.slices = slices;
  cache.defaultCenterValue = usedPct !== null ? `${usedPct}%` : compact(context.usedTokens);
  cache.defaultCenterLabel = t('panelUsed');

  if (state.ctxSliceActiveId && !slices.some((s) => s.id === state.ctxSliceActiveId)) {
    state.ctxSliceActiveId = null;
  }
  if (state.ctxSliceHoverId && !slices.some((s) => s.id === state.ctxSliceHoverId)) {
    state.ctxSliceHoverId = null;
  }

  const sig = `${language.language}|${context.usedTokens}|${context.maxTokens ?? 'n'}|${contextBreakdownSignature(breakdown)}`;
  if (sig === state.lastCtxBreakdownSig) {
    updateContextDonutFocus(ctx);
    return;
  }
  state.lastCtxBreakdownSig = sig;
  cache.lastCenterSig = null;

  const segHost = $('context-donut-segments');
  if (segHost) {
    cache.segments.clear();
    cache.focusState.activeSeg = null;
    const frag = document.createDocumentFragment();
    let offset = 0;
    for (const s of slices) {
      if (s.isFree || s.share <= 0) continue;
      const pct = s.share * 100;
      const dasharray = `${pct.toFixed(3)} ${Math.max(0, 100 - pct).toFixed(3)}`;
      const dashoffset = String(100 - offset);
      const circle = createDonutSegment({
        cx: 19,
        cy: 19,
        r: 15.9154943,
        pathLength: 100,
        className: 'context-donut-seg',
        color: s.color,
        dasharray,
        dashoffset,
        modelId: s.id,
        tabIndex: 0,
        role: 'button',
        ariaLabel: `${s.label}: ${compact(s.tokens)} (${formatSharePct(s.share, s.tokens)})`,
      });
      circle.dataset.ctxSlice = s.id;
      cache.segments.set(s.id, circle);
      frag.append(circle);
      offset += pct;
    }
    segHost.replaceChildren(frag);
  }

  const legendHost = $('context-legend-list');
  if (legendHost) {
    cache.rows.clear();
    cache.focusState.activeRow = null;
    cache.focusState.pressedRow = null;
    const frag = document.createDocumentFragment();
    for (const s of slices) {
      const btn = createEl('button', {
        type: 'button',
        class: `context-legend-row${s.isFree ? ' is-free' : ''}`,
        'data-ctx-slice': s.id,
        'aria-pressed': String(state.ctxSliceActiveId === s.id),
        title: `${s.label}: ${count(s.tokens)} tokens (${formatSharePct(s.share, s.tokens)})`,
      });
      const dot = createEl('span', { class: 'context-legend-dot' });
      dot.style.background = s.color;
      const name = createEl('span', { class: 'context-legend-name' });
      name.textContent = s.label;
      const value = createEl('span', { class: 'context-legend-val' });
      value.textContent = compact(s.tokens);
      const share = createEl('span', { class: 'context-legend-pct' });
      share.textContent = formatSharePct(s.share, s.tokens);
      btn.append(dot, name, value, share);
      cache.rows.set(s.id, btn);
      frag.append(btn);
    }
    legendHost.replaceChildren(frag);
  }

  const overheadDetails = $('context-overhead-details');
  const convDetails = $('context-conv-details');
  const overheadSecs = breakdown.overheadSections ?? [];
  const showOverheadDetail = overheadSecs.length > 0;
  setHidden(overheadDetails, !showOverheadDetail);
  if (showOverheadDetail) {
    const oDenom = Math.max(1, breakdown.instructionsAndToolsTokens);
    setText(
      $('context-overhead-total'),
      `${compact(breakdown.instructionsAndToolsTokens)} · ${formatSharePct(breakdown.instructionsAndToolsTokens / denom, breakdown.instructionsAndToolsTokens)}`,
    );
    renderBreakdownRows(
      $('context-overhead-list'),
      overheadSecs.map((sec) => ({
        label: t(SECTION_LABEL_KEYS[sec.key] ?? 'ctxSecOther'),
        meta: sec.itemCount && sec.itemCount > 0 ? `(${sec.itemCount})` : undefined,
        tokens: sec.tokens,
        ratio: sec.tokens / oDenom,
        barColor: 'var(--ctx-slice-overhead)',
      })),
    );
  }

  const convItems = buildConversationBreakdownItems(t, breakdown.conversation);
  const showConvDetail = convItems.length > 0;
  setHidden(convDetails, !showConvDetail);
  if (showConvDetail) {
    const cDenom = Math.max(1, convItems.reduce((acc, item) => acc + item.tokens, 0));
    setText(
      $('context-conv-total'),
      `${compact(breakdown.conversationTokens)} · ${formatSharePct(breakdown.conversationTokens / denom, breakdown.conversationTokens)}`,
    );
    renderBreakdownRows(
      $('context-conv-list'),
      convItems.map((item) => ({
        label: item.label,
        meta: item.meta,
        tokens: item.tokens,
        ratio: item.tokens / cDenom,
        dotColor: item.color,
        barColor: item.color,
      })),
    );
  }

  setHidden(disclosuresWrap, !showOverheadDetail && !showConvDetail);
  updateContextDonutFocus(ctx);
}

export function bindContextCardEvents(ctx: PanelDomContext): void {
  const { $, state } = ctx;
  const visual = $('context-visual-breakdown');
  if (!visual) return;

  bindInteractiveDonutEvents({
    clickHost: visual,
    hoverHosts: [$('context-donut-segments'), $('context-legend-list')],
    datasetKey: 'ctxSlice',
    itemSelector: '[data-ctx-slice]',
    segmentSelector: '.context-donut-seg[data-ctx-slice]',
    getHoverId: () => state.ctxSliceHoverId,
    setHoverId: (id) => { state.ctxSliceHoverId = id; },
    onTogglePin: (id) => {
      state.ctxSliceActiveId = state.ctxSliceActiveId === id ? null : id;
      updateContextDonutFocus(ctx);
    },
    onFocusChange: () => updateContextDonutFocus(ctx),
  });
}
