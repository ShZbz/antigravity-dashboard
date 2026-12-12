import type { TimelineNode, TimelineSwimlaneItem } from '../../contracts/index.ts';
import { setAttr, setHidden, setText } from '../../shared/dom.ts';
import { compact } from '../../shared/format.ts';
import { panelMotion } from './dom-motion.ts';
import {
  createChevronSvg,
  formatClock,
  formatDurationMs,
  timelineEventLabel,
  timelineNodeSummary,
  yieldToMain,
} from './timeline-helpers.ts';
import type { PanelDomContext } from './types.ts';

interface TimelineNodeRef {
  el: HTMLElement;
  row: HTMLElement;
  toggleBtn: HTMLButtonElement | null;
  bullet: HTMLElement | null;
  eventBadge: HTMLElement;
  summary: HTMLElement;
  badges: HTMLElement;
  mChip: HTMLElement | null;
  tChip: HTMLElement | null;
  dChip: HTMLElement | null;
  cChip: HTMLElement | null;
  childrenEl: HTMLElement | null;
  childMap: Map<string, HTMLElement>;
  lastSig: string;
}

const timelineNodeRefs = new WeakMap<HTMLElement, TimelineNodeRef>();

class Hasher {
  h1 = 0x811c9dc5;
  h2 = 0x9e3779b1;
  str(value: string | null | undefined): void {
    const s = value ?? '';
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      this.h1 = Math.imul(this.h1 ^ c, 0x01000193);
      this.h2 = Math.imul(this.h2 ^ (c + i), 0x85ebca6b);
    }
    this.h1 = Math.imul(this.h1 ^ 0x1f, 0x01000193);
    this.h2 = Math.imul(this.h2 ^ 0x1f, 0x85ebca6b);
  }
  num(value: number | null | undefined): void {
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) : -1;
    this.h1 = Math.imul(this.h1 ^ (n & 0xffff), 0x01000193);
    this.h2 = Math.imul(this.h2 ^ (n >>> 16), 0x85ebca6b);
  }
  digest(): string {
    return `${(this.h1 >>> 0).toString(36)}:${(this.h2 >>> 0).toString(36)}`;
  }
}

function hashTimelineNode(node: TimelineNode, sigMap: WeakMap<TimelineNode, string>, hasher: Hasher): number {
  const local = new Hasher();
  local.str(node.id);
  local.str(node.kind);
  local.str(node.event);
  local.str(node.role);
  local.str(node.model);
  local.str(node.time);
  local.num(node.durationMs);
  local.num(node.tokens?.totalTokens);
  local.num(node.tokens?.outputTokens);
  const meta = (node.meta || null) as Record<string, string | number | null | undefined> | null;
  if (meta) {
    local.num(typeof meta.turnIndex === 'number' ? meta.turnIndex : null);
    local.num(typeof meta.stepStart === 'number' ? meta.stepStart : null);
    local.num(typeof meta.stepEnd === 'number' ? meta.stepEnd : null);
    local.num(typeof meta.stepIndex === 'number' ? meta.stepIndex : null);
    local.num(typeof meta.calls === 'number' ? meta.calls : null);
    local.str(typeof meta.fromModel === 'string' ? meta.fromModel : null);
    local.str(typeof meta.toModel === 'string' ? meta.toModel : null);
    local.str(typeof meta.category === 'string' ? meta.category : null);
    local.str(typeof meta.role === 'string' ? meta.role : null);
    local.str(typeof meta.status === 'string' ? meta.status : null);
  }
  const children = Array.isArray(node.children) ? node.children : [];
  local.num(children.length);
  let count = 1;
  for (const child of children) {
    count += hashTimelineNode(child, sigMap, local);
  }
  const digest = local.digest();
  sigMap.set(node, digest);
  hasher.str(digest);
  return count;
}

export function fingerprintTimeline(
  lang: string,
  cascadeId: string,
  savedAt: string,
  truncated: boolean,
  swimlanes: ReadonlyArray<TimelineSwimlaneItem>,
  nodes: ReadonlyArray<TimelineNode>,
): { sig: string; nodeSigs: WeakMap<TimelineNode, string>; totalNodes: number } {
  const swimHasher = new Hasher();
  for (const seg of swimlanes) {
    swimHasher.str(seg.kind);
    swimHasher.str(seg.model);
    swimHasher.str(seg.label);
    swimHasher.num(seg.startMs);
    swimHasher.num(seg.endMs);
    swimHasher.num(seg.startRatio);
    swimHasher.num(seg.widthRatio);
    swimHasher.num(seg.stepStart);
    swimHasher.num(seg.stepEnd);
    swimHasher.num(seg.calls);
  }
  const nodeHasher = new Hasher();
  const nodeSigs = new WeakMap<TimelineNode, string>();
  let totalNodes = 0;
  for (const node of nodes) {
    totalNodes += hashTimelineNode(node, nodeSigs, nodeHasher);
  }
  return {
    sig: `${lang}|${cascadeId}|${savedAt}|${truncated ? 1 : 0}|${swimlanes.length}:${swimHasher.digest()}|${totalNodes}:${nodeHasher.digest()}`,
    nodeSigs,
    totalNodes,
  };
}

