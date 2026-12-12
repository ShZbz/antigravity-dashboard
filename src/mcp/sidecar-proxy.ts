// Loopback HTTP IPC client allowing pulse-mcp to proxy requests to the same-instance Pulse sidecar.
import { request as httpRequest } from 'node:http';
import type {
  AddAccountRequest,
  AddAccountResponse,
  HostThemeConfig,
  ManualUsageRecord,
  MetricsSnapshot,
  PreferencesSnapshot,
  PreferencesUpdateInput,
  ProjectConversationDetail,
  ProjectUsageOverview,
  ReassignConversationRequest,
  ReassignConversationResponse,
  RecordingAccountState,
  SetRecordingAccountRequest,
  SwitchAccountRequest,
  SwitchAccountResponse,
  UsageAccountInfo,
  UsageSummarySnapshot,
} from '../contracts/index.ts';
import type { SidecarOwnerRecord } from '../platform/sidecar-owner.ts';

export const PULSE_IPC_TOKEN_HEADER = 'x-pulse-token';
export const DEFAULT_SIDECAR_PROXY_TIMEOUT_MS = 2000;
const RECORD_CACHE_TTL_MS = 2000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

type SidecarOwnerModule = typeof import('../platform/sidecar-owner.ts');
let sidecarOwnerModPromise: Promise<SidecarOwnerModule> | null = null;

function loadSidecarOwnerModule(): Promise<SidecarOwnerModule> {
  return (sidecarOwnerModPromise ??= import('../platform/sidecar-owner.ts'));
}

function isPidAliveSafe(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null | undefined)?.code === 'EPERM';
  }
}

export interface SidecarUsageSnapshotPayload {
  usage: UsageSummarySnapshot | null;
  preferences: PreferencesSnapshot;
  theme: HostThemeConfig;
}

export interface SidecarAccountsPayload {
  active: string;
  activeAccount: string;
  accounts: UsageAccountInfo[];
}

export interface SidecarDeleteManualPayload {
  deleted: boolean;
}

export type SidecarProxyResult<T> =
  | { ok: true; data: T }
  | { ok: false; fallback: true; reason: string }
  | { ok: false; fallback: false; status: number; error: string };

export interface SidecarProxyOptions {
  getDataDir: () => Promise<string>;
  timeoutMs?: number;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
  readRecord?: (dataDir: string) => Promise<SidecarOwnerRecord | null>;
}

export interface SidecarProxyClient {
  reset(): void;
  getMetrics(input?: {
    conversationId?: string | null;
    force?: boolean;
    includeUsage?: boolean;
  }): Promise<SidecarProxyResult<MetricsSnapshot>>;
  getUsageSnapshot(input?: {
    scope?: string | null;
    force?: boolean;
  }): Promise<SidecarProxyResult<SidecarUsageSnapshotPayload>>;
  getAccounts(): Promise<SidecarProxyResult<SidecarAccountsPayload>>;
  switchAccount(input?: SwitchAccountRequest): Promise<SidecarProxyResult<SwitchAccountResponse>>;
  getRecordingAccount(): Promise<SidecarProxyResult<RecordingAccountState>>;
  setRecordingAccount(
    input?: SetRecordingAccountRequest,
  ): Promise<SidecarProxyResult<RecordingAccountState>>;
  addAccount(input?: AddAccountRequest): Promise<SidecarProxyResult<AddAccountResponse>>;
  reassignConversation(
    input: ReassignConversationRequest,
  ): Promise<SidecarProxyResult<ReassignConversationResponse>>;
  addManualUsage(input: unknown): Promise<SidecarProxyResult<ManualUsageRecord>>;
  deleteManualUsage(input: unknown): Promise<SidecarProxyResult<SidecarDeleteManualPayload>>;
  getProjectOverview(input?: {
    scope?: string | null;
    from?: string;
    to?: string;
    timeZone?: string;
  }): Promise<SidecarProxyResult<ProjectUsageOverview>>;
  getProjectDetail(input: {
    projectKey: string;
    scope?: string | null;
    from?: string;
    to?: string;
    timeZone?: string;
  }): Promise<SidecarProxyResult<ProjectConversationDetail>>;
  getPreferences(): Promise<SidecarProxyResult<PreferencesSnapshot>>;
  setPreferences(input: PreferencesUpdateInput): Promise<SidecarProxyResult<PreferencesSnapshot>>;
}

