import type {
  ContextBreakdown,
  ContextBreakdownSectionKey,
  ContextMetrics,
} from '../../contracts/index.ts';
import { createEl, setAttr, setHidden, setStyle, setText } from '../../shared/dom.ts';
import { compact, count } from '../../shared/format.ts';
import type { I18nKey } from '../i18n/dictionary-en.ts';
import { createDonutSegment } from '../shared/model-donut.ts';
import { formatClock } from './timeline-helpers.ts';
import type { PanelDomContext, PanelSpeedMetrics, PanelState } from './types.ts';

interface ContextDonutSlice {
  id: string;
  label: string;
  tokens: number;
  share: number;
  color: string;
  isFree: boolean;
}

interface ContextCardDomCache {
  slices: ContextDonutSlice[];
  defaultCenterValue: string;
  defaultCenterLabel: string;
  segments: Map<string, SVGCircleElement>;
  rows: Map<string, HTMLButtonElement>;
  activeSeg: SVGCircleElement | null;
  activeRow: HTMLButtonElement | null;
  pressedRow: HTMLButtonElement | null;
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
      activeSeg: null,
      activeRow: null,
      pressedRow: null,
      lastCenterSig: null,
    };
    contextCardCaches.set(state, cache);
  }
  return cache;
}

function clampRatio(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

const SECTION_LABEL_KEYS: Record<ContextBreakdownSectionKey, I18nKey> = {
  system_prompt: 'ctxSecSystemPrompt',
  tools: 'ctxSecTools',
  rules: 'ctxSecRules',
  mcp_tools: 'ctxSecMcpTools',
  skills: 'ctxSecSkills',
  subagents: 'ctxSecSubagents',
  plugins: 'ctxSecPlugins',
  other: 'ctxSecOther',
};

function formatSharePct(share: number, tokens: number): string {
  const pct = share * 100;
  if (tokens > 0 && pct > 0 && pct < 1) return '<1%';
  return `${Math.round(pct)}%`;
}

function buildContextSlices(
  ctx: PanelDomContext,
  context: ContextMetrics,
  breakdown: ContextBreakdown,
): { slices: ContextDonutSlice[]; denom: number } {
  const t = ctx.language.t;
  const hasCapacity = typeof context.maxTokens === 'number' && context.maxTokens > 0;
  const denom = hasCapacity
    ? Math.max(context.maxTokens!, context.usedTokens, breakdown.totalTokens, 1)
    : Math.max(context.usedTokens, breakdown.totalTokens, 1);

  const slices: ContextDonutSlice[] = [];
  if (breakdown.instructionsAndToolsTokens > 0) {
    slices.push({
      id: 'overhead',
      label: t('contextInstructionsAndTools'),
      tokens: breakdown.instructionsAndToolsTokens,
      share: clampRatio(breakdown.instructionsAndToolsTokens / denom),
      color: 'var(--ctx-slice-overhead)',
      isFree: false,
    });
  }

  const conv = breakdown.conversation;
  const convTokens = breakdown.conversationTokens;
  if (convTokens > 0) {
    const bucketSum = conv
      ? conv.toolTokens +
        conv.assistantTokens +
        conv.userTokens +
        conv.checkpointTokens +
        conv.systemTokens +
        conv.errorTokens
      : 0;
    if (conv && bucketSum > 0) {
      const scale = convTokens / bucketSum;
      const sysCpRaw = conv.checkpointTokens + conv.systemTokens + conv.errorTokens;
      const sysCpLabel =
        conv.checkpointTokens > 0 && conv.systemTokens === 0 && conv.errorTokens === 0
          ? t('ctxConvCheckpoint')
          : t('ctxConvSystemAndCheckpoint');
      const parts: Array<{ id: string; label: string; raw: number; color: string }> = [
        { id: 'conv_tool', label: t('ctxConvTool'), raw: conv.toolTokens, color: 'var(--ctx-slice-tool)' },
        { id: 'conv_assistant', label: t('ctxConvAssistant'), raw: conv.assistantTokens, color: 'var(--ctx-slice-assistant)' },
        { id: 'conv_user', label: t('ctxConvUser'), raw: conv.userTokens, color: 'var(--ctx-slice-user)' },
        { id: 'conv_sys', label: sysCpLabel, raw: sysCpRaw, color: 'var(--ctx-slice-system)' },
      ];
      for (const p of parts) {
        if (p.raw <= 0) continue;
        const scaled = Math.round(p.raw * scale);
        slices.push({
          id: p.id,
          label: p.label,
          tokens: scaled,
          share: clampRatio(scaled / denom),
          color: p.color,
          isFree: false,
        });
      }
    } else {
      slices.push({
        id: 'conversation',
        label: t('contextConversation'),
        tokens: convTokens,
        share: clampRatio(convTokens / denom),
        color: 'var(--ctx-slice-conv)',
        isFree: false,
      });
    }
  }

  // Clamp used arc shares if host estimate exceeds maxTokens slightly
  const usedShareSum = slices.reduce((acc, s) => acc + s.share, 0);
  if (usedShareSum > 1) {
    for (const s of slices) s.share = s.share / usedShareSum;
  }

  if (hasCapacity) {
    const freeTokens =
      context.remainingTokens !== null
        ? context.remainingTokens
        : Math.max(0, context.maxTokens! - context.usedTokens);
    slices.push({
      id: 'free',
      label: t('contextFree'),
      tokens: freeTokens,
      share: clampRatio(freeTokens / denom),
      color: 'var(--ctx-slice-free)',
      isFree: true,
    });
  }

  return { slices, denom };
}

export function updateContextDonutFocus(ctx: PanelDomContext): void {
  const { $, state } = ctx;
  const svg = $('context-donut-svg');
  const wrap = $('context-donut-wrap');
  if (!svg) return;

  const cache = getContextCache(state);
  const focusId = state.ctxSliceHoverId || state.ctxSliceActiveId;
  const focused = focusId ? cache.slices.find((s) => s.id === focusId) ?? null : null;
  svg.classList.toggle('has-focus', Boolean(focused && !focused.isFree));

  const nextSeg = focused && !focused.isFree ? cache.segments.get(focused.id) ?? null : null;
  if (cache.activeSeg !== nextSeg) {
    cache.activeSeg?.classList.remove('is-active');
    nextSeg?.classList.add('is-active');
    cache.activeSeg = nextSeg;
  }

  const nextRow = focused ? cache.rows.get(focused.id) ?? null : null;
  if (cache.activeRow !== nextRow) {
    cache.activeRow?.classList.remove('is-active');
    nextRow?.classList.add('is-active');
    cache.activeRow = nextRow;
  }

  const nextPressed = state.ctxSliceActiveId ? cache.rows.get(state.ctxSliceActiveId) ?? null : null;
  if (cache.pressedRow !== nextPressed) {
    if (cache.pressedRow) setAttr(cache.pressedRow, 'aria-pressed', 'false');
    if (nextPressed) setAttr(nextPressed, 'aria-pressed', 'true');
    cache.pressedRow = nextPressed;
  }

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

  // 1. Strip context chip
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

  const usedPct = hasCapacity && context?.usedFraction != null ? Math.round(context.usedFraction * 100) : null;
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
  const toneColor =
    hasCapacity && (context?.usedFraction ?? 0) >= 0.9
      ? 'var(--pulse-danger)'
      : hasCapacity && (context?.usedFraction ?? 0) >= 0.8
        ? 'var(--pulse-warning)'
        : '';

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
  const activeItemsRow = $('context-active-items-row');
  setHidden(activeItemsRow, msgCount <= 0);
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

  const sig = `${language.language}|${context.usedTokens}|${context.maxTokens ?? 'n'}|${JSON.stringify(breakdown)}`;
  if (sig === state.lastCtxBreakdownSig) {
    updateContextDonutFocus(ctx);
    return;
  }
  state.lastCtxBreakdownSig = sig;
  cache.lastCenterSig = null;

  // Render SVG donut arcs (non-free slices only; free is the unfilled track)
  const segHost = $('context-donut-segments');
  if (segHost) {
    cache.segments.clear();
    cache.activeSeg = null;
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

  // Render interactive legend rows
  const legendHost = $('context-legend-list');
  if (legendHost) {
    cache.rows.clear();
    cache.activeRow = null;
    cache.pressedRow = null;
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

  // Render default-collapsed <details> breakdowns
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

  const conv = breakdown.conversation;
  const convItems: Array<{ label: string; meta?: string; tokens: number; color: string }> = [];
  if (conv) {
    const rawBuckets = [
      { label: t('ctxConvTool'), tokens: conv.toolTokens, color: 'var(--ctx-slice-tool)' },
      { label: t('ctxConvAssistant'), tokens: conv.assistantTokens, color: 'var(--ctx-slice-assistant)' },
      { label: t('ctxConvUser'), tokens: conv.userTokens, color: 'var(--ctx-slice-user)' },
      {
        label: t('ctxConvCheckpoint'),
        meta: conv.checkpointCount > 0 ? `×${conv.checkpointCount}` : undefined,
        tokens: conv.checkpointTokens,
        color: 'var(--ctx-slice-system)',
      },
      { label: t('ctxConvSystem'), tokens: conv.systemTokens, color: 'var(--ctx-slice-system)' },
      { label: t('ctxConvError'), tokens: conv.errorTokens, color: 'var(--pulse-danger)' },
    ];
    for (const item of rawBuckets) {
      if (item.tokens > 0) convItems.push(item);
    }
    convItems.sort((a, b) => b.tokens - a.tokens);
  }
  const showConvDetail = convItems.length > 0;
  setHidden(convDetails, !showConvDetail);
  if (showConvDetail) {
    const cDenom = Math.max(
      1,
      convItems.reduce((acc, item) => acc + item.tokens, 0),
    );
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

  visual.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const el = target?.closest<HTMLElement | SVGElement>('[data-ctx-slice]');
    const id = el?.dataset.ctxSlice;
    if (!id) return;
    state.ctxSliceActiveId = state.ctxSliceActiveId === id ? null : id;
    updateContextDonutFocus(ctx);
  });

  visual.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target instanceof Element ? event.target : null;
    const seg = target?.closest<SVGElement>('.context-donut-seg[data-ctx-slice]');
    const id = seg?.dataset.ctxSlice;
    if (!id) return;
    event.preventDefault();
    state.ctxSliceActiveId = state.ctxSliceActiveId === id ? null : id;
    updateContextDonutFocus(ctx);
  });

  for (const host of [$('context-donut-segments'), $('context-legend-list')]) {
    host?.addEventListener('pointerover', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const item = target?.closest<HTMLElement | SVGElement>('[data-ctx-slice]');
      const id = item?.dataset.ctxSlice;
      if (!id || state.ctxSliceHoverId === id) return;
      state.ctxSliceHoverId = id;
      updateContextDonutFocus(ctx);
    });
    host?.addEventListener('pointerleave', () => {
      if (!state.ctxSliceHoverId) return;
      state.ctxSliceHoverId = null;
      updateContextDonutFocus(ctx);
    });
    host?.addEventListener('focusin', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const item = target?.closest<HTMLElement | SVGElement>('[data-ctx-slice]');
      const id = item?.dataset.ctxSlice;
      if (!id) return;
      state.ctxSliceHoverId = id;
      updateContextDonutFocus(ctx);
    });
    host?.addEventListener('focusout', (event) => {
      if (host.contains(event.relatedTarget as Node | null)) return;
      if (state.ctxSliceHoverId) {
        state.ctxSliceHoverId = null;
        updateContextDonutFocus(ctx);
      }
    });
  }
}
