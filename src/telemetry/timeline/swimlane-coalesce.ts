import type { TimelineLane, TimelineSwimlaneItem } from '../../contracts/timeline.ts';

const DEFAULT_CONTAINER_WIDTH_PX = 600;
const DEFAULT_MIN_PX_WIDTH = 1.5;
const DEFAULT_MAX_SEGMENTS = 128;
const MIN_WIDTH_RATIO = 0.01;
const MIN_LEFT_PCT = 0;
const MAX_LEFT_PCT = 98.5;
const MIN_WIDTH_PCT = 1.5;

export interface SwimlaneInputItem {
  index?: number;
  kind?: TimelineLane | string | null;
  model?: string | null;
  modelLabel?: string | null;
  label?: string | null;
  phase?: string | null;
  toolName?: string | null;
  startMs?: number | null;
  endMs?: number | null;
  startRatio?: number | null;
  widthRatio?: number | null;
  stepStart?: number | null;
  stepEnd?: number | null;
  stepCount?: number | null;
  calls?: number | null;
  hasError?: boolean | null;
}

export interface CoalesceSwimlanesInput {
  lanes: readonly SwimlaneInputItem[];
  totalStartMs?: number | null;
  spanMs?: number | null;
  minPxWidth?: number | null;
  containerWidthPx?: number | null;
  maxSegments?: number | null;
}

export interface CoalescedSwimlaneItem extends TimelineSwimlaneItem {
  index: number;
  modelLabel?: string;
  phase?: string;
  toolName?: string;
  leftPct: number;
  widthPct: number;
  stepCount?: number;
  hasError: boolean;
}

export interface SwimlaneKindCounts {
  plan: number;
  worker: number;
  tool: number;
  subagent: number;
  handoff: number;
}

export interface SwimlaneCoalesceSummary {
  inputCount: number;
  outputCount: number;
  mergedCount: number;
  totalCalls: number;
  errorCount: number;
  byKind: SwimlaneKindCounts;
}

export interface CoalesceSwimlanesOutput {
  lanes: CoalescedSwimlaneItem[];
  totalStartMs: number;
  spanMs: number;
  summary: SwimlaneCoalesceSummary;
}

interface WorkingLane {
  origIndex: number;
  item: CoalescedSwimlaneItem;
}

interface TrackMergeState {
  alive: Uint8Array;
  ver: Uint32Array;
  prevAny: Int32Array;
  nextAny: Int32Array;
  prevSame: Int32Array;
  nextSame: Int32Array;
  keyOf: Int32Array;
  keyToId: Map<string, number>;
  keyHead: number[];
}

function encodeLaneKey(model: string | null, phase: string | undefined): string {
  return `${model === null ? '0:' : `1:${model.length}:${model}`}|${phase === undefined ? '0' : `1:${phase}`}`;
}

function laneGap(prev: CoalescedSwimlaneItem, curr: CoalescedSwimlaneItem): number {
  return curr.startRatio - Math.min(1, prev.startRatio + prev.widthRatio);
}

/**
 * Allocation-free flat typed-array binary min-heap for secondary coalesce candidates.
 * Ordering: smallest `gap` first, breaking equal gaps by `(ti, i, j, verI, verJ)`.
 */
class CandidateMinHeap {
  size = 0;
  private cap: number;
  private gaps: Float64Array;
  private tis: Uint8Array;
  private is: Int32Array;
  private js: Int32Array;
  private verIs: Uint32Array;
  private verJs: Uint32Array;

  popTi = 0;
  popI = 0;
  popJ = 0;
  popVerI = 0;
  popVerJ = 0;

  constructor(initialCap: number) {
    const cap = Math.max(16, initialCap);
    this.cap = cap;
    this.gaps = new Float64Array(cap);
    this.tis = new Uint8Array(cap);
    this.is = new Int32Array(cap);
    this.js = new Int32Array(cap);
    this.verIs = new Uint32Array(cap);
    this.verJs = new Uint32Array(cap);
  }

  private grow(): void {
    const nextCap = this.cap * 2;
    const gaps = new Float64Array(nextCap);
    const tis = new Uint8Array(nextCap);
    const is = new Int32Array(nextCap);
    const js = new Int32Array(nextCap);
    const verIs = new Uint32Array(nextCap);
    const verJs = new Uint32Array(nextCap);
    gaps.set(this.gaps);
    tis.set(this.tis);
    is.set(this.is);
    js.set(this.js);
    verIs.set(this.verIs);
    verJs.set(this.verJs);
    this.cap = nextCap;
    this.gaps = gaps;
    this.tis = tis;
    this.is = is;
    this.js = js;
    this.verIs = verIs;
    this.verJs = verJs;
  }