type HttpAttemptResult =
  | { kind: 'ok'; data: unknown }
  | { kind: 'unauthorized' }
  | { kind: 'retryable-connect'; reason: string }
  | { kind: 'domain-error'; status: number; error: string }
  | { kind: 'fallback'; reason: string };

function isUsableIpcRecord(
  record: SidecarOwnerRecord | null,
  isAlive: (pid: number) => boolean,
): record is SidecarOwnerRecord & { ipcPort: number } {
  return Boolean(
    record &&
      typeof record.ipcPort === 'number' &&
      Number.isSafeInteger(record.ipcPort) &&
      record.ipcPort > 0 &&
      record.ipcPort <= 65535 &&
      typeof record.token === 'string' &&
      record.token.length > 0 &&
      isAlive(record.pid),
  );
}

function extractErrorMessage(parsed: unknown, status: number): string {
  if (
    parsed &&
    typeof parsed === 'object' &&
    'error' in parsed &&
    typeof (parsed as { error?: unknown }).error === 'string' &&
    (parsed as { error: string }).error.trim()
  ) {
    return (parsed as { error: string }).error.trim();
  }
  return `Sidecar IPC error (${status})`;
}

function sendLoopbackJson(
  port: number,
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<HttpAttemptResult> {
  return new Promise<HttpAttemptResult>((resolve) => {
    let settled = false;
    const finish = (result: HttpAttemptResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const bodyBuf = method === 'POST' ? Buffer.from(JSON.stringify(body ?? {}), 'utf8') : null;
    const headers: Record<string, string> = {
      [PULSE_IPC_TOKEN_HEADER]: token,
      accept: 'application/json',
      connection: 'close',
    };
    if (bodyBuf) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(bodyBuf.length);
    }

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        agent: false,
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          totalBytes += buf.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            res.destroy();
            finish({ kind: 'fallback', reason: 'response-too-large' });
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          const text = totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8').trim() : '';
          let parsed: unknown = null;
          let jsonValid = true;
          if (text) {
            try {
              parsed = JSON.parse(text) as unknown;
            } catch {
              jsonValid = false;
            }
          }

          if (status >= 200 && status < 300) {
            if (!jsonValid) {
              finish({ kind: 'fallback', reason: 'invalid-json-response' });
              return;
            }
            finish({ kind: 'ok', data: parsed });
            return;
          }
          if (status === 401) {
            finish({ kind: 'unauthorized' });
            return;
          }
          if (status === 400 || status === 413 || status === 422) {
            finish({ kind: 'domain-error', status, error: extractErrorMessage(parsed, status) });
            return;
          }
          finish({ kind: 'fallback', reason: `http-${status}` });
        });

        res.on('error', (error: NodeJS.ErrnoException) => {
          finish({ kind: 'fallback', reason: error.code || error.message || 'response-error' });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ kind: 'fallback', reason: 'timeout' });
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();

    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') {
        finish({ kind: 'retryable-connect', reason: 'ECONNREFUSED' });
        return;
      }
      finish({ kind: 'fallback', reason: error.code || error.message || 'request-error' });
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function buildQueryPath(base: string, params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, v);
  }
  const encoded = qs.toString();
  return encoded ? `${base}?${encoded}` : base;
}

