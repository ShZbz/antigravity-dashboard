import type { TimelineSwimlaneItem } from '../../contracts/index.ts';
import { setAttr, setHidden, setStyle, setText } from '../../shared/dom.ts';
import { assignModelColors, PANEL_MIX_PALETTE } from '../shared/model-donut.ts';
import { animateDockLayout, setExpandedState, syncPinBottom } from './dom-motion.ts';
import {
  formatDurationMs,
  registerSwimlaneSegments,
  renderTimelineStatus,
  resetSwimlaneTipState,
  showSwimlaneTip,
} from './timeline-helpers.ts';
import {
  fingerprintTimeline,
  nodeKey,
  reconcileTimelineList,
  renderLargeRootBurst,
} from './timeline-tree-dom.ts';
import type { PanelDomContext, PanelSpeedMetrics, PanelState } from './types.ts';

export { renderTimelineStatus, showSwimlaneTip };

interface LaneRef {
  lane: HTMLElement;
  label: HTMLElement;
  track: HTMLElement;
  segments: HTMLButtonElement[];
}

interface TimelineDomCache {
  lanes: Map<string, LaneRef>;
  rootNodes: Map<string, HTMLElement>;
  activeTreeRow: HTMLElement | null;
  renderGen: number;
  hasRendered: boolean;
  lastEnabled: boolean;
}

const timelineCaches = new WeakMap<PanelState, TimelineDomCache>();

function getTimelineCache(state: PanelState): TimelineDomCache {
  let cache = timelineCaches.get(state);
  if (!cache) {
    cache = {
      lanes: new Map(),
      rootNodes: new Map(),
      activeTreeRow: null,
      renderGen: 0,
      hasRendered: false,
      lastEnabled: false,
    };
    timelineCaches.set(state, cache);
  }
  return cache;
}