export function nodeKey(node: TimelineNode, depth: number, index: number): string {
  return node.id ? node.id : `__tl_${depth}_${index}`;
}

function createTimelineNodeShell(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'timeline-node';
  const row = document.createElement('div');
  row.className = 'timeline-node-row';
  const bullet = document.createElement('span');
  bullet.className = 'timeline-bullet';
  bullet.textContent = '·';
  const main = document.createElement('div');
  main.className = 'timeline-node-main';
  const eventBadge = document.createElement('span');
  eventBadge.className = 'timeline-event-badge';
  const summary = document.createElement('span');
  summary.className = 'timeline-node-summary';
  main.append(eventBadge, summary);
  const badges = document.createElement('div');
  badges.className = 'timeline-node-badges';
  row.append(bullet, main, badges);
  el.appendChild(row);
  timelineNodeRefs.set(el, {
    el,
    row,
    toggleBtn: null,
    bullet,
    eventBadge,
    summary,
    badges,
    mChip: null,
    tChip: null,
    dChip: null,
    cChip: null,
    childrenEl: null,
    childMap: new Map(),
    lastSig: '',
  });
  return el;
}

function syncChip(
  parent: HTMLElement,
  existing: HTMLElement | null,
  text: string,
  className: string,
  title?: string,
): HTMLElement | null {
  if (!text) {
    existing?.remove();
    return null;
  }
  let chip = existing;
  if (!chip) {
    chip = document.createElement('span');
    chip.className = className;
    parent.appendChild(chip);
  } else if (chip.parentNode !== parent) {
    parent.appendChild(chip);
  }
  setText(chip, text);
  if (title !== undefined) setAttr(chip, 'title', title || null);
  return chip;
}

function syncTimelineNode(
  ctx: PanelDomContext,
  el: HTMLElement,
  node: TimelineNode,
  depth: number,
  lang: string,
  nodeSigs: WeakMap<TimelineNode, string>,
): void {
  const ref = timelineNodeRefs.get(el)!;
  const fullSig = `${lang}|${nodeSigs.get(node) ?? ''}`;
  if (ref.lastSig === fullSig) return;
  ref.lastSig = fullSig;

  setAttr(el, 'data-kind', node.kind || 'step');
  setAttr(el, 'data-node-id', node.id || '');
  const meta = (node.meta || {}) as Record<string, string | number | null | undefined>;
  setAttr(el, 'data-step-start', meta.stepStart != null ? String(meta.stepStart) : null);
  setAttr(el, 'data-step-end', meta.stepEnd != null ? String(meta.stepEnd) : null);
  setAttr(el, 'data-step-index', meta.stepIndex != null ? String(meta.stepIndex) : null);

  const children = Array.isArray(node.children) ? node.children : [];
  const hasChildren = children.length > 0;
  const collapsed =
    hasChildren && (ctx.state.timelineToggled.has(node.id) ? Boolean(ctx.state.timelineToggled.get(node.id)) : depth >= 2);
  const eventLabel = timelineEventLabel(ctx, node);

  if (hasChildren) {
    if (!ref.toggleBtn) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'timeline-toggle-btn';
      toggleBtn.appendChild(createChevronSvg());
      if (ref.bullet) {
        ref.bullet.replaceWith(toggleBtn);
        ref.bullet = null;
      } else {
        ref.row.prepend(toggleBtn);
      }
      ref.toggleBtn = toggleBtn;
    }
    ref.toggleBtn.dataset.nodeId = node.id;
    setAttr(ref.toggleBtn, 'aria-expanded', String(!collapsed));
    setAttr(ref.toggleBtn, 'aria-label', eventLabel);
  } else if (ref.toggleBtn) {
    const bullet = document.createElement('span');
    bullet.className = 'timeline-bullet';
    bullet.textContent = '·';
    ref.toggleBtn.replaceWith(bullet);
    ref.toggleBtn = null;
    ref.bullet = bullet;
  }

  setText(ref.eventBadge, eventLabel);
  const summaryText = timelineNodeSummary(ctx, node);
  setText(ref.summary, summaryText);
  setAttr(ref.summary, 'title', summaryText || null);

  const modelChipText = node.model && node.kind !== 'handoff' && !summaryText.includes(node.model) ? node.model : '';
  const tokTotal = node.tokens?.totalTokens || node.tokens?.outputTokens || 0;
  const tokChipText = tokTotal > 0 ? `${compact(tokTotal)} tok` : '';
  const durChipText = formatDurationMs(node.durationMs);
  const clkChipText = formatClock(ctx, node.time);

  ref.mChip = syncChip(ref.badges, ref.mChip, modelChipText, 'timeline-chip', modelChipText);
  ref.tChip = syncChip(ref.badges, ref.tChip, tokChipText, 'timeline-chip');
  ref.dChip = syncChip(ref.badges, ref.dChip, durChipText, 'timeline-chip');
  ref.cChip = syncChip(ref.badges, ref.cChip, clkChipText, 'timeline-chip is-time');

  if (hasChildren) {
    if (!ref.childrenEl) {
      const kidsEl = document.createElement('div');
      kidsEl.className = 'timeline-children';
      el.appendChild(kidsEl);
      ref.childrenEl = kidsEl;
    }
    if (!panelMotion.has(ref.childrenEl)) setHidden(ref.childrenEl, collapsed);
    reconcileTimelineList(ctx, ref.childrenEl, ref.childMap, children, depth + 1, lang, nodeSigs);
  } else if (ref.childrenEl) {
    ref.childrenEl.remove();
    ref.childrenEl = null;
    ref.childMap.clear();
  }
}

