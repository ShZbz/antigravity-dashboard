import type { QuotaGroup } from '../../contracts/metrics.ts';
import { executeQuotaRefresh, type QuotaRefreshHost } from './session-runner.ts';

export const QUOTA_IDLE_TTL_MS = 30_000;
export const QUOTA_IDLE_FORCE_TTL_MS = 90_000;
export const QUOTA_ACTIVE_TTL_MS = 12_000;
export const QUOTA_SETTLE_COOLDOWN_MS = 5_000;
export const QUOTA_EXPIRED_RETRY_MS = 10_000;

export interface QuotaRefreshPlan {
  refresh: boolean;
  forceUpstream: boolean;
}

export interface QuotaSchedulerHost extends QuotaRefreshHost {
  quotaDirtyAt: number;
  quotaSettledAt: number;
  quotaPending: Promise<void> | null;
  quotaPendingForce: boolean;
  quotaRequestSeq: number;
  runningSessionIds: Set<string>;
}

export function hasExpiredQuotaWindow(groups: QuotaGroup[] | null, now: number): boolean {
  if (!Array.isArray(groups)) return false;
  for (const group of groups) {
    const windows = group?.windows;
    if (!windows || typeof windows !== 'object') continue;
    for (const win of Object.values(windows)) {
      if (!win || !win.available || typeof win.resetAt !== 'string') continue;
      const resetMs = Date.parse(win.resetAt);
      if (Number.isFinite(resetMs) && resetMs <= now) return true;
    }
  }
  return false;
}

export function computeQuotaRefreshPlan(
  host: Pick<
    QuotaSchedulerHost,
    'quota' | 'quotaAt' | 'quotaForceAt' | 'quotaDirtyAt' | 'quotaSettledAt' | 'runningSessionIds'
  >,
  force: boolean,
  now = Date.now(),
): QuotaRefreshPlan {
  if (force) return { refresh: true, forceUpstream: true };
  if (!host.quota) return { refresh: true, forceUpstream: true };

  const age = now - host.quotaAt;
  const forceAt = host.quotaForceAt ?? 0;
  const forceAge = now - forceAt;
  if (hasExpiredQuotaWindow(host.quota, now) && age >= QUOTA_EXPIRED_RETRY_MS) {
    return { refresh: true, forceUpstream: true };
  }
  if (host.quotaSettledAt > forceAt && forceAge >= QUOTA_SETTLE_COOLDOWN_MS) {
    return { refresh: true, forceUpstream: true };
  }
  const active = host.runningSessionIds.size > 0 || host.quotaDirtyAt > forceAt;
  if (active && forceAge >= QUOTA_ACTIVE_TTL_MS) {
    return { refresh: true, forceUpstream: true };
  }
  if (forceAge >= QUOTA_IDLE_FORCE_TTL_MS) {
    return { refresh: true, forceUpstream: true };
  }
  if (age >= QUOTA_IDLE_TTL_MS) {
    return { refresh: true, forceUpstream: false };
  }
  return { refresh: false, forceUpstream: false };
}

export async function scheduleQuotaRefresh(host: QuotaSchedulerHost, force = false): Promise<void> {
  const plan = computeQuotaRefreshPlan(host, force);
  if (!plan.refresh) return;
  if (host.quotaPending) {
    if (!plan.forceUpstream || host.quotaPendingForce) return host.quotaPending;
  }
  const seq = ++host.quotaRequestSeq;
  const pending = executeQuotaRefresh(host, {
    forceRefresh: plan.forceUpstream,
    requestSeq: seq,
  }).finally(() => {
    if (host.quotaPending === pending) {
      host.quotaPending = null;
      host.quotaPendingForce = false;
    }
  });
  host.quotaPending = pending;
  host.quotaPendingForce = plan.forceUpstream;
  return pending;
}