  private less(a: number, b: number): boolean {
    const ga = this.gaps[a];
    const gb = this.gaps[b];
    if (ga !== gb) return ga < gb;
    const ta = this.tis[a];
    const tb = this.tis[b];
    if (ta !== tb) return ta < tb;
    const ia = this.is[a];
    const ib = this.is[b];
    if (ia !== ib) return ia < ib;
    const ja = this.js[a];
    const jb = this.js[b];
    if (ja !== jb) return ja < jb;
    const va = this.verIs[a];
    const vb = this.verIs[b];
    if (va !== vb) return va < vb;
    return this.verJs[a] < this.verJs[b];
  }

  private swap(a: number, b: number): void {
    const tg = this.gaps[a]; this.gaps[a] = this.gaps[b]; this.gaps[b] = tg;
    const tt = this.tis[a]; this.tis[a] = this.tis[b]; this.tis[b] = tt;
    const ti = this.is[a]; this.is[a] = this.is[b]; this.is[b] = ti;
    const tj = this.js[a]; this.js[a] = this.js[b]; this.js[b] = tj;
    const tvi = this.verIs[a]; this.verIs[a] = this.verIs[b]; this.verIs[b] = tvi;
    const tvj = this.verJs[a]; this.verJs[a] = this.verJs[b]; this.verJs[b] = tvj;
  }

  push(gap: number, ti: number, i: number, j: number, verI: number, verJ: number): void {
    if (this.size === this.cap) this.grow();
    let idx = this.size++;
    this.gaps[idx] = gap === 0 ? 0 : gap;
    this.tis[idx] = ti;
    this.is[idx] = i;
    this.js[idx] = j;
    this.verIs[idx] = verI;
    this.verJs[idx] = verJ;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (!this.less(idx, parent)) break;
      this.swap(idx, parent);
      idx = parent;
    }
  }

  pop(): boolean {
    const n = this.size;
    if (n === 0) return false;
    this.popTi = this.tis[0];
    this.popI = this.is[0];
    this.popJ = this.js[0];
    this.popVerI = this.verIs[0];
    this.popVerJ = this.verJs[0];
    const last = n - 1;
    this.size = last;
    if (last > 0) {
      this.gaps[0] = this.gaps[last];
      this.tis[0] = this.tis[last];
      this.is[0] = this.is[last];
      this.js[0] = this.js[last];
      this.verIs[0] = this.verIs[last];
      this.verJs[0] = this.verJs[last];
      let idx = 0;
      for (;;) {
        const left = (idx << 1) + 1;
        if (left >= last) break;
        const right = left + 1;
        let smallest = left;
        if (right < last && this.less(right, left)) smallest = right;
        if (!this.less(smallest, idx)) break;
        this.swap(idx, smallest);
        idx = smallest;
      }
    }
    return true;
  }
}

function getOrInsertKeyId(st: TrackMergeState, model: string | null, phase: string | undefined): number {
  const key = encodeLaneKey(model, phase);
  const existing = st.keyToId.get(key);
  if (existing !== undefined) return existing;
  const id = st.keyHead.length;
  st.keyHead.push(-1);
  st.keyToId.set(key, id);
  return id;
}

