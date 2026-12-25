import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { discoverDevToolsTargets } from '../../platform/devtools.ts';
import { releaseNativeCaches } from '../../platform/native-bridge.ts';
import type { RuntimeUi } from '../../ui/runtime-ui/index.ts';
import type { LazyVertexController } from '../lazy-vertex.ts';
import { trimProjectStatsCache, type DesktopUsage, type UsageLedger } from '../ledger/index.ts';
import { clearLocalSummariesCache } from '../reader/local-summaries.ts';
import type { MetricsStore } from '../store/index.ts';

type IdleTrimmable = {
  trimIdle?: (maxAgeMs?: number, keepIds?: ReadonlySet<string>) => number;
};

export function collectKeepIds(targetStore: MetricsStore): Set<string> {
  const keep = new Set<string>();
  const addId = (id: unknown): void => {
    if (typeof id === 'string' && id) {
      keep.add(id);
      keep.add(id.toLowerCase());
    }
  };
  addId(targetStore.lastActiveConversationId);
  for (const id of targetStore.runningSessionIds) addId(id);
  for (const [id, entry] of targetStore.sessions) {
    if (entry.pending) addId(id);
  }
  const tasks = targetStore.delegated?.tasks;
  if (tasks) {
    for (const [parentId, task] of tasks) {
      if ((keep.has(parentId) || keep.has(parentId.toLowerCase())) && task.children) {
        for (const childId of task.children) addId(childId);
      }
    }
  }
  return keep;
}

export function trimStoreIdleCaches(
  targetStore: MetricsStore | null | undefined,
  maxAgeMs = 180_000,
): void {
  if (!targetStore) return;
  const keepIds = collectKeepIds(targetStore);
  (targetStore.client?.reader as IdleTrimmable | undefined)?.trimIdle?.(maxAgeMs, keepIds);
  (targetStore.delegated as IdleTrimmable | null)?.trimIdle?.(maxAgeMs, keepIds);
  (targetStore.transcripts as IdleTrimmable | null)?.trimIdle?.(maxAgeMs, keepIds);
  (targetStore.history as IdleTrimmable | null)?.trimIdle?.(maxAgeMs);
  (targetStore.timelineStore as IdleTrimmable | null)?.trimIdle?.(maxAgeMs);
}

export function countOpenSessions(ui: RuntimeUi | null | undefined): number {
  if (!ui) return 0;
  let open = 0;
  for (const conn of ui.sessions.values()) {
    if (conn.closed !== true) open++;
  }
  return open;
}

export function createRendererProbe(params: {
  proIntegration: RuntimeUi;
  vertexController: LazyVertexController<MetricsStore, DesktopUsage, RuntimeUi>;
  profiles: readonly string[];
}): () => Promise<number> {
  const { proIntegration, vertexController, profiles } = params;
  return async (): Promise<number> => {
    const attached = countOpenSessions(proIntegration) + countOpenSessions(vertexController.getIntegration());
    if (attached > 0) return attached;
    let total = 0;
    for (const profile of profiles) {
      if (!profile || !existsSync(join(profile, 'DevToolsActivePort'))) continue;
      try {
        const { targets } = await discoverDevToolsTargets(profile, { mode: 'desktop', timeoutMs: 1000 });
        total += targets.length;
      } catch {}
    }
    return total;
  };
}

export function startHousekeepingLoop(params: {
  store: MetricsStore;
  usage: DesktopUsage;
  proLedger: UsageLedger;
  vertexController: LazyVertexController<MetricsStore, DesktopUsage, RuntimeUi>;
  intervalMs?: number;
}): { stop: () => void; runNow: () => void } {
  const { store, usage, proLedger, vertexController, intervalMs = 60_000 } = params;
  let lastNativeSoftReleaseAt = 0;

  const runNow = (): void => {
    trimStoreIdleCaches(store, 180_000);
    trimStoreIdleCaches(vertexController.getStore(), 180_000);
    const now = Date.now();
    const vUsage = vertexController.getUsage() ?? null;
    proLedger.trimCaches({ now });
    vUsage?.ledger?.trimCaches({ now });
    usage.trimIdle();
    vUsage?.trimIdle();
    const lastUsageActivity = Math.max(
      proLedger.lastUsageActivityAt || 0,
      proLedger.lastNativeReadAt || 0,
      vUsage?.ledger?.lastUsageActivityAt || 0,
      vUsage?.ledger?.lastNativeReadAt || 0,
    );
    if (
      lastUsageActivity > 0 &&
      lastUsageActivity > lastNativeSoftReleaseAt &&
      now - lastUsageActivity >= 120_000
    ) {
      lastNativeSoftReleaseAt = now;
      trimProjectStatsCache(proLedger);
      trimProjectStatsCache(vUsage?.ledger);
      clearLocalSummariesCache();
      try {
        releaseNativeCaches('soft');
      } catch {}
    }
  };

  const timer = setInterval(runNow, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    stop: () => clearInterval(timer),
    runNow,
  };
}