export function reconcileTimelineList(
  ctx: PanelDomContext,
  container: HTMLElement,
  existingMap: Map<string, HTMLElement>,
  nodes: ReadonlyArray<TimelineNode>,
  depth: number,
  lang: string,
  nodeSigs: WeakMap<TimelineNode, string>,
): void {
  const desiredKeys = new Set<string>();
  for (let i = 0; i < nodes.length; i++) desiredKeys.add(nodeKey(nodes[i], depth, i));

  for (const [key, nodeEl] of existingMap) {
    if (!desiredKeys.has(key)) {
      nodeEl.remove();
      existingMap.delete(key);
    }
  }

  if (container.children.length === 0 && nodes.length > 0) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < nodes.length; i++) {
      const key = nodeKey(nodes[i], depth, i);
      let nodeEl = existingMap.get(key);
      if (!nodeEl) {
        nodeEl = createTimelineNodeShell();
        existingMap.set(key, nodeEl);
      }
      syncTimelineNode(ctx, nodeEl, nodes[i], depth, lang, nodeSigs);
      frag.appendChild(nodeEl);
    }
    container.appendChild(frag);
    return;
  }

  let cursor: Element | null = container.firstElementChild;
  for (let i = 0; i < nodes.length; i++) {
    const key = nodeKey(nodes[i], depth, i);
    let nodeEl = existingMap.get(key);
    if (!nodeEl) {
      nodeEl = createTimelineNodeShell();
      existingMap.set(key, nodeEl);
    }
    syncTimelineNode(ctx, nodeEl, nodes[i], depth, lang, nodeSigs);
    if (nodeEl !== cursor) container.insertBefore(nodeEl, cursor);
    else cursor = cursor.nextElementSibling;
  }
}

export async function renderLargeRootBurst(
  ctx: PanelDomContext,
  treeEl: HTMLElement,
  rootNodes: Map<string, HTMLElement>,
  getRenderGen: () => number,
  nodes: ReadonlyArray<TimelineNode>,
  lang: string,
  nodeSigs: WeakMap<TimelineNode, string>,
  gen: number,
): Promise<void> {
  const BATCH_BUDGET_MS = 28;
  let i = 0;
  while (i < nodes.length) {
    if (getRenderGen() !== gen || !ctx.state.timelineEnabled) return;
    const deadline = performance.now() + BATCH_BUDGET_MS;
    const frag = document.createDocumentFragment();
    let count = 0;
    while (i < nodes.length) {
      const node = nodes[i];
      const key = nodeKey(node, 0, i);
      let nodeEl = rootNodes.get(key);
      if (!nodeEl) {
        nodeEl = createTimelineNodeShell();
        rootNodes.set(key, nodeEl);
      }
      syncTimelineNode(ctx, nodeEl, node, 0, lang, nodeSigs);
      frag.appendChild(nodeEl);
      i++;
      count++;
      if (count >= 16 && performance.now() >= deadline) break;
    }
    treeEl.appendChild(frag);
    if (i < nodes.length) await yieldToMain();
  }
}
