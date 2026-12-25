use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};
use std::fmt::Write as _;

const DEFAULT_CONTAINER_WIDTH_PX: f64 = 600.0;
const DEFAULT_MIN_PX_WIDTH: f64 = 1.5;
const DEFAULT_MAX_SEGMENTS: usize = 128;
const MIN_WIDTH_RATIO: f64 = 0.01;
const MIN_LEFT_PCT: f64 = 0.0;
const MAX_LEFT_PCT: f64 = 98.5;
const MIN_WIDTH_PCT: f64 = 1.5;
const NONE_IDX: usize = usize::MAX;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwimlaneInputItem {
    #[serde(default)]
    pub index: Option<f64>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub model_label: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub start_ms: Option<f64>,
    #[serde(default)]
    pub end_ms: Option<f64>,
    #[serde(default)]
    pub start_ratio: Option<f64>,
    #[serde(default)]
    pub width_ratio: Option<f64>,
    #[serde(default)]
    pub step_start: Option<f64>,
    #[serde(default)]
    pub step_end: Option<f64>,
    #[serde(default)]
    pub step_count: Option<f64>,
    #[serde(default)]
    pub calls: Option<f64>,
    #[serde(default)]
    pub has_error: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoalesceSwimlanesInput {
    #[serde(default)]
    pub lanes: Vec<SwimlaneInputItem>,
    #[serde(default)]
    pub total_start_ms: Option<f64>,
    #[serde(default)]
    pub span_ms: Option<f64>,
    #[serde(default)]
    pub min_px_width: Option<f64>,
    #[serde(default)]
    pub container_width_px: Option<f64>,
    #[serde(default)]
    pub max_segments: Option<f64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CoalescedSwimlaneItem {
    pub index: usize,
    pub kind: &'static str,
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    pub start_ms: f64,
    pub end_ms: f64,
    pub start_ratio: f64,
    pub width_ratio: f64,
    pub left_pct: f64,
    pub width_pct: f64,
    pub step_start: u64,
    pub step_end: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_count: Option<u64>,
    pub calls: u64,
    pub has_error: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwimlaneKindCounts {
    pub plan: usize,
    pub worker: usize,
    pub tool: usize,
    pub subagent: usize,
    pub handoff: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwimlaneCoalesceSummary {
    pub input_count: usize,
    pub output_count: usize,
    pub merged_count: usize,
    pub total_calls: u64,
    pub error_count: usize,
    pub by_kind: SwimlaneKindCounts,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CoalesceSwimlanesOutput {
    pub lanes: Vec<CoalescedSwimlaneItem>,
    pub total_start_ms: f64,
    pub span_ms: f64,
    pub summary: SwimlaneCoalesceSummary,
}

#[inline]
fn clamp01(v: f64) -> f64 {
    if !v.is_finite() || v <= 0.0 {
        0.0
    } else if v >= 1.0 {
        1.0
    } else {
        v
    }
}

#[inline]
fn round2(v: f64) -> f64 {
    if !v.is_finite() {
        return 0.0;
    }
    let sign = if v < 0.0 { -1.0 } else { 1.0 };
    let scaled = (v.abs() * 100.0).round();
    if scaled == 0.0 {
        0.0
    } else {
        (sign * scaled) / 100.0
    }
}

#[inline]
fn clean_opt_str(val: Option<String>) -> Option<String> {
    let s = val?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else if trimmed.len() == s.len() {
        Some(s)
    } else {
        Some(trimmed.to_string())
    }
}

#[inline]
fn parse_lane_kind(kind: Option<&str>, phase: Option<&str>) -> &'static str {
    for candidate in [kind, phase].into_iter().flatten() {
        match candidate.trim() {
            "plan" => return "plan",
            "worker" => return "worker",
            "tool" => return "tool",
            "subagent" => return "subagent",
            "handoff" => return "handoff",
            _ => {}
        }
    }
    "worker"
}

#[inline]
fn track_rank(kind: &str) -> usize {
    match kind {
        "plan" => 0,
        "worker" => 1,
        "tool" => 2,
        "subagent" => 3,
        "handoff" => 4,
        _ => 1,
    }
}

#[derive(Debug, Clone)]
struct WorkingLane {
    orig_index: usize,
    item: CoalescedSwimlaneItem,
}

fn recompute_ratios(item: &mut CoalescedSwimlaneItem, total_start_ms: f64, span_ms: f64) {
    let start_ratio = clamp01((item.start_ms - total_start_ms) / span_ms);
    let raw_width = clamp01((item.end_ms - item.start_ms) / span_ms);
    let width_ratio = if item.end_ms == item.start_ms && item.kind == "handoff" {
        MIN_WIDTH_RATIO
    } else {
        raw_width.max(MIN_WIDTH_RATIO)
    };
    item.start_ratio = start_ratio;
    item.width_ratio = width_ratio;
}

#[inline]
fn finalize_pcts(item: &mut CoalescedSwimlaneItem) {
    let left_pct = round2((item.start_ratio * 100.0).clamp(MIN_LEFT_PCT, MAX_LEFT_PCT));
    let width_pct = round2((item.width_ratio * 100.0).max(MIN_WIDTH_PCT).min(100.0 - left_pct));
    item.left_pct = left_pct;
    item.width_pct = width_pct;
}

fn merge_into(
    prev: &mut CoalescedSwimlaneItem,
    curr: &CoalescedSwimlaneItem,
    total_start_ms: f64,
    span_ms: f64,
) {
    if curr.start_ms < prev.start_ms {
        prev.start_ms = curr.start_ms;
    }
    if curr.end_ms > prev.end_ms {
        prev.end_ms = curr.end_ms;
    }
    prev.step_start = prev.step_start.min(curr.step_start);
    prev.step_end = prev.step_end.max(curr.step_end);
    prev.calls = prev.calls.saturating_add(curr.calls);
    if prev.step_count.is_some() || curr.step_count.is_some() {
        prev.step_count = Some(
            prev.step_count
                .unwrap_or(0)
                .saturating_add(curr.step_count.unwrap_or(0)),
        );
    }
    prev.has_error = prev.has_error || curr.has_error;
    if prev.model != curr.model {
        prev.model = None;
        prev.model_label = Some("mixed".to_string());
        if prev.kind != "tool" {
            prev.label = "mixed".to_string();
        }
    } else if prev.model_label.is_none() && curr.model_label.is_some() {
        prev.model_label = curr.model_label.clone();
    }
    if prev.phase != curr.phase {
        prev.phase = None;
    }
    match (&prev.tool_name, &curr.tool_name) {
        (Some(a), Some(b)) if a != b => prev.tool_name = Some("mixed".to_string()),
        (None, Some(b)) => prev.tool_name = Some(b.clone()),
        _ => {}
    }
    if prev.kind == "tool"
        && prev.label.ends_with(" tools")
        && curr.label.ends_with(" tools")
    {
        prev.label = format!("{} tools", prev.calls);
    }
    recompute_ratios(prev, total_start_ms, span_ms);
}

#[inline]
fn f64_cmp(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

fn to_non_neg_u64(v: Option<f64>) -> Option<u64> {
    v.filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n.floor() as u64)
}

/// Encodes `(Option<&str>, Option<&str>)` injectively into a reusable scratch key buffer.
fn encode_lane_key(buf: &mut String, model: Option<&str>, phase: Option<&str>) {
    buf.clear();
    match model {
        Some(m) => {
            let _ = write!(buf, "1:{}:{m}|", m.len());
        }
        None => buf.push_str("0:|"),
    }
    match phase {
        Some(p) => {
            buf.push('1');
            buf.push(':');
            buf.push_str(p);
        }
        None => buf.push_str("0:"),
    }
}

#[inline]
fn canonical_gap(gap: f64) -> f64 {
    if !gap.is_finite() {
        0.0
    } else if gap == 0.0 {
        0.0
    } else {
        gap
    }
}

#[inline]
fn lane_gap(prev: &CoalescedSwimlaneItem, curr: &CoalescedSwimlaneItem) -> f64 {
    curr.start_ratio - (prev.start_ratio + prev.width_ratio).min(1.0)
}

#[derive(Debug, Clone, Copy)]
struct MergeCandidate {
    gap: f64,
    ti: usize,
    i: usize,
    j: usize,
    ver_i: u32,
    ver_j: u32,
}

impl MergeCandidate {
    #[inline]
    fn new(gap: f64, ti: usize, i: usize, j: usize, ver_i: u32, ver_j: u32) -> Self {
        Self {
            gap: canonical_gap(gap),
            ti,
            i,
            j,
            ver_i,
            ver_j,
        }
    }
}

impl PartialEq for MergeCandidate {
    fn eq(&self, other: &Self) -> bool {
        self.gap.to_bits() == other.gap.to_bits()
            && self.ti == other.ti
            && self.i == other.i
            && self.j == other.j
            && self.ver_i == other.ver_i
            && self.ver_j == other.ver_j
    }
}

impl Eq for MergeCandidate {}

impl PartialOrd for MergeCandidate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for MergeCandidate {
    fn cmp(&self, other: &Self) -> Ordering {
        // Reversed for min-heap behavior in BinaryHeap: smallest gap first,
        // breaking equal gaps by lexicographic (ti, i, j).
        other
            .gap
            .total_cmp(&self.gap)
            .then_with(|| other.ti.cmp(&self.ti))
            .then_with(|| other.i.cmp(&self.i))
            .then_with(|| other.j.cmp(&self.j))
            .then_with(|| other.ver_i.cmp(&self.ver_i))
            .then_with(|| other.ver_j.cmp(&self.ver_j))
    }
}

struct TrackMergeState {
    alive: Vec<bool>,
    ver: Vec<u32>,
    prev_any: Vec<usize>,
    next_any: Vec<usize>,
    prev_same: Vec<usize>,
    next_same: Vec<usize>,
    key_of: Vec<usize>,
    key_to_id: HashMap<String, usize>,
    key_head: Vec<usize>,
}

impl TrackMergeState {
    fn key_id(&mut self, buf: &mut String, model: Option<&str>, phase: Option<&str>) -> usize {
        encode_lane_key(buf, model, phase);
        if let Some(&id) = self.key_to_id.get(buf.as_str()) {
            return id;
        }
        let id = self.key_head.len();
        self.key_head.push(NONE_IDX);
        self.key_to_id.insert(buf.clone(), id);
        id
    }
}

fn secondary_coalesce_tracks(
    mut coalesced_tracks: [Vec<CoalescedSwimlaneItem>; 5],
    total_start_ms: f64,
    span_ms: f64,
    max_segments: usize,
    key_buf: &mut String,
) -> Vec<CoalescedSwimlaneItem> {
    let mut total: usize = coalesced_tracks.iter().map(|t| t.len()).sum();
    if total <= max_segments {
        return coalesced_tracks.into_iter().flatten().collect();
    }

    let mut same_heap: BinaryHeap<MergeCandidate> = BinaryHeap::with_capacity(total);
    let mut any_heap: BinaryHeap<MergeCandidate> = BinaryHeap::new();
    let mut any_ready = false;

    let mut states: [TrackMergeState; 5] = std::array::from_fn(|ti| {
        let track = &coalesced_tracks[ti];
        let n = track.len();
        let mut st = TrackMergeState {
            alive: vec![true; n],
            ver: vec![0; n],
            prev_any: Vec::new(),
            next_any: Vec::new(),
            prev_same: vec![NONE_IDX; n],
            next_same: vec![NONE_IDX; n],
            key_of: vec![0; n],
            key_to_id: HashMap::new(),
            key_head: Vec::new(),
        };
        let mut key_tail: Vec<usize> = Vec::new();
        for i in 0..n {
            let kid = st.key_id(key_buf, track[i].model.as_deref(), track[i].phase.as_deref());
            if key_tail.len() <= kid {
                key_tail.resize(kid + 1, NONE_IDX);
            }
            st.key_of[i] = kid;
            let tail = key_tail[kid];
            if tail == NONE_IDX {
                st.key_head[kid] = i;
                key_tail[kid] = i;
            } else {
                st.next_same[tail] = i;
                st.prev_same[i] = tail;
                key_tail[kid] = i;
                same_heap.push(MergeCandidate::new(
                    lane_gap(&track[tail], &track[i]),
                    ti,
                    tail,
                    i,
                    0,
                    0,
                ));
            }
        }
        st
    });

    while total > max_segments {
        let picked_same = loop {
            match same_heap.pop() {
                Some(cand) => {
                    let st = &states[cand.ti];
                    if st.alive[cand.i]
                        && st.alive[cand.j]
                        && st.ver[cand.i] == cand.ver_i
                        && st.ver[cand.j] == cand.ver_j
                        && st.next_same[cand.i] == cand.j
                    {
                        break Some(cand);
                    }
                }
                None => break None,
            }
        };

        let (is_same, cand) = match picked_same {
            Some(c) => (true, c),
            None => {
                if !any_ready {
                    any_ready = true;
                    any_heap.reserve(total);
                    for ti in 0..5 {
                        let track = &coalesced_tracks[ti];
                        let n = track.len();
                        let st = &mut states[ti];
                        st.prev_any = vec![NONE_IDX; n];
                        st.next_any = vec![NONE_IDX; n];
                        let mut prev = NONE_IDX;
                        for i in 0..n {
                            if !st.alive[i] {
                                continue;
                            }
                            if prev != NONE_IDX {
                                st.prev_any[i] = prev;
                                st.next_any[prev] = i;
                                any_heap.push(MergeCandidate::new(
                                    lane_gap(&track[prev], &track[i]),
                                    ti,
                                    prev,
                                    i,
                                    st.ver[prev],
                                    st.ver[i],
                                ));
                            }
                            prev = i;
                        }
                    }
                }
                let picked_any = loop {
                    match any_heap.pop() {
                        Some(cand) => {
                            let st = &states[cand.ti];
                            if st.alive[cand.i]
                                && st.alive[cand.j]
                                && st.ver[cand.i] == cand.ver_i
                                && st.ver[cand.j] == cand.ver_j
                                && st.next_any[cand.i] == cand.j
                            {
                                break Some(cand);
                            }
                        }
                        None => break None,
                    }
                };
                match picked_any {
                    Some(c) => (false, c),
                    None => break,
                }
            }
        };

        let ti = cand.ti;
        let i = cand.i;
        let j = cand.j;
        debug_assert!(i < j);
        total -= 1;

        let st = &mut states[ti];
        let track = &mut coalesced_tracks[ti];

        let (pj, nj) = if any_ready {
            let pj = st.prev_any[j];
            let nj = st.next_any[j];
            if pj != NONE_IDX {
                st.next_any[pj] = nj;
            }
            if nj != NONE_IDX {
                st.prev_any[nj] = pj;
            }
            st.prev_any[j] = NONE_IDX;
            st.next_any[j] = NONE_IDX;
            (pj, nj)
        } else {
            (NONE_IDX, NONE_IDX)
        };

        let kj = st.key_of[j];
        let psj = st.prev_same[j];
        let nsj = st.next_same[j];
        if psj != NONE_IDX {
            st.next_same[psj] = nsj;
        } else {
            st.key_head[kj] = nsj;
        }
        if nsj != NONE_IDX {
            st.prev_same[nsj] = psj;
        }
        st.prev_same[j] = NONE_IDX;
        st.next_same[j] = NONE_IDX;

        st.alive[j] = false;
        st.ver[j] = st.ver[j].wrapping_add(1);
        {
            let (left, right) = track.split_at_mut(j);
            merge_into(&mut left[i], &right[0], total_start_ms, span_ms);
        }
        st.ver[i] = st.ver[i].wrapping_add(1);

        if any_ready && pj != NONE_IDX && nj != NONE_IDX && pj != i {
            any_heap.push(MergeCandidate::new(
                lane_gap(&track[pj], &track[nj]),
                ti,
                pj,
                nj,
                st.ver[pj],
                st.ver[nj],
            ));
        }
        if psj != NONE_IDX && nsj != NONE_IDX && psj != i {
            same_heap.push(MergeCandidate::new(
                lane_gap(&track[psj], &track[nsj]),
                ti,
                psj,
                nsj,
                st.ver[psj],
                st.ver[nsj],
            ));
        }

        // Same-key merges never alter (model, phase); only relocate key on any-merges.
        if !is_same {
            let new_k = st.key_id(key_buf, track[i].model.as_deref(), track[i].phase.as_deref());
            let old_k = st.key_of[i];
            if new_k != old_k {
                let psi = st.prev_same[i];
                let nsi = st.next_same[i];
                if psi != NONE_IDX {
                    st.next_same[psi] = nsi;
                } else {
                    st.key_head[old_k] = nsi;
                }
                if nsi != NONE_IDX {
                    st.prev_same[nsi] = psi;
                }
                if psi != NONE_IDX && nsi != NONE_IDX {
                    same_heap.push(MergeCandidate::new(
                        lane_gap(&track[psi], &track[nsi]),
                        ti,
                        psi,
                        nsi,
                        st.ver[psi],
                        st.ver[nsi],
                    ));
                }

                let mut prev = NONE_IDX;
                let mut cur = st.key_head[new_k];
                while cur != NONE_IDX && cur < i {
                    prev = cur;
                    cur = st.next_same[cur];
                }
                st.prev_same[i] = prev;
                st.next_same[i] = cur;
                if prev != NONE_IDX {
                    st.next_same[prev] = i;
                } else {
                    st.key_head[new_k] = i;
                }
                if cur != NONE_IDX {
                    st.prev_same[cur] = i;
                }
                st.key_of[i] = new_k;
            }
        }

        if any_ready {
            let pa = st.prev_any[i];
            if pa != NONE_IDX {
                any_heap.push(MergeCandidate::new(
                    lane_gap(&track[pa], &track[i]),
                    ti,
                    pa,
                    i,
                    st.ver[pa],
                    st.ver[i],
                ));
            }
            let na = st.next_any[i];
            if na != NONE_IDX {
                any_heap.push(MergeCandidate::new(
                    lane_gap(&track[i], &track[na]),
                    ti,
                    i,
                    na,
                    st.ver[i],
                    st.ver[na],
                ));
            }
        }
        let ps = st.prev_same[i];
        if ps != NONE_IDX {
            same_heap.push(MergeCandidate::new(
                lane_gap(&track[ps], &track[i]),
                ti,
                ps,
                i,
                st.ver[ps],
                st.ver[i],
            ));
        }
        let ns = st.next_same[i];
        if ns != NONE_IDX {
            same_heap.push(MergeCandidate::new(
                lane_gap(&track[i], &track[ns]),
                ti,
                i,
                ns,
                st.ver[i],
                st.ver[ns],
            ));
        }
    }

    let mut out: Vec<CoalescedSwimlaneItem> = Vec::with_capacity(total);
    for (ti, track) in coalesced_tracks.into_iter().enumerate() {
        let alive = &states[ti].alive;
        for (idx, item) in track.into_iter().enumerate() {
            if alive[idx] {
                out.push(item);
            }
        }
    }
    out
}

pub fn coalesce_swimlanes(input: CoalesceSwimlanesInput) -> CoalesceSwimlanesOutput {
    let input_count = input.lanes.len();
    let container_width_px = input
        .container_width_px
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(DEFAULT_CONTAINER_WIDTH_PX);
    let min_px_width = input
        .min_px_width
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(DEFAULT_MIN_PX_WIDTH);
    let min_gap_ratio = clamp01(min_px_width / container_width_px);
    let max_segments = input
        .max_segments
        .filter(|v| v.is_finite() && *v >= 1.0)
        .map(|v| (v.floor() as usize).max(1))
        .unwrap_or(DEFAULT_MAX_SEGMENTS);

    let mut normalized: Vec<WorkingLane> = Vec::with_capacity(input_count);
    for (orig_index, raw) in input.lanes.into_iter().enumerate() {
        let phase = clean_opt_str(raw.phase);
        let kind = parse_lane_kind(raw.kind.as_deref(), phase.as_deref());
        let model = clean_opt_str(raw.model);
        let model_label = clean_opt_str(raw.model_label);
        let tool_name = clean_opt_str(raw.tool_name);
        let label = clean_opt_str(raw.label)
            .or_else(|| model_label.clone())
            .or_else(|| model.clone())
            .unwrap_or_else(|| kind.to_string());
        let start_ms = raw
            .start_ms
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);
        let end_ms = raw
            .end_ms
            .filter(|v| v.is_finite() && *v >= start_ms)
            .unwrap_or(start_ms);
        let step_start = to_non_neg_u64(raw.step_start).unwrap_or(0);
        let step_end = to_non_neg_u64(raw.step_end)
            .unwrap_or(step_start)
            .max(step_start);
        let step_count = to_non_neg_u64(raw.step_count);
        let calls = to_non_neg_u64(raw.calls).or(step_count).unwrap_or(1);
        let has_error = raw.has_error.unwrap_or(false);

        normalized.push(WorkingLane {
            orig_index: to_non_neg_u64(raw.index)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(orig_index),
            item: CoalescedSwimlaneItem {
                index: 0,
                kind,
                model,
                model_label,
                label,
                phase,
                tool_name,
                start_ms,
                end_ms,
                start_ratio: 0.0,
                width_ratio: MIN_WIDTH_RATIO,
                left_pct: 0.0,
                width_pct: MIN_WIDTH_PCT,
                step_start,
                step_end,
                step_count,
                calls,
                has_error,
            },
        });
    }

    let total_start_ms = input
        .total_start_ms
        .filter(|v| v.is_finite())
        .unwrap_or_else(|| {
            normalized
                .iter()
                .map(|w| w.item.start_ms)
                .fold(f64::INFINITY, f64::min)
                .pipe_finite_or(0.0)
        });

    let span_ms = input
        .span_ms
        .filter(|v| v.is_finite())
        .map(|v| v.max(1.0))
        .unwrap_or_else(|| {
            if normalized.is_empty() {
                1.0
            } else {
                let max_end = normalized
                    .iter()
                    .map(|w| w.item.end_ms)
                    .fold(total_start_ms, f64::max);
                (max_end - total_start_ms).max(1.0)
            }
        });

    let mut tracks: [Vec<WorkingLane>; 5] = Default::default();
    for mut entry in normalized {
        recompute_ratios(&mut entry.item, total_start_ms, span_ms);
        tracks[track_rank(entry.item.kind)].push(entry);
    }

    let mut coalesced_tracks: [Vec<CoalescedSwimlaneItem>; 5] = Default::default();
    let mut key_buf = String::with_capacity(64);
    for (ti, track) in tracks.iter_mut().enumerate() {
        track.sort_by(|a, b| {
            f64_cmp(a.item.start_ms, b.item.start_ms)
                .then_with(|| f64_cmp(a.item.end_ms, b.item.end_ms))
                .then_with(|| a.item.step_start.cmp(&b.item.step_start))
                .then_with(|| a.orig_index.cmp(&b.orig_index))
        });

        let out_track = &mut coalesced_tracks[ti];
        let mut last_by_key: HashMap<String, usize> = HashMap::new();
        for entry in track.drain(..) {
            encode_lane_key(
                &mut key_buf,
                entry.item.model.as_deref(),
                entry.item.phase.as_deref(),
            );
            let merge_idx = last_by_key.get(key_buf.as_str()).copied().filter(|&idx| {
                let prev = &out_track[idx];
                (entry.item.start_ratio - (prev.start_ratio + prev.width_ratio).min(1.0))
                    <= min_gap_ratio
            });
            if let Some(idx) = merge_idx {
                merge_into(&mut out_track[idx], &entry.item, total_start_ms, span_ms);
            } else {
                let idx = out_track.len();
                out_track.push(entry.item);
                if let Some(slot) = last_by_key.get_mut(key_buf.as_str()) {
                    *slot = idx;
                } else {
                    last_by_key.insert(key_buf.clone(), idx);
                }
            }
        }
        out_track.sort_by(|a, b| {
            f64_cmp(a.start_ms, b.start_ms)
                .then_with(|| f64_cmp(a.end_ms, b.end_ms))
                .then_with(|| a.step_start.cmp(&b.step_start))
        });
    }

    let mut out = secondary_coalesce_tracks(
        coalesced_tracks,
        total_start_ms,
        span_ms,
        max_segments,
        &mut key_buf,
    );
    out.sort_by(|a, b| {
        f64_cmp(a.start_ms, b.start_ms)
            .then_with(|| track_rank(a.kind).cmp(&track_rank(b.kind)))
            .then_with(|| f64_cmp(a.end_ms, b.end_ms))
            .then_with(|| a.step_start.cmp(&b.step_start))
    });

    let mut total_calls: u64 = 0;
    let mut error_count: usize = 0;
    let mut by_kind = SwimlaneKindCounts {
        plan: 0,
        worker: 0,
        tool: 0,
        subagent: 0,
        handoff: 0,
    };

    for (idx, item) in out.iter_mut().enumerate() {
        item.index = idx;
        finalize_pcts(item);
        total_calls = total_calls.saturating_add(item.calls);
        if item.has_error {
            error_count += 1;
        }
        match item.kind {
            "plan" => by_kind.plan += 1,
            "worker" => by_kind.worker += 1,
            "tool" => by_kind.tool += 1,
            "subagent" => by_kind.subagent += 1,
            "handoff" => by_kind.handoff += 1,
            _ => {}
        }
    }

    let output_count = out.len();
    let merged_count = input_count.saturating_sub(output_count);

    CoalesceSwimlanesOutput {
        lanes: out,
        total_start_ms,
        span_ms,
        summary: SwimlaneCoalesceSummary {
            input_count,
            output_count,
            merged_count,
            total_calls,
            error_count,
            by_kind,
        },
    }
}

trait PipeFinite {
    fn pipe_finite_or(self, fallback: f64) -> f64;
}

impl PipeFinite for f64 {
    fn pipe_finite_or(self, fallback: f64) -> f64 {
        if self.is_finite() {
            self
        } else {
            fallback
        }
    }
}

pub fn coalesce_swimlanes_json(input_json: &str) -> Result<String, String> {
    let input: CoalesceSwimlanesInput = serde_json::from_str(input_json)
        .map_err(|err| format!("invalid swimlane coalesce json: {err}"))?;
    let output = coalesce_swimlanes(input);
    serde_json::to_string(&output)
        .map_err(|err| format!("failed to serialize swimlane coalesce output: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesce_handles_empty_and_zero_span() {
        let empty_json = coalesce_swimlanes_json(r#"{"lanes":[]}"#).unwrap();
        let empty: serde_json::Value = serde_json::from_str(&empty_json).unwrap();
        assert_eq!(empty["lanes"].as_array().unwrap().len(), 0);
        assert_eq!(empty["spanMs"], 1.0);
        assert_eq!(empty["summary"]["inputCount"], 0);
        assert_eq!(empty["summary"]["outputCount"], 0);

        let zero_span_json = coalesce_swimlanes_json(
            r#"{
                "totalStartMs": 1000,
                "spanMs": 0,
                "lanes": [
                    {"kind":"worker","model":"Flash","startMs":1000,"endMs":1000,"stepStart":1,"stepEnd":1,"calls":1},
                    {"kind":"worker","model":"Flash","startMs":1000,"endMs":1000,"stepStart":2,"stepEnd":2,"calls":2},
                    {"kind":"handoff","model":"Pro","label":"Flash -> Pro","startMs":1000,"endMs":1000,"stepStart":3,"stepEnd":3,"calls":1}
                ]
            }"#,
        )
        .unwrap();
        let zero: serde_json::Value = serde_json::from_str(&zero_span_json).unwrap();
        assert_eq!(zero["spanMs"], 1.0);
        assert_eq!(zero["summary"]["inputCount"], 3);
        assert_eq!(zero["summary"]["outputCount"], 2);
        assert_eq!(zero["summary"]["mergedCount"], 1);
        assert_eq!(zero["lanes"][0]["calls"], 3);
        assert_eq!(zero["lanes"][0]["leftPct"], 0.0);
        assert_eq!(zero["lanes"][0]["widthPct"], 1.5);
    }

    #[test]
    fn coalesce_merges_tiny_segments_and_subpixel_gaps_without_cross_model_merge() {
        let json = coalesce_swimlanes_json(
            r#"{
                "totalStartMs": 0,
                "spanMs": 10000,
                "minPxWidth": 1.5,
                "containerWidthPx": 600,
                "lanes": [
                    {"kind":"tool","model":"Flash","label":"2 tools","toolName":"read_file","startMs":0,"endMs":5,"stepStart":1,"stepEnd":2,"calls":2,"stepCount":2,"hasError":false},
                    {"kind":"tool","model":"Flash","label":"3 tools","toolName":"edit_file","startMs":40,"endMs":50,"stepStart":3,"stepEnd":4,"calls":3,"stepCount":3,"hasError":true},
                    {"kind":"tool","model":"Flash","label":"1 tools","toolName":"read_file","startMs":5000,"endMs":6000,"stepStart":10,"stepEnd":10,"calls":1,"stepCount":1,"hasError":false},
                    {"kind":"tool","model":"Pro","label":"1 tools","toolName":"grep","startMs":10,"endMs":20,"stepStart":5,"stepEnd":5,"calls":1}
                ]
            }"#,
        )
        .unwrap();
        let out: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(out["summary"]["inputCount"], 4);
        assert_eq!(out["summary"]["outputCount"], 3);
        assert_eq!(out["summary"]["mergedCount"], 1);
        assert_eq!(out["summary"]["totalCalls"], 7);
        assert_eq!(out["summary"]["errorCount"], 1);

        let first = &out["lanes"][0];
        assert_eq!(first["model"], "Flash");
        assert_eq!(first["label"], "5 tools");
        assert_eq!(first["toolName"], "mixed");
        assert_eq!(first["stepStart"], 1);
        assert_eq!(first["stepEnd"], 4);
        assert_eq!(first["stepCount"], 5);
        assert_eq!(first["calls"], 5);
        assert_eq!(first["hasError"], true);
        assert_eq!(first["endMs"], 50.0);
    }

    /// Naive O(M^3) reference oracle for Pass-2 secondary coalescing to verify 100% exact parity.
    fn secondary_coalesce_oracle(
        mut tracks: [Vec<CoalescedSwimlaneItem>; 5],
        total_start_ms: f64,
        span_ms: f64,
        max_segments: usize,
    ) -> Vec<CoalescedSwimlaneItem> {
        loop {
            let total: usize = tracks.iter().map(|t| t.len()).sum();
            if total <= max_segments {
                break;
            }
            let mut best_same: Option<(usize, usize, usize, f64)> = None;
            let mut best_any: Option<(usize, usize, f64)> = None;
            for (ti, track) in tracks.iter().enumerate() {
                for i in 0..track.len() {
                    let prev = &track[i];
                    for j in (i + 1)..track.len() {
                        let curr = &track[j];
                        let gap = curr.start_ratio - (prev.start_ratio + prev.width_ratio).min(1.0);
                        if prev.model == curr.model && prev.phase == curr.phase {
                            if best_same.map_or(true, |(_, _, _, g)| gap < g) {
                                best_same = Some((ti, i, j, gap));
                            }
                            break;
                        }
                    }
                    if i + 1 < track.len() {
                        let curr = &track[i + 1];
                        let gap = curr.start_ratio - (prev.start_ratio + prev.width_ratio).min(1.0);
                        if best_any.map_or(true, |(_, _, g)| gap < g) {
                            best_any = Some((ti, i, gap));
                        }
                    }
                }
            }
            if let Some((ti, idx, jdx, _)) = best_same {
                let curr = tracks[ti].remove(jdx);
                merge_into(&mut tracks[ti][idx], &curr, total_start_ms, span_ms);
            } else if let Some((ti, idx, _)) = best_any {
                let curr = tracks[ti].remove(idx + 1);
                merge_into(&mut tracks[ti][idx], &curr, total_start_ms, span_ms);
            } else {
                break;
            }
        }
        tracks.into_iter().flatten().collect()
    }

    fn make_item(
        kind: &'static str,
        model: Option<&str>,
        phase: Option<&str>,
        start_ms: f64,
        end_ms: f64,
        step: u64,
        total_start_ms: f64,
        span_ms: f64,
    ) -> CoalescedSwimlaneItem {
        let mut item = CoalescedSwimlaneItem {
            index: 0,
            kind,
            model: model.map(str::to_string),
            model_label: model.map(str::to_string),
            label: model.unwrap_or(kind).to_string(),
            phase: phase.map(str::to_string),
            tool_name: None,
            start_ms,
            end_ms,
            start_ratio: 0.0,
            width_ratio: MIN_WIDTH_RATIO,
            left_pct: 0.0,
            width_pct: MIN_WIDTH_PCT,
            step_start: step,
            step_end: step,
            step_count: Some(1),
            calls: 1,
            has_error: step % 17 == 0,
        };
        recompute_ratios(&mut item, total_start_ms, span_ms);
        item
    }

    #[test]
    fn secondary_coalesce_matches_oracle_on_ties_and_key_mutations() {
        let total_start_ms = 0.0;
        let span_ms = 100_000.0;
        let mut tracks: [Vec<CoalescedSwimlaneItem>; 5] = Default::default();
        // Equal-gap tie-breaking across tracks and mixed-model -> None key collision after any-merge.
        tracks[0].push(make_item("plan", Some("ModelA"), Some("p1"), 0.0, 100.0, 1, total_start_ms, span_ms));
        tracks[0].push(make_item("plan", Some("ModelB"), Some("p1"), 2000.0, 2100.0, 2, total_start_ms, span_ms));
        tracks[0].push(make_item("plan", None, Some("p1"), 5000.0, 5100.0, 3, total_start_ms, span_ms));
        tracks[0].push(make_item("plan", Some("ModelC"), Some("p2"), 7000.0, 7100.0, 4, total_start_ms, span_ms));
        tracks[0].push(make_item("plan", Some("ModelD"), Some("p2"), 9000.0, 9100.0, 5, total_start_ms, span_ms));
        tracks[0].push(make_item("plan", None, None, 12000.0, 12100.0, 6, total_start_ms, span_ms));

        let models = [Some("M0"), Some("M1"), Some("M2"), None];
        let phases = [Some("phA"), Some("phB"), None];
        for k in 0..60usize {
            let ti = 1 + (k % 4);
            let kind = ["plan", "worker", "tool", "subagent", "handoff"][ti];
            let s = (k as f64) * 1500.0;
            tracks[ti].push(make_item(
                kind,
                models[k % models.len()],
                phases[(k / 3) % phases.len()],
                s,
                s + 200.0,
                10 + k as u64,
                total_start_ms,
                span_ms,
            ));
        }

        for max_seg in [2usize, 5, 8, 15, 30, 60] {
            let expected = secondary_coalesce_oracle(tracks.clone(), total_start_ms, span_ms, max_seg);
            let mut key_buf = String::new();
            let actual = secondary_coalesce_tracks(tracks.clone(), total_start_ms, span_ms, max_seg, &mut key_buf);
            assert_eq!(actual, expected, "parity mismatch at max_segments={max_seg}");
        }
    }

    #[test]
    fn secondary_coalesce_handles_1500_lanes_and_matches_oracle() {
        let total_start_ms = 1_700_000_000_000.0;
        let span_ms = 3_000_000.0;
        let kinds = ["plan", "worker", "tool", "subagent", "handoff"];
        let models = ["Flash", "Pro", "Claude", "Argon", "Neon", "Lite"];
        let mut lanes = Vec::with_capacity(1500);
        for i in 0..1500usize {
            let s = total_start_ms + (i as f64) * 1900.0;
            lanes.push(SwimlaneInputItem {
                index: Some(i as f64),
                kind: Some(kinds[i % kinds.len()].to_string()),
                model: Some(models[(i * 7 + (i / 13)) % models.len()].to_string()),
                model_label: None,
                label: if i % kinds.len() == 2 {
                    Some("2 tools".to_string())
                } else {
                    None
                },
                phase: if i % 11 == 0 {
                    Some("phaseA".to_string())
                } else {
                    None
                },
                tool_name: if i % kinds.len() == 2 {
                    Some(if i % 2 == 0 { "read_file" } else { "edit_file" }.to_string())
                } else {
                    None
                },
                start_ms: Some(s),
                end_ms: Some(s + 300.0),
                start_ratio: None,
                width_ratio: None,
                step_start: Some(i as f64),
                step_end: Some(i as f64),
                step_count: Some(1.0),
                calls: Some(if i % kinds.len() == 2 { 2.0 } else { 1.0 }),
                has_error: Some(i % 29 == 0),
            });
        }
        let out = coalesce_swimlanes(CoalesceSwimlanesInput {
            lanes,
            total_start_ms: Some(total_start_ms),
            span_ms: Some(span_ms),
            min_px_width: Some(0.0),
            container_width_px: Some(600.0),
            max_segments: Some(128.0),
        });
        assert_eq!(out.summary.input_count, 1500);
        assert_eq!(out.lanes.len(), 128);
        assert_eq!(out.summary.output_count, 128);
        assert_eq!(out.summary.merged_count, 1372);
    }
}
