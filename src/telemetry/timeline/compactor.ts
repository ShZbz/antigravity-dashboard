import type {
  ModelTimelineSnapshot,
  TimelineLane,
  TimelineNode,
  TimelineNodeKind,
  TimelineRole,
  TimelineSwimlaneItem,
  TimelineTokenCounts,
} from '../../contracts/timeline.ts';
import { formatModelName } from '../context.ts';
import { normalizeConversationId } from '../delegation/delegation.ts';
import { tokenCount } from '../metrics/index.ts';
import { clamp01, cleanStr, iso, parseTs, summarizeMeta } from './categorizer.ts';

export const MAX_TIMELINE_NODES = 400;
export const MAX_TIMELINE_BYTES = 192 * 1024;

export interface CompactTimelineOptions {
  maxNodes?: number;
  maxBytes?: number;
}

const VALID_KINDS = new Set<TimelineNodeKind>(['turn', 'phase', 'handoff', 'model_call', 'tool_group', 'subagent', 'error']);
const VALID_ROLES = new Set<TimelineRole>(['plan', 'worker', 'subagent', 'model']);
const VALID_LANES = new Set<TimelineLane>(['plan', 'worker', 'tool', 'subagent', 'handoff']);
const TOKEN_KEYS: ReadonlyArray<keyof TimelineTokenCounts> = ['inputTokens', 'outputTokens', 'thinkingTokens', 'cachedTokens', 'totalTokens'];

export function countTimelineNodes(nodes: unknown): number {
  if (!Array.isArray(nodes)) return 0;
  let count = 0;
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    count += 1 + countTimelineNodes((n as { children?: unknown }).children);
  }
  return count;
}

function sanitizeNode(n: unknown, idx = 0): TimelineNode | null {
  if (!n || typeof n !== 'object') return null;
  const raw = n as Record<string, unknown>;
  const kind: TimelineNodeKind = VALID_KINDS.has(raw.kind as TimelineNodeKind) ? (raw.kind as TimelineNodeKind) : 'model_call';
  const role: TimelineRole | null = VALID_ROLES.has(raw.role as TimelineRole) ? (raw.role as TimelineRole) : null;
  let tokens: TimelineTokenCounts | null = null;
  if (raw.tokens && typeof raw.tokens === 'object') {
    const rawTokens = raw.tokens as Record<string, unknown>;
    const t: TimelineTokenCounts = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 };
    for (const k of TOKEN_KEYS) t[k] = tokenCount(rawTokens[k]) ?? 0;
    tokens = t;
  }
  const children = Array.isArray(raw.children)
    ? raw.children.map((c, i) => sanitizeNode(c, i)).filter((c): c is TimelineNode => c !== null)
    : [];
  return {
    id: cleanStr(raw.id, 64) || `${kind}-${idx}`,
    kind,
    time: iso(parseTs(raw.time)),
    durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? Math.round(raw.durationMs) : 0,
    model: formatModelName(raw.model),
    role,
    event: cleanStr(raw.event, 48) || kind,
    meta: summarizeMeta(raw.meta),
    tokens,
    childConversationId: normalizeConversationId(raw.childConversationId) || null,
    children,
  };
}

function sanitizeSwimlane(s: unknown): TimelineSwimlaneItem | null {
  if (!s || typeof s !== 'object') return null;
  const raw = s as Record<string, unknown>;
  if (!VALID_LANES.has(raw.kind as TimelineLane)) return null;
  const kind = raw.kind as TimelineLane;
  const startMs = typeof raw.startMs === 'number' && Number.isFinite(raw.startMs) && raw.startMs >= 0 ? Math.round(raw.startMs) : 0;
  const endMs = typeof raw.endMs === 'number' && Number.isFinite(raw.endMs) && raw.endMs >= startMs ? Math.round(raw.endMs) : startMs;
  return {
    kind,
    model: formatModelName(raw.model),
    label: cleanStr(raw.label, 80) || kind,
    startMs,
    endMs,
    startRatio: clamp01(raw.startRatio),
    widthRatio: clamp01(raw.widthRatio),
    stepStart: tokenCount(raw.stepStart) ?? 0,
    stepEnd: tokenCount(raw.stepEnd) ?? 0,
    calls: tokenCount(raw.calls) ?? 0,
  };
}

