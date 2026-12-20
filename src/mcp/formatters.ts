// Formatting, date-range, and response builders for Antigrative Dashboard MCP tools.
import type {
  HostPrivacyConfig,
  HostThemeConfig,
  MetricsSnapshot,
  PreferencesSnapshot,
  ProjectUsageOverview,
  QuotaGroup,
  QuotaWindow,
  SpeedMetrics,
  UsageAccountInfo,
  UsageBucketCounts,
  UsageSummarySnapshot,
} from '../contracts/index.ts';
import { compact, countdown, count, percent, rate, resetDate } from '../shared/format.ts';
import { estimateJsonBytes } from '../telemetry/reader/size-estimate.ts';
import type { McpCallToolResult } from './protocol.ts';
import { INITIAL_PAYLOAD_MAX_BYTES } from './tool-schemas.ts';

export const SCOPE_HASH = /^[a-f0-9]{64}$/;
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function toPlainAccounts(accounts: readonly UsageAccountInfo[]): UsageAccountInfo[] {
  return accounts.map((acc) => ({
    id: acc.id,
    name: acc.name,
    email: acc.email ?? acc.name,
    ...(acc.primary !== undefined ? { primary: acc.primary } : {}),
    active: acc.active,
  }));
}

export function addBucket(target: UsageBucketCounts, add: UsageBucketCounts): void {
  target.uncached += add.uncached;
  target.cacheRead += add.cacheRead;
  target.cacheWrite += add.cacheWrite;
  target.output += add.output;
  target.total += add.total;
  target.requests += add.requests;
}

export function emptyBucket(): UsageBucketCounts {
  return { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, requests: 0 };
}

export function isoWeekStart(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export function localDateKey(nowMs: number): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(nowMs);
    let y = '';
    let m = '';
    let d = '';
    for (const part of parts) {
      if (part.type === 'year') y = part.value;
      else if (part.type === 'month') m = part.value;
      else if (part.type === 'day') d = part.value;
    }
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {}
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function resolveDateRange(
  today: string,
  period: 'today' | 'week' | 'month' | 'custom',
  weekStartFn: (date: string) => string,
  fromArg?: string,
  toArg?: string,
): { from: string; to: string } {
  if (fromArg && !ISO_DATE.test(fromArg)) throw new Error(`Invalid 'from' date (expected YYYY-MM-DD): ${fromArg}`);
  if (toArg && !ISO_DATE.test(toArg)) throw new Error(`Invalid 'to' date (expected YYYY-MM-DD): ${toArg}`);
  let from = fromArg || today;
  let to = toArg || today;
  if (!fromArg) {
    if (period === 'today') from = today;
    else if (period === 'week') from = weekStartFn(today);
    else if (period === 'month') from = `${today.slice(0, 7)}-01`;
  }
  if (from > to) throw new Error(`Invalid date range: 'from' (${from}) is after 'to' (${to})`);
  return { from, to };
}

export function formatOpenDashboardResult(
  initial: {
    usage: UsageSummarySnapshot | null;
    preferences: PreferencesSnapshot;
    theme: HostThemeConfig;
    privacy?: HostPrivacyConfig;
  },
  knownBytes?: number,
): McpCallToolResult {
  const u = initial.usage;
  const summaryText = u
    ? `Token Usage Dashboard ready (scope: ${u.viewScope}, total: ${compact(u.totalTokens)} tokens across ${count(u.requests)} requests; today: ${compact(u.todayTokens)}, week: ${compact(u.weekTokens)}, month: ${compact(u.monthTokens)}).`
    : 'Token Usage Dashboard ready (no recorded usage yet).';
  const initialBytes =
    typeof knownBytes === 'number' && Number.isFinite(knownBytes) && knownBytes >= 0
      ? knownBytes
      : estimateJsonBytes(initial);
  if (initialBytes > INITIAL_PAYLOAD_MAX_BYTES) {
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: { ok: true, deferred: true },
    };
  }
  return {
    content: [{ type: 'text', text: summaryText }],
    structuredContent: { ok: true, initial, deferred: false },
  };
}