export function createSidecarProxy(options: SidecarProxyOptions): SidecarProxyClient {
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_SIDECAR_PROXY_TIMEOUT_MS);
  const nowFn = options.now ?? Date.now;
  const isAlive = options.isAlive ?? isPidAliveSafe;
  const readRecord =
    options.readRecord ??
    (async (dataDir: string): Promise<SidecarOwnerRecord | null> => {
      const { readActiveSidecarRecord } = await loadSidecarOwnerModule();
      return readActiveSidecarRecord(dataDir);
    });

  let cached: { dataDir: string; record: SidecarOwnerRecord & { ipcPort: number }; at: number } | null = null;

  const resolveEndpoint = async (
    fresh: boolean,
  ): Promise<(SidecarOwnerRecord & { ipcPort: number }) | null> => {
    const dataDir = await options.getDataDir();
    if (!dataDir) {
      cached = null;
      return null;
    }
    const now = nowFn();
    if (
      !fresh &&
      cached &&
      cached.dataDir === dataDir &&
      now - cached.at < RECORD_CACHE_TTL_MS &&
      isAlive(cached.record.pid)
    ) {
      return cached.record;
    }
    const record = await readRecord(dataDir).catch(() => null);
    if (!isUsableIpcRecord(record, isAlive)) {
      cached = null;
      return null;
    }
    cached = { dataDir, record, at: nowFn() };
    return record;
  };

  const call = async <T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<SidecarProxyResult<T>> => {
    const firstRecord = await resolveEndpoint(false);
    if (!firstRecord) {
      return { ok: false, fallback: true, reason: 'sidecar-offline' };
    }

    const first = await sendLoopbackJson(firstRecord.ipcPort, firstRecord.token, method, path, body, timeoutMs);
    if (first.kind === 'ok') return { ok: true, data: first.data as T };
    if (first.kind === 'domain-error') {
      return { ok: false, fallback: false, status: first.status, error: first.error };
    }

    if (first.kind === 'unauthorized' || first.kind === 'retryable-connect') {
      cached = null;
      const refreshed = await resolveEndpoint(true);
      if (
        !refreshed ||
        (refreshed.ipcPort === firstRecord.ipcPort && refreshed.token === firstRecord.token)
      ) {
        return {
          ok: false,
          fallback: true,
          reason: first.kind === 'unauthorized' ? 'unauthorized' : first.reason,
        };
      }
      const second = await sendLoopbackJson(refreshed.ipcPort, refreshed.token, method, path, body, timeoutMs);
      if (second.kind === 'ok') return { ok: true, data: second.data as T };
      if (second.kind === 'domain-error') {
        return { ok: false, fallback: false, status: second.status, error: second.error };
      }
      cached = null;
      return {
        ok: false,
        fallback: true,
        reason: second.kind === 'unauthorized' ? 'unauthorized' : second.reason,
      };
    }

    cached = null;
    return { ok: false, fallback: true, reason: first.reason };
  };

  return {
    reset(): void {
      cached = null;
    },
    getMetrics(input) {
      const path = buildQueryPath('/api/metrics', {
        conversationId: input?.conversationId ? input.conversationId : undefined,
        force: input?.force ? '1' : undefined,
        includeUsage: input?.includeUsage === false ? '0' : undefined,
      });
      return call<MetricsSnapshot>('GET', path);
    },
    getUsageSnapshot(input) {
      const path = buildQueryPath('/api/usage/snapshot', {
        scope: input?.scope ? input.scope : undefined,
        force: input?.force ? '1' : undefined,
      });
      return call<SidecarUsageSnapshotPayload>('GET', path);
    },
    getAccounts() {
      return call<SidecarAccountsPayload>('GET', '/api/usage/accounts');
    },
    switchAccount(input) {
      return call<SwitchAccountResponse>('POST', '/api/usage/switch-account', input ?? {});
    },
    getRecordingAccount() {
      return call<RecordingAccountState>('GET', '/api/usage/recording-account');
    },
    setRecordingAccount(input) {
      return call<RecordingAccountState>('POST', '/api/usage/recording-account', input ?? {});
    },
    addAccount(input) {
      return call<AddAccountResponse>('POST', '/api/usage/accounts/add', input ?? {});
    },
    reassignConversation(input) {
      return call<ReassignConversationResponse>('POST', '/api/usage/reassign-conversation', input);
    },
    addManualUsage(input) {
      return call<ManualUsageRecord>('POST', '/api/usage/manual/add', input ?? {});
    },
    deleteManualUsage(input) {
      return call<SidecarDeleteManualPayload>('POST', '/api/usage/manual/delete', input ?? {});
    },
    getProjectOverview(input) {
      return call<ProjectUsageOverview>('POST', '/api/usage/project-overview', input ?? {});
    },
    getProjectDetail(input) {
      return call<ProjectConversationDetail>('POST', '/api/usage/project-detail', input);
    },
    getPreferences() {
      return call<PreferencesSnapshot>('GET', '/api/preferences');
    },
    setPreferences(input) {
      return call<PreferencesSnapshot>('POST', '/api/preferences', input ?? {});
    },
  };
}