function secondaryCoalesceTracks(
  coalescedTracks: CoalescedSwimlaneItem[][],
  totalStartMs: number,
  spanMs: number,
  maxSegments: number,
): CoalescedSwimlaneItem[] {
  let total = 0;
  for (let ti = 0; ti < 5; ti++) total += coalescedTracks[ti].length;
  if (total <= maxSegments) return coalescedTracks.flat();

  const sameHeap = new CandidateMinHeap(total * 2);
  let anyHeap: CandidateMinHeap | null = null;
  let anyReady = false;
  const states: TrackMergeState[] = new Array(5);

  for (let ti = 0; ti < 5; ti++) {
    const track = coalescedTracks[ti];
    const n = track.length;
    const st: TrackMergeState = {
      alive: new Uint8Array(n).fill(1),
      ver: new Uint32Array(n),
      prevAny: new Int32Array(0),
      nextAny: new Int32Array(0),
      prevSame: new Int32Array(n).fill(-1),
      nextSame: new Int32Array(n).fill(-1),
      keyOf: new Int32Array(n),
      keyToId: new Map(),
      keyHead: [],
    };
    const keyTail: number[] = [];
    for (let i = 0; i < n; i++) {
      const kid = getOrInsertKeyId(st, track[i].model, track[i].phase);
      if (keyTail.length <= kid) keyTail.push(-1);
      st.keyOf[i] = kid;
      const tail = keyTail[kid];
      if (tail === -1) {
        st.keyHead[kid] = i;
        keyTail[kid] = i;
      } else {
        st.nextSame[tail] = i;
        st.prevSame[i] = tail;
        keyTail[kid] = i;
        sameHeap.push(laneGap(track[tail], track[i]), ti, tail, i, 0, 0);
      }
    }
    states[ti] = st;
  }

  const initAnyHeap = (): CandidateMinHeap => {
    anyReady = true;
    const heap = new CandidateMinHeap(Math.max(32, total * 2));
    for (let ti = 0; ti < 5; ti++) {
      const track = coalescedTracks[ti];
      const n = track.length;
      const st = states[ti];
      const prevAny = new Int32Array(n).fill(-1);
      const nextAny = new Int32Array(n).fill(-1);
      let prev = -1;
      for (let i = 0; i < n; i++) {
        if (st.alive[i] !== 1) continue;
        if (prev !== -1) {
          prevAny[i] = prev;
          nextAny[prev] = i;
          heap.push(laneGap(track[prev], track[i]), ti, prev, i, st.ver[prev], st.ver[i]);
        }
        prev = i;
      }
      st.prevAny = prevAny;
      st.nextAny = nextAny;
    }
    anyHeap = heap;
    return heap;
  };

  while (total > maxSegments) {
    let picked = false;
    let isSame = false;
    let ti = 0;
    let i = 0;
    let j = 0;

    while (sameHeap.pop()) {
      const cti = sameHeap.popTi;
      const ci = sameHeap.popI;
      const cj = sameHeap.popJ;
      const st = states[cti];
      if (
        st.alive[ci] === 1 &&
        st.alive[cj] === 1 &&
        st.ver[ci] === sameHeap.popVerI &&
        st.ver[cj] === sameHeap.popVerJ &&
        st.nextSame[ci] === cj
      ) {
        picked = true;
        isSame = true;
        ti = cti;
        i = ci;
        j = cj;
        break;
      }
    }

    if (!picked) {
      const heap: CandidateMinHeap = anyHeap ?? initAnyHeap();
      while (heap.pop()) {
        const cti = heap.popTi;
        const ci = heap.popI;
        const cj = heap.popJ;
        const st = states[cti];
        if (
          st.alive[ci] === 1 &&
          st.alive[cj] === 1 &&
          st.ver[ci] === heap.popVerI &&
          st.ver[cj] === heap.popVerJ &&
          st.nextAny[ci] === cj
        ) {
          picked = true;
          ti = cti;
          i = ci;
          j = cj;
          break;
        }
      }
    }
    if (!picked) break;

    total -= 1;
    const st = states[ti];
    const track = coalescedTracks[ti];

    let pj = -1;
    let nj = -1;
    if (anyReady) {
      pj = st.prevAny[j];
      nj = st.nextAny[j];
      if (pj !== -1) st.nextAny[pj] = nj;
      if (nj !== -1) st.prevAny[nj] = pj;
      st.prevAny[j] = -1;
      st.nextAny[j] = -1;
    }

    const kj = st.keyOf[j];
    const psj = st.prevSame[j];
    const nsj = st.nextSame[j];
    if (psj !== -1) st.nextSame[psj] = nsj;
    else st.keyHead[kj] = nsj;
    if (nsj !== -1) st.prevSame[nsj] = psj;
    st.prevSame[j] = -1;
    st.nextSame[j] = -1;

    const prevModel = track[i].model;
    const prevPhase = track[i].phase;

    st.alive[j] = 0;
    st.ver[j] = (st.ver[j] + 1) >>> 0;
    mergeInto(track[i], track[j], totalStartMs, spanMs);
    const verI = (st.ver[i] + 1) >>> 0;
    st.ver[i] = verI;

    if (anyReady && pj !== -1 && nj !== -1 && pj !== i) {
      anyHeap!.push(laneGap(track[pj], track[nj]), ti, pj, nj, st.ver[pj], st.ver[nj]);
    }
    if (psj !== -1 && nsj !== -1 && psj !== i) {
      sameHeap.push(laneGap(track[psj], track[nsj]), ti, psj, nsj, st.ver[psj], st.ver[nsj]);
    }

    // Same-key merges never alter (model, phase); only check key relocation on any-merges.
    if (!isSame && (track[i].model !== prevModel || track[i].phase !== prevPhase)) {
      const newK = getOrInsertKeyId(st, track[i].model, track[i].phase);
      const oldK = st.keyOf[i];
      if (newK !== oldK) {
        const psi = st.prevSame[i];
        const nsi = st.nextSame[i];
        if (psi !== -1) st.nextSame[psi] = nsi;
        else st.keyHead[oldK] = nsi;
        if (nsi !== -1) st.prevSame[nsi] = psi;
        if (psi !== -1 && nsi !== -1) {
          sameHeap.push(laneGap(track[psi], track[nsi]), ti, psi, nsi, st.ver[psi], st.ver[nsi]);
        }

        let prev = -1;
        let cur = st.keyHead[newK];
        while (cur !== -1 && cur < i) {
          prev = cur;
          cur = st.nextSame[cur];
        }
        st.prevSame[i] = prev;
        st.nextSame[i] = cur;
        if (prev !== -1) st.nextSame[prev] = i;
        else st.keyHead[newK] = i;
        if (cur !== -1) st.prevSame[cur] = i;
        st.keyOf[i] = newK;
      }
    }

    if (anyReady) {
      const pa = st.prevAny[i];
      if (pa !== -1) anyHeap!.push(laneGap(track[pa], track[i]), ti, pa, i, st.ver[pa], verI);
      const na = st.nextAny[i];
      if (na !== -1) anyHeap!.push(laneGap(track[i], track[na]), ti, i, na, verI, st.ver[na]);
    }
    const ps = st.prevSame[i];
    if (ps !== -1) sameHeap.push(laneGap(track[ps], track[i]), ti, ps, i, st.ver[ps], verI);
    const ns = st.nextSame[i];
    if (ns !== -1) sameHeap.push(laneGap(track[i], track[ns]), ti, i, ns, verI, st.ver[ns]);
  }

  const out: CoalescedSwimlaneItem[] = [];
  for (let ti = 0; ti < 5; ti++) {
    const track = coalescedTracks[ti];
    const alive = states[ti].alive;
    for (let idx = 0; idx < track.length; idx++) {
      if (alive[idx] === 1) out.push(track[idx]);
    }
  }
  return out;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function round2(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const sign = v < 0 ? -1 : 1;
  const scaled = Math.round(Math.abs(v) * 100);
  return scaled === 0 ? 0 : (sign * scaled) / 100;
}

function cleanOptStr(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toNonNegInt(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return undefined;
  return Math.floor(val);
}

function parseLaneKind(kind: unknown, phase: unknown): TimelineLane {
  if (typeof kind === 'string') {
    const trimmed = kind.trim();
    if (
      trimmed === 'plan' ||
      trimmed === 'worker' ||
      trimmed === 'tool' ||
      trimmed === 'subagent' ||
      trimmed === 'handoff'
    ) {
      return trimmed;
    }
  }
  if (typeof phase === 'string') {
    const trimmed = phase.trim();
    if (
      trimmed === 'plan' ||
      trimmed === 'worker' ||
      trimmed === 'tool' ||
      trimmed === 'subagent' ||
      trimmed === 'handoff'
    ) {
      return trimmed;
    }
  }
  return 'worker';
}

function trackRank(kind: TimelineLane): number {
  switch (kind) {
    case 'plan':
      return 0;
    case 'worker':
      return 1;
    case 'tool':
      return 2;
    case 'subagent':
      return 3;
    case 'handoff':
      return 4;
  }
}

function recomputeRatios(
  item: CoalescedSwimlaneItem,
  totalStartMs: number,
  spanMs: number,
): void {
  const startRatio = clamp01((item.startMs - totalStartMs) / spanMs);
  const rawWidth = clamp01((item.endMs - item.startMs) / spanMs);
  item.startRatio = startRatio;
  item.widthRatio =
    item.endMs === item.startMs && item.kind === 'handoff'
      ? MIN_WIDTH_RATIO
      : Math.max(MIN_WIDTH_RATIO, rawWidth);
}

function finalizePcts(item: CoalescedSwimlaneItem): void {
  const leftPct = round2(Math.min(MAX_LEFT_PCT, Math.max(MIN_LEFT_PCT, item.startRatio * 100)));
  const widthPct = round2(Math.min(100 - leftPct, Math.max(MIN_WIDTH_PCT, item.widthRatio * 100)));
  item.leftPct = leftPct;
  item.widthPct = widthPct;
}

function mergeInto(
  prev: CoalescedSwimlaneItem,
  curr: CoalescedSwimlaneItem,
  totalStartMs: number,
  spanMs: number,
): void {
  if (curr.startMs < prev.startMs) prev.startMs = curr.startMs;
  if (curr.endMs > prev.endMs) prev.endMs = curr.endMs;
  prev.stepStart = Math.min(prev.stepStart, curr.stepStart);
  prev.stepEnd = Math.max(prev.stepEnd, curr.stepEnd);
  prev.calls += curr.calls;
  if (prev.stepCount !== undefined || curr.stepCount !== undefined) {
    prev.stepCount = (prev.stepCount ?? 0) + (curr.stepCount ?? 0);
  }
  prev.hasError = prev.hasError || curr.hasError;
  if (prev.model !== curr.model) {
    prev.model = null;
    prev.modelLabel = 'mixed';
    if (prev.kind !== 'tool') {
      prev.label = 'mixed';
    }
  } else if (prev.modelLabel === undefined && curr.modelLabel !== undefined) {
    prev.modelLabel = curr.modelLabel;
  }
  if (prev.phase !== curr.phase) {
    delete prev.phase;
  }
  if (prev.toolName !== undefined && curr.toolName !== undefined && prev.toolName !== curr.toolName) {
    prev.toolName = 'mixed';
  } else if (prev.toolName === undefined && curr.toolName !== undefined) {
    prev.toolName = curr.toolName;
  }
  if (
    prev.kind === 'tool' &&
    prev.label.endsWith(' tools') &&
    curr.label.endsWith(' tools')
  ) {
    prev.label = `${prev.calls} tools`;
  }
  recomputeRatios(prev, totalStartMs, spanMs);
}

/**
 * Pure-TS swimlane coalescer with 100% parity to `svg_compiler::coalesce_swimlanes`.
 */
export function coalesceSwimlanesFallback(
  input: CoalesceSwimlanesInput,
): CoalesceSwimlanesOutput {
  const rawLanes = Array.isArray(input?.lanes) ? input.lanes : [];
  const inputCount = rawLanes.length;
  const containerWidthPx =
    typeof input?.containerWidthPx === 'number' &&
    Number.isFinite(input.containerWidthPx) &&
    input.containerWidthPx > 0
      ? input.containerWidthPx
      : DEFAULT_CONTAINER_WIDTH_PX;
  const minPxWidth =
    typeof input?.minPxWidth === 'number' &&
    Number.isFinite(input.minPxWidth) &&
    input.minPxWidth >= 0
      ? input.minPxWidth
      : DEFAULT_MIN_PX_WIDTH;
  const minGapRatio = clamp01(minPxWidth / containerWidthPx);
  const maxSegments =
    typeof input?.maxSegments === 'number' &&
    Number.isFinite(input.maxSegments) &&
    input.maxSegments >= 1
      ? Math.floor(input.maxSegments)
      : DEFAULT_MAX_SEGMENTS;

  const normalized: WorkingLane[] = [];
  for (let origIndex = 0; origIndex < rawLanes.length; origIndex++) {
    const raw = rawLanes[origIndex] || {};
    const phase = cleanOptStr(raw.phase);
    const kind = parseLaneKind(raw.kind, phase);
    const model = cleanOptStr(raw.model) ?? null;
    const modelLabel = cleanOptStr(raw.modelLabel);
    const toolName = cleanOptStr(raw.toolName);
    const label = cleanOptStr(raw.label) ?? modelLabel ?? model ?? kind;
    const startMs =
      typeof raw.startMs === 'number' && Number.isFinite(raw.startMs) && raw.startMs >= 0
        ? raw.startMs
        : 0;
    const endMs =
      typeof raw.endMs === 'number' && Number.isFinite(raw.endMs) && raw.endMs >= startMs
        ? raw.endMs
        : startMs;
    const stepStart = toNonNegInt(raw.stepStart) ?? 0;
    const stepEnd = Math.max(stepStart, toNonNegInt(raw.stepEnd) ?? stepStart);
    const stepCount = toNonNegInt(raw.stepCount);
    const calls = toNonNegInt(raw.calls) ?? stepCount ?? 1;
    const hasError = raw.hasError === true;

    const item: CoalescedSwimlaneItem = {
      index: 0,
      kind,
      model,
      label,
      startMs,
      endMs,
      startRatio: 0,
      widthRatio: MIN_WIDTH_RATIO,
      leftPct: 0,
      widthPct: MIN_WIDTH_PCT,
      stepStart,
      stepEnd,
      calls,
      hasError,
    };
    if (modelLabel !== undefined) item.modelLabel = modelLabel;
    if (phase !== undefined) item.phase = phase;
    if (toolName !== undefined) item.toolName = toolName;
    if (stepCount !== undefined) item.stepCount = stepCount;

    normalized.push({
      origIndex: toNonNegInt(raw.index) ?? origIndex,
      item,
    });
  }

  let totalStartMs: number;
  if (typeof input?.totalStartMs === 'number' && Number.isFinite(input.totalStartMs)) {
    totalStartMs = input.totalStartMs;
  } else if (normalized.length === 0) {
    totalStartMs = 0;
  } else {
    totalStartMs = normalized[0].item.startMs;
    for (let i = 1; i < normalized.length; i++) {
      if (normalized[i].item.startMs < totalStartMs) totalStartMs = normalized[i].item.startMs;
    }
  }

  let spanMs: number;
  if (typeof input?.spanMs === 'number' && Number.isFinite(input.spanMs)) {
    spanMs = Math.max(1, input.spanMs);
  } else if (normalized.length === 0) {
    spanMs = 1;
  } else {
    let maxEnd = totalStartMs;
    for (const entry of normalized) {
      if (entry.item.endMs > maxEnd) maxEnd = entry.item.endMs;
    }
    spanMs = Math.max(1, maxEnd - totalStartMs);
  }

  const tracks: WorkingLane[][] = [[], [], [], [], []];
  for (const entry of normalized) {
    recomputeRatios(entry.item, totalStartMs, spanMs);
    tracks[trackRank(entry.item.kind)].push(entry);
  }

  const coalescedTracks: CoalescedSwimlaneItem[][] = [[], [], [], [], []];
  for (let ti = 0; ti < 5; ti++) {
    const track = tracks[ti];
    track.sort(
      (a, b) =>
        a.item.startMs - b.item.startMs ||
        a.item.endMs - b.item.endMs ||
        a.item.stepStart - b.item.stepStart ||
        a.origIndex - b.origIndex,
    );
    const outTrack = coalescedTracks[ti];
    const lastByKey = new Map<string, number>();
    for (const entry of track) {
      const key = encodeLaneKey(entry.item.model, entry.item.phase);
      const prevIdx = lastByKey.get(key);
      const canMerge =
        prevIdx !== undefined &&
        entry.item.startRatio -
          Math.min(1, outTrack[prevIdx].startRatio + outTrack[prevIdx].widthRatio) <=
          minGapRatio;
      if (canMerge && prevIdx !== undefined) {
        mergeInto(outTrack[prevIdx], entry.item, totalStartMs, spanMs);
      } else {
        lastByKey.set(key, outTrack.length);
        outTrack.push(entry.item);
      }
    }
    outTrack.sort(
      (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.stepStart - b.stepStart,
    );
  }

  const out: CoalescedSwimlaneItem[] = secondaryCoalesceTracks(
    coalescedTracks,
    totalStartMs,
    spanMs,
    maxSegments,
  );
  out.sort(
    (a, b) =>
      a.startMs - b.startMs ||
      trackRank(a.kind) - trackRank(b.kind) ||
      a.endMs - b.endMs ||
      a.stepStart - b.stepStart,
  );

  let totalCalls = 0;
  let errorCount = 0;
  const byKind: SwimlaneKindCounts = {
    plan: 0,
    worker: 0,
    tool: 0,
    subagent: 0,
    handoff: 0,
  };

  for (let idx = 0; idx < out.length; idx++) {
    const item = out[idx];
    item.index = idx;
    finalizePcts(item);
    totalCalls += item.calls;
    if (item.hasError) errorCount += 1;
    byKind[item.kind] += 1;
  }

  return {
    lanes: out,
    totalStartMs,
    spanMs,
    summary: {
      inputCount,
      outputCount: out.length,
      mergedCount: Math.max(0, inputCount - out.length),
      totalCalls,
      errorCount,
      byKind,
    },
  };
}

export function coalesceSwimlanesFallbackJson(inputJson: string): string {
  const parsed = JSON.parse(inputJson) as CoalesceSwimlanesInput;
  return JSON.stringify(coalesceSwimlanesFallback(parsed));
}