export function renderTimeline(ctx: PanelDomContext, speed: PanelSpeedMetrics | null | undefined): void {
  const { $, state, language } = ctx;
  const t = language.t;
  const offBar = $('timeline-off-bar');
  const panel = $('timeline-panel');
  const swimWrap = $('timeline-swimlanes-wrap');
  const swimEl = $('timeline-swimlanes');
  const treeEl = $('timeline-tree');
  if (!offBar || !panel || !swimEl || !treeEl) return;

  const cache = getTimelineCache(state);

  for (const btnId of ['timeline-enable-btn', 'timeline-disable-btn', 'timeline-clear-btn']) {
    const btn = $<HTMLButtonElement>(btnId);
    if (btn) {
      btn.disabled = state.timelineBusy;
      setAttr(btn, 'aria-busy', state.timelineBusy ? 'true' : null);
    }
  }
  const shouldAnimateDock = cache.hasRendered && cache.lastEnabled !== state.timelineEnabled;
  cache.hasRendered = true;
  cache.lastEnabled = state.timelineEnabled;

  renderTimelineStatus(ctx);
  if (!state.timelineEnabled) {
    cache.renderGen++;
    animateDockLayout(
      ctx,
      () => {
        setHidden(offBar, false);
        setHidden(panel, true);
        if (swimEl.children.length) swimEl.textContent = '';
        if (treeEl.children.length) treeEl.textContent = '';
        syncPinBottom(ctx, false);
      },
      shouldAnimateDock,
    );
    cache.lanes.clear();
    cache.rootNodes.clear();
    cache.activeTreeRow = null;
    resetSwimlaneTipState(state);
    state.lastTimelineRender = [];
    state.lastTimelineSig = null;
    return;
  }
  animateDockLayout(
    ctx,
    () => {
      setHidden(offBar, true);
      setHidden(panel, false);
      syncPinBottom(ctx, false);
    },
    shouldAnimateDock,
  );
  const tl = speed?.modelTimeline || null;
  const nodes = Array.isArray(tl?.nodes) ? tl.nodes : [];
  const swimlanes = Array.isArray(tl?.swimlanes) ? tl.swimlanes : [];
  const countEl = $('timeline-count');
  setText(countEl, String(nodes.length));
  setHidden(countEl, nodes.length === 0);
  setHidden($('timeline-truncated'), !tl?.truncated);
  setHidden($('timeline-empty'), nodes.length > 0 || swimlanes.length > 0);
  setHidden(swimWrap, swimlanes.length === 0);

  const lang = language.language;
  const { sig, nodeSigs, totalNodes } = fingerprintTimeline(
    lang,
    tl?.cascadeId || '',
    tl?.savedAt || '',
    Boolean(tl?.truncated),
    swimlanes,
    nodes,
  );
  if (sig === state.lastTimelineSig) return;
  state.lastTimelineSig = sig;
  const myGen = ++cache.renderGen;

  const colorModels = [
    ...(speed?.modelUsage?.models || []),
    ...swimlanes.map((s) => ({
      name: s.model || s.label,
      role: s.kind === 'plan' || s.kind === 'worker' || s.kind === 'subagent' ? s.kind : 'model',
    })),
  ];
  const colorMap = assignModelColors(colorModels);
  state.lastTimelineRender = [];

  if (swimlanes.length > 0) {
    const tracks = [
      { key: 'plan', label: t('timelineLanePlan'), match: (s: TimelineSwimlaneItem) => s.kind === 'plan' },
      { key: 'worker', label: t('timelineLaneWorker'), match: (s: TimelineSwimlaneItem) => s.kind === 'worker' },
      {
        key: 'tools',
        label: t('timelineLaneToolsAgents'),
        match: (s: TimelineSwimlaneItem) => s.kind === 'tool' || s.kind === 'subagent' || s.kind === 'handoff',
      },
    ];
    const orderedSegs: HTMLElement[] = [];
    const newLanesFrag = cache.lanes.size === 0 ? document.createDocumentFragment() : null;

    for (const trackDef of tracks) {
      let laneRef = cache.lanes.get(trackDef.key);
      if (!laneRef || !laneRef.lane.isConnected) {
        const lane = document.createElement('div');
        lane.className = 'timeline-lane';
        lane.dataset.lane = trackDef.key;
        const lbl = document.createElement('span');
        lbl.className = 'timeline-lane-label';
        const track = document.createElement('div');
        track.className = 'timeline-track';
        lane.append(lbl, track);
        laneRef = { lane, label: lbl, track, segments: [] };
        cache.lanes.set(trackDef.key, laneRef);
        (newLanesFrag ?? swimEl).appendChild(lane);
      }
      setText(laneRef.label, trackDef.label);
      setAttr(laneRef.label, 'title', trackDef.label);

      const matched = swimlanes.filter(trackDef.match);
      const newSegFrag = matched.length > laneRef.segments.length ? document.createDocumentFragment() : null;
      for (let i = 0; i < matched.length; i++) {
        const seg = matched[i];
        const idx = state.lastTimelineRender.length;
        state.lastTimelineRender.push(seg);
        const leftPct = Math.min(98.5, Math.max(0, (Number(seg.startRatio) || 0) * 100));
        const widthPct = Math.min(100 - leftPct, Math.max(1.5, (Number(seg.widthRatio) || 0.02) * 100));
        const bg =
          seg.kind === 'handoff'
            ? 'var(--pulse-warning)'
            : colorMap.get(seg.model || seg.label) || PANEL_MIX_PALETTE[idx % PANEL_MIX_PALETTE.length];
        const tipLabel = [
          seg.model || seg.label,
          seg.stepStart != null
            ? `#${seg.stepStart}${seg.stepEnd != null && seg.stepEnd !== seg.stepStart ? `–${seg.stepEnd}` : ''}`
            : '',
          formatDurationMs((seg.endMs ?? 0) - (seg.startMs ?? 0)),
        ]
          .filter(Boolean)
          .join(' · ');

        let btn = laneRef.segments[i];
        if (!btn) {
          btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'timeline-seg';
          laneRef.segments.push(btn);
          (newSegFrag ?? laneRef.track).appendChild(btn);
        }
        setAttr(btn, 'data-seg-idx', String(idx));
        setAttr(btn, 'data-kind', seg.kind || 'step');
        setStyle(btn, 'left', `${leftPct.toFixed(2)}%`);
        setStyle(btn, 'width', `${widthPct.toFixed(2)}%`);
        setStyle(btn, 'background', bg);
        setAttr(btn, 'title', tipLabel);
        setAttr(btn, 'aria-label', tipLabel);
        orderedSegs.push(btn);
      }
      if (newSegFrag && newSegFrag.childNodes.length > 0) {
        laneRef.track.appendChild(newSegFrag);
      }
      while (laneRef.segments.length > matched.length) {
        laneRef.segments.pop()?.remove();
      }
    }
    if (newLanesFrag && newLanesFrag.childNodes.length > 0) {
      swimEl.appendChild(newLanesFrag);
    }
    registerSwimlaneSegments(state, orderedSegs);
    if (state.pinnedSwimlaneIdx >= orderedSegs.length) state.pinnedSwimlaneIdx = -1;
    showSwimlaneTip(ctx, state.pinnedSwimlaneIdx);
  } else {
    if (swimEl.children.length) swimEl.textContent = '';
    cache.lanes.clear();
    resetSwimlaneTipState(state);
    state.pinnedSwimlaneIdx = -1;
    showSwimlaneTip(ctx, -1);
  }

  if (nodes.length === 0) {
    if (treeEl.children.length) treeEl.textContent = '';
    cache.rootNodes.clear();
    cache.activeTreeRow = null;
    return;
  }

  // Time-slice very large initial/burst trees (>80 total nodes when mounting fresh roots)
  // so main-thread input handling stays under the 50ms INP budget.
  const newRootCount = nodes.reduce((acc, n, i) => acc + (cache.rootNodes.has(nodeKey(n, 0, i)) ? 0 : 1), 0);
  if (totalNodes > 80 && newRootCount > 24 && treeEl.children.length === 0) {
    void renderLargeRootBurst(ctx, treeEl, cache.rootNodes, () => cache.renderGen, nodes, lang, nodeSigs, myGen);
    return;
  }
  reconcileTimelineList(ctx, treeEl, cache.rootNodes, nodes, 0, lang, nodeSigs);
}