function foldNodeTools(node: TimelineNode): number {
  if (!Array.isArray(node.children) || !node.children.length) return 0;
  const toolChildren = node.children.filter((c) => c.kind === 'tool_group');
  if (toolChildren.length > 1) {
    let totalCount = 0, okCount = 0, errorCount = 0, dur = 0;
    let removed = toolChildren.length - 1;
    for (let i = 0; i < toolChildren.length; i++) {
      const tc = toolChildren[i];
      totalCount += tc.meta?.count || 1;
      okCount += tc.meta?.okCount || 0;
      errorCount += tc.meta?.errorCount || 0;
      dur += tc.durationMs || 0;
      if (i > 0 && tc.children.length) removed += countTimelineNodes(tc.children);
    }
    const merged: TimelineNode = {
      ...toolChildren[0],
      id: `${node.id}-tools`,
      durationMs: dur,
      meta: {
        tool: 'mixed', category: 'mixed', count: totalCount, okCount, errorCount,
        stepStart: toolChildren[0].meta?.stepStart, stepEnd: toolChildren.at(-1)?.meta?.stepEnd,
      },
    };
    node.children = [merged, ...node.children.filter((c) => c.kind !== 'tool_group')];
    return removed;
  }
  if (toolChildren.length === 1 && node.kind === 'model_call') {
    const removed = 1 + countTimelineNodes(toolChildren[0].children);
    node.meta = { ...(node.meta || {}), compactedTools: (node.meta?.compactedTools || 0) + (toolChildren[0].meta?.count || 1) };
    node.children = node.children.filter((c) => c.kind !== 'tool_group');
    return removed;
  }
  return 0;
}

function compactPass(nodes: TimelineNode[], target: number, initialCount?: number): { changed: boolean; count: number } {
  let count = initialCount ?? countTimelineNodes(nodes);
  if (count <= target) return { changed: false, count };
  let changed = false;
  // Pass 1: collapse tool_groups from oldest turns forward, keeping newest turn last
  for (let ti = 0; ti < nodes.length && count > target; ti++) {
    const stack: TimelineNode[] = [nodes[ti]];
    let head = 0;
    while (head < stack.length && count > target) {
      const cur = stack[head++];
      const removed = foldNodeTools(cur);
      if (removed > 0) {
        changed = true;
        count -= removed;
      }
      const chList = cur.children;
      if (chList) {
        for (let ci = 0; ci < chList.length; ci++) stack.push(chList[ci]);
      }
    }
  }
  // Pass 2: collapse oldest phase children into phase summary (preserve subagent/handoff if space)
  for (let ti = 0; ti < nodes.length && count > target; ti++) {
    const children = nodes[ti].children;
    if (!children) continue;
    for (let ci = 0; ci < children.length && count > target; ci++) {
      const ch = children[ci];
      if (ch.kind === 'phase' && ch.children.length) {
        const removed = countTimelineNodes(ch.children);
        ch.meta = { ...(ch.meta || {}), compactedCalls: (ch.meta?.compactedCalls || 0) + ch.children.length };
        ch.children = [];
        changed = true;
        count -= removed;
      }
    }
  }
  // Pass 3: drop children on oldest turns, then trim oldest turns cleanly
  for (let ti = 0; ti < nodes.length && count > target; ti++) {
    if (nodes[ti].children.length) {
      const removed = countTimelineNodes(nodes[ti].children);
      nodes[ti].meta = { ...(nodes[ti].meta || {}), compactedChildren: nodes[ti].children.length };
      nodes[ti].children = [];
      changed = true;
      count -= removed;
    }
  }
  let dropTurns = 0;
  while (nodes.length - dropTurns > 1 && count > target) {
    const dropped = nodes[dropTurns++];
    count -= 1 + countTimelineNodes(dropped.children);
    changed = true;
  }
  if (dropTurns > 0) {
    nodes.splice(0, dropTurns);
  }
  return { changed, count };
}

interface CompactedTimelineMeta {
  maxNodes: number;
  byteLength: number;
  json: string;
}

const compactedTimelineMeta = new WeakMap<ModelTimelineSnapshot, CompactedTimelineMeta>();