export function formatProjectStatsResult(
  overview: ProjectUsageOverview,
  periodRaw: 'today' | 'week' | 'month' | 'custom',
  from: string,
  to: string,
  scope: string,
): McpCallToolResult {
  const totals = emptyBucket();
  for (const p of overview.projects) addBucket(totals, p);
  const breakdown = overview.projects.map((p) => ({
    key: p.projectKey,
    label: p.name,
    kind: p.kind,
    conversationCount: p.conversationCount,
    uncached: p.uncached,
    cacheRead: p.cacheRead,
    cacheWrite: p.cacheWrite,
    output: p.output,
    total: p.total,
    requests: p.requests,
    share: totals.total > 0 ? p.total / totals.total : 0,
  }));
  const lines = [
    `## Token Usage by Project (${from} .. ${to})`,
    `- **Scope**: \`${scope}\` · **Total**: ${compact(totals.total)} (${count(totals.total)}) · **Requests**: ${count(totals.requests)}`,
  ];
  if (breakdown.length > 0) {
    lines.push('', '| Project | Kind | Sessions | Total | Share | Requests |', '| :--- | :--- | ---: | ---: | ---: | ---: |');
    for (const r of breakdown.slice(0, 20)) {
      lines.push(`| ${r.label} | ${r.kind} | ${r.conversationCount} | ${compact(r.total)} | ${percent(r.share)} | ${count(r.requests)} |`);
    }
  } else {
    lines.push('', '_No usage recorded in this range._');
  }
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: {
      ok: true,
      period: periodRaw,
      from,
      to,
      dimension: 'project',
      scope,
      totals,
      breakdown,
      updatedAt: overview.updatedAt,
    },
  };
}

export function formatSummaryStatsResult(
  summary: UsageSummarySnapshot | null,
  periodRaw: 'today' | 'week' | 'month' | 'custom',
  from: string,
  to: string,
  dimRaw: 'model' | 'user',
  scope: string,
  nowMs: number,
): McpCallToolResult {
  const totals = emptyBucket();
  const map = new Map<string, UsageBucketCounts & { label: string }>();
  for (const day of summary?.days || []) {
    if (day.date < from || day.date > to) continue;
    const sourceBuckets = dimRaw === 'model' ? day.models : day.users;
    for (const [key, bucket] of Object.entries(sourceBuckets || {})) {
      addBucket(totals, bucket);
      let acc = map.get(key);
      if (!acc) {
        const label =
          dimRaw === 'user'
            ? summary?.userMeta?.[key]?.email ||
              summary?.userMeta?.[key]?.name ||
              ('name' in bucket ? String(bucket.name) : key)
            : key;
        acc = { ...emptyBucket(), label };
        map.set(key, acc);
      }
      addBucket(acc, bucket);
    }
  }
  const breakdown = [...map.entries()]
    .map(([key, b]) => ({
      key,
      label: b.label,
      uncached: b.uncached,
      cacheRead: b.cacheRead,
      cacheWrite: b.cacheWrite,
      output: b.output,
      total: b.total,
      requests: b.requests,
      share: totals.total > 0 ? b.total / totals.total : 0,
    }))
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
  const inputTotal = totals.uncached + totals.cacheRead + totals.cacheWrite;
  const cacheHitRate = inputTotal > 0 ? totals.cacheRead / inputTotal : null;
  const heading = dimRaw === 'model' ? 'Model' : 'User';
  const lines = [
    `## Token Usage by ${heading} (${from} .. ${to})`,
    `- **Scope**: \`${scope}\` · **Total**: ${compact(totals.total)} (${count(totals.total)}) · **Requests**: ${count(totals.requests)} · **Cache Hit**: ${percent(cacheHitRate)}`,
  ];
  if (breakdown.length > 0) {
    lines.push('', `| ${heading} | Total | Uncached | Cache Read | Output | Requests | Share |`, '| :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const r of breakdown.slice(0, 20)) {
      lines.push(`| ${r.label} | ${compact(r.total)} | ${compact(r.uncached)} | ${compact(r.cacheRead)} | ${compact(r.output)} | ${count(r.requests)} | ${percent(r.share)} |`);
    }
  } else {
    lines.push('', '_No usage recorded in this range._');
  }
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: {
      ok: true,
      period: periodRaw,
      from,
      to,
      dimension: dimRaw,
      scope,
      totals: { ...totals, cacheHitRate },
      breakdown,
      summaryTotals: summary
        ? {
            todayTokens: summary.todayTokens,
            weekTokens: summary.weekTokens,
            monthTokens: summary.monthTokens,
            totalTokens: summary.totalTokens,
            requests: summary.requests,
          }
        : null,
      updatedAt: summary?.updatedAt || new Date(nowMs).toISOString(),
    },
  };
}