export function focusTimelineNodeByStep(ctx: PanelDomContext, stepStart: number | null | undefined): void {
  const treeEl = ctx.$('timeline-tree');
  if (!treeEl || stepStart == null) return;
  const cache = getTimelineCache(ctx.state);
  cache.activeTreeRow?.classList.remove('is-active');
  cache.activeTreeRow = null;

  let targetNode: HTMLElement | null = null;
  for (const el of treeEl.querySelectorAll<HTMLElement>('.timeline-node')) {
    const idx = el.dataset.stepIndex != null ? Number(el.dataset.stepIndex) : null;
    const s = el.dataset.stepStart != null ? Number(el.dataset.stepStart) : null;
    const e = el.dataset.stepEnd != null ? Number(el.dataset.stepEnd) : null;
    if (idx === stepStart || (s != null && s === stepStart) || (s != null && e != null && stepStart >= s && stepStart <= e)) {
      if (!targetNode || idx === stepStart || s === stepStart) targetNode = el;
    }
  }
  if (!targetNode) return;
  let cur = targetNode.parentElement;
  while (cur && cur !== treeEl) {
    if (cur.classList.contains('timeline-children')) {
      setExpandedState(cur, true, false);
      const parentNode = cur.closest<HTMLElement>('.timeline-node');
      if (parentNode?.dataset.nodeId) {
        ctx.state.timelineToggled.set(parentNode.dataset.nodeId, false);
        const btn = parentNode.querySelector<HTMLElement>(':scope > .timeline-node-row > .timeline-toggle-btn');
        setAttr(btn ?? null, 'aria-expanded', 'true');
      }
    }
    cur = cur.parentElement;
  }
  const activeRow = targetNode.querySelector<HTMLElement>(':scope > .timeline-node-row');
  if (activeRow) {
    activeRow.classList.add('is-active');
    cache.activeTreeRow = activeRow;
    activeRow.scrollIntoView({ block: 'nearest' });
  }
}