export function compactTimelineWithJson(
  rawTimeline: unknown,
  {
    maxNodes = MAX_TIMELINE_NODES,
    maxBytes = MAX_TIMELINE_BYTES,
    fallbackCascadeId,
  }: CompactTimelineOptions & { fallbackCascadeId?: string } = {},
): { timeline: ModelTimelineSnapshot; json: string; byteLength: number } | null {
  if (rawTimeline && typeof rawTimeline === 'object' && !Array.isArray(rawTimeline)) {
    const existing = compactedTimelineMeta.get(rawTimeline as ModelTimelineSnapshot);
    if (
      existing &&
      existing.maxNodes <= maxNodes &&
      existing.byteLength <= maxBytes &&
      (rawTimeline as ModelTimelineSnapshot).savedAt === null &&
      ((rawTimeline as ModelTimelineSnapshot).cascadeId || !fallbackCascadeId)
    ) {
      return {
        timeline: rawTimeline as ModelTimelineSnapshot,
        json: existing.json,
        byteLength: existing.byteLength,
      };
    }
  }
  const input =
    fallbackCascadeId &&
    rawTimeline &&
    typeof rawTimeline === 'object' &&
    !Array.isArray(rawTimeline) &&
    (!(rawTimeline as Record<string, unknown>).cascadeId || (rawTimeline as Record<string, unknown>).savedAt !== null)
      ? {
          ...(rawTimeline as Record<string, unknown>),
          cascadeId: (rawTimeline as Record<string, unknown>).cascadeId || fallbackCascadeId,
          savedAt: null,
        }
      : rawTimeline;
  const safe = safeTimeline(input);
  if (!safe) return null;
  let truncated = safe.truncated === true;
  let nodeCount = countTimelineNodes(safe.nodes);
  if (nodeCount > maxNodes) {
    const pass = compactPass(safe.nodes, maxNodes, nodeCount);
    nodeCount = pass.count;
    if (pass.changed) truncated = true;
  }
  safe.truncated = truncated;
  let text = JSON.stringify(safe);
  let byteLength = Buffer.byteLength(text, 'utf8');
  while (byteLength > maxBytes) {
    safe.truncated = true;
    if (nodeCount > 4) {
      const pass = compactPass(safe.nodes, Math.max(1, Math.floor(nodeCount * 0.7)), nodeCount);
      nodeCount = pass.count;
    } else if (safe.swimlanes.length > 8) {
      safe.swimlanes = safe.swimlanes.filter((l) => l.kind !== 'tool').slice(-16);
    } else if (safe.nodes.length > 1) {
      const dropped = safe.nodes.shift()!;
      nodeCount -= 1 + countTimelineNodes(dropped.children);
    } else {
      if (safe.nodes[0]) {
        nodeCount -= countTimelineNodes(safe.nodes[0].children);
        safe.nodes[0].children = [];
      }
      safe.swimlanes = safe.swimlanes.slice(0, 4);
      text = JSON.stringify(safe);
      byteLength = Buffer.byteLength(text, 'utf8');
      break;
    }
    text = JSON.stringify(safe);
    byteLength = Buffer.byteLength(text, 'utf8');
  }
  if (safe.savedAt === null) {
    compactedTimelineMeta.set(safe, { maxNodes, byteLength, json: text });
  }
  return { timeline: safe, json: text, byteLength };
}

export function compactTimeline(
  rawTimeline: unknown,
  opts: CompactTimelineOptions = {},
): ModelTimelineSnapshot | null {
  return compactTimelineWithJson(rawTimeline, opts)?.timeline ?? null;
}

export function safeTimeline(value: unknown, opts: CompactTimelineOptions | null = null): ModelTimelineSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.enabled !== true) return null;
  const cascadeId = normalizeConversationId(raw.cascadeId) || cleanStr(raw.cascadeId, 64);
  if (!cascadeId) return null;
  const base: ModelTimelineSnapshot = {
    enabled: true,
    cascadeId,
    planModel: formatModelName(raw.planModel),
    activeModel: formatModelName(raw.activeModel),
    startedAt: iso(parseTs(raw.startedAt)),
    endedAt: iso(parseTs(raw.endedAt)),
    durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? Math.round(raw.durationMs) : 0,
    swimlanes: Array.isArray(raw.swimlanes) ? raw.swimlanes.map(sanitizeSwimlane).filter((s): s is TimelineSwimlaneItem => s !== null).slice(0, 128) : [],
    nodes: Array.isArray(raw.nodes) ? raw.nodes.map((n, i) => sanitizeNode(n, i)).filter((n): n is TimelineNode => n !== null) : [],
    truncated: raw.truncated === true,
    savedAt: iso(parseTs(raw.savedAt)),
  };
  return opts ? compactTimeline(base, opts) : base;
}