function formatQuotaWindow(win: QuotaWindow | undefined, nowMs: number): string {
  if (!win) return '—';
  if (!win.available) return win.reason || 'Unavailable';
  const rem = percent(win.remaining);
  const reset = win.resetAt ? `${countdown(win.resetAt, nowMs, true, 'en')} (${resetDate(win.resetAt, 'en')})` : '—';
  return `${rem} · reset ${reset}`;
}

function formatQuotaMarkdown(
  connection: string,
  source: string | null,
  error: string | null,
  groups: readonly QuotaGroup[],
  speed: SpeedMetrics | null,
  nowMs: number,
): string {
  const lines: string[] = [
    `## Quota & Active Session`,
    `- **Connection**: \`${connection}\`${source ? ` (${source})` : ''}`,
  ];
  if (error) lines.push(`- **Notice**: ${error}`);
  if (groups.length > 0) {
    lines.push('', '| Model Group | 5h Quota | Weekly Quota |', '| :--- | :--- | :--- |');
    for (const g of groups) {
      lines.push(`| ${g.name} | ${formatQuotaWindow(g.windows['5h'], nowMs)} | ${formatQuotaWindow(g.windows.weekly, nowMs)} |`);
    }
  } else {
    lines.push('- **Quotas**: No live quota groups available.');
  }
  if (speed) {
    const model = speed.activeModel || speed.model || speed.planModel || '—';
    const ctx = speed.context
      ? `${compact(speed.context.usedTokens)}${speed.context.maxTokens ? ` / ${compact(speed.context.maxTokens)} (${percent(speed.context.usedFraction)})` : ''}`
      : '—';
    lines.push(
      '',
      '### Active Session',
      `- **Conversation**: \`${speed.conversationId || '—'}\` (${speed.status || 'unknown'})`,
      `- **Model**: ${model}`,
      `- **Throughput**: avg ${rate(speed.tps)} tok/s · latest ${rate(speed.latestTps)} tok/s`,
      `- **Tokens**: total ${compact(speed.tokens?.totalTokens)} · cache hit ${percent(speed.cache?.hitRate)}`,
      `- **Context**: ${ctx}`,
    );
  }
  return lines.join('\n');
}

export function formatQuotaSessionResult(snap: MetricsSnapshot, nowMs: number): McpCallToolResult {
  const markdown = formatQuotaMarkdown(
    snap.connection,
    snap.source ?? null,
    snap.error ?? null,
    snap.groups,
    snap.speed,
    nowMs,
  );
  return {
    content: [{ type: 'text', text: markdown }],
    structuredContent: {
      connection: snap.connection,
      source: snap.source ?? null,
      error: snap.error ?? null,
      sessionError: snap.sessionError ?? null,
      quotaUpdatedAt: snap.quotaUpdatedAt ?? null,
      serverTime: snap.serverTime,
      groups: snap.groups,
      speed: snap.speed,
    },
  };
}

export function okAction(summary: string, data: unknown): McpCallToolResult {
  return {
    content: [{ type: 'text', text: summary }],
    structuredContent: { ok: true, data },
  };
}

export function errAction(error: unknown): McpCallToolResult {
  const msg = errorMessage(error) || 'Action failed';
  return {
    isError: true,
    content: [{ type: 'text', text: msg }],
    structuredContent: { ok: false, error: msg },
  };
}
