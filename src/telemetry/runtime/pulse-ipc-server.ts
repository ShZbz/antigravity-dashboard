import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  AddAccountRequest,
  DeleteManualUsageRequest,
  HostPrivacyConfig,
  HostThemeConfig,
  ManualUsageInput,
  MetricsRequestInput,
  MetricsSnapshot,
  PreferencesSnapshot,
  PreferencesUpdateInput,
  ReassignConversationRequest,
  SetRecordingAccountRequest,
  SwitchAccountRequest,
  UsageAccountInfo,
  UsageSummarySnapshot,
} from '../../contracts/index.ts';
import { formatPreferenceError } from '../../contracts/preferences.ts';
import { errorMessage, SHA256_HEX_RE } from '../../shared/runtime-utils.ts';

export const PULSE_IPC_TOKEN_HEADER = 'x-pulse-token';
const DEFAULT_MAX_BODY_BYTES = 65_536;
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;

export interface PulseIpcUsageSnapshotResponse {
  usage: UsageSummarySnapshot | null;
  preferences: PreferencesSnapshot;
  theme: HostThemeConfig;
  privacy?: HostPrivacyConfig;
}

export interface PulseIpcHostStateResponse {
  theme: HostThemeConfig;
  privacy: HostPrivacyConfig;
}

export interface PulseIpcAccountsResponse {
  active: string;
  activeAccount: string;
  accounts: UsageAccountInfo[];
}

export interface PulseIpcDeleteManualResponse {
  deleted: boolean;
}

export interface PulseIpcProjectOverviewInput {
  scope?: string | null;
  from?: string;
  to?: string;
  timeZone?: string;
}

export interface PulseIpcProjectDetailInput {
  projectKey: string;
  scope?: string | null;
  from?: string;
  to?: string;
  timeZone?: string;
}

export interface PulseIpcHandlers {
  getMetrics: (input: MetricsRequestInput & { includeUsage?: boolean }) => Promise<MetricsSnapshot>;
  getUsageSnapshot: (input: { scope: string | null; force: boolean }) => Promise<PulseIpcUsageSnapshotResponse>;
  getAccounts: () => Promise<PulseIpcAccountsResponse>;
  switchAccount: (input?: SwitchAccountRequest) => Promise<unknown>;
  getRecordingAccount: () => Promise<unknown>;
  setRecordingAccount: (input?: SetRecordingAccountRequest) => Promise<unknown>;
  addAccount: (input?: AddAccountRequest) => Promise<unknown>;
  reassignConversation: (input: ReassignConversationRequest) => Promise<unknown>;
  addManualUsage: (input?: { scope?: string; data?: ManualUsageInput } & Partial<ManualUsageInput>) => Promise<unknown>;
  deleteManualUsage: (input?: DeleteManualUsageRequest) => Promise<boolean>;
  getProjectOverview: (input?: PulseIpcProjectOverviewInput) => Promise<unknown>;
  getProjectDetail: (input: PulseIpcProjectDetailInput) => Promise<unknown>;
  getPreferences: () => Promise<PreferencesSnapshot>;
  setPreferences: (input: PreferencesUpdateInput) => Promise<unknown>;
  getHostState?: () => Promise<PulseIpcHostStateResponse>;
}

export interface PulseIpcServerOptions {
  token: string;
  startedAt?: number;
  port?: number;
  maxBodyBytes?: number;
  handlers: PulseIpcHandlers;
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function toPlainAccounts(raw: readonly UsageAccountInfo[] | null | undefined): UsageAccountInfo[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => ({
    id: item.id,
    name: item.name,
    ...(item.email !== undefined ? { email: item.email } : {}),
    ...(item.primary !== undefined ? { primary: item.primary } : {}),
    active: Boolean(item.active),
  }));
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function parseBoolParam(value: string | null): boolean {
  return value === '1' || value === 'true';
}

function parseIncludeUsageParam(value: string | null): boolean {
  return value !== '0' && value !== 'false';
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const rawLength = req.headers['content-length'];
  if (typeof rawLength === 'string') {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, 'Payload too large');
    }
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpError(413, 'Payload too large');
    }
    chunks.push(buf);
  }
  if (totalBytes === 0) return {};
  const text = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

/**
 * Loopback-only (`127.0.0.1:0`) token-authenticated HTTP IPC server exposed by a running
 * Pulse sidecar so sibling local processes (such as `pulse-mcp`) can proxy live metrics,
 * usage snapshots, and mutations without duplicating heavy sidecar state.
 */
export class PulseIpcServer {
  private readonly token: string;
  private readonly startedAt: number;
  private readonly requestedPort: number;
  private readonly maxBodyBytes: number;
  private readonly handlers: PulseIpcHandlers;
  private server: Server | null = null;
  port: number | null = null;

  constructor(options: PulseIpcServerOptions) {
    if (!options.token || typeof options.token !== 'string') {
      throw new Error('PulseIpcServer requires a non-empty auth token');
    }
    this.token = options.token;
    this.startedAt = options.startedAt ?? Date.now();
    this.requestedPort = options.port ?? 0;
    this.maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    this.handlers = options.handlers;
  }

  async start(): Promise<number> {
    if (this.server && this.port !== null) return this.port;
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.requestedPort, '127.0.0.1');
    });
    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr.port !== 'number' || addr.port <= 0) {
      await this.close();
      throw new Error('PulseIpcServer failed to bind an ephemeral loopback port');
    }
    this.port = addr.port;
    return this.port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = null;
    if (!server) return;
    const closeAll = (server as Server & { closeAllConnections?: () => void }).closeAllConnections;
    try {
      closeAll?.call(server);
    } catch {}
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawHost = req.headers.host;
    const host = Array.isArray(rawHost) ? rawHost[0] || '' : rawHost || '';
    if (host && !LOOPBACK_HOST_RE.test(host)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    const rawToken = req.headers[PULSE_IPC_TOKEN_HEADER];
    const providedToken = Array.isArray(rawToken) ? rawToken[0] || '' : rawToken || '';
    if (!tokensEqual(providedToken, this.token)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (pathname === '/api/health') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, { ok: true, pid: process.pid, startedAt: this.startedAt });
        return;
      }

      if (pathname === '/api/metrics') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        const rawCid = url.searchParams.get('conversationId');
        const conversationId = rawCid && rawCid.trim() ? rawCid.trim() : null;
        const result = await this.handlers.getMetrics({
          conversationId,
          force: parseBoolParam(url.searchParams.get('force')),
          includeUsage: parseIncludeUsageParam(url.searchParams.get('includeUsage')),
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/usage/snapshot') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        const rawScope = url.searchParams.get('scope');
        const scope = rawScope && rawScope.trim() ? rawScope.trim() : null;
        if (scope !== null && scope !== 'all' && !SHA256_HEX_RE.test(scope)) {
          throw new HttpError(400, 'Invalid account scope');
        }
        const result = await this.handlers.getUsageSnapshot({
          scope,
          force: parseBoolParam(url.searchParams.get('force')),
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/usage/accounts') {
        if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed');
        if (method === 'POST') await readJsonBody(req, this.maxBodyBytes);
        sendJson(res, 200, await this.handlers.getAccounts());
        return;
      }

      if (pathname === '/api/usage/switch-account') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readJsonBody(req, this.maxBodyBytes);
        sendJson(res, 200, await this.handlers.switchAccount(body as SwitchAccountRequest));
        return;
      }

      if (pathname === '/api/usage/recording-account') {
        if (method === 'GET') {
          sendJson(res, 200, await this.handlers.getRecordingAccount());
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, this.maxBodyBytes);
          sendJson(res, 200, await this.handlers.setRecordingAccount(body as SetRecordingAccountRequest));
          return;
        }
        throw new HttpError(405, 'Method not allowed');
      }

      if (pathname === '/api/usage/accounts/add') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readJsonBody(req, this.maxBodyBytes);
        sendJson(res, 200, await this.handlers.addAccount(body as AddAccountRequest));
        return;
      }

      if (pathname === '/api/usage/reassign-conversation') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readJsonBody(req, this.maxBodyBytes);
        sendJson(res, 200, await this.handlers.reassignConversation(body as ReassignConversationRequest));
        return;
      }

      if (pathname === '/api/usage/manual/add') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readJsonBody(req, this.maxBodyBytes);
        sendJson(
          res,
          200,
          await this.handlers.addManualUsage(body as { scope?: string; data?: ManualUsageInput } & Partial<ManualUsageInput>),
        );
        return;
      }

      if (pathname === '/api/usage/manual/delete') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readJsonBody(req, this.maxBodyBytes);
        const deleted = await this.handlers.deleteManualUsage(body as DeleteManualUsageRequest);
        sendJson(res, 200, { deleted } satisfies PulseIpcDeleteManualResponse);
        return;
      }

      if (pathname === '/api/usage/project-overview') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = (await readJsonBody(req, this.maxBodyBytes)) as PulseIpcProjectOverviewInput;
        sendJson(res, 200, await this.handlers.getProjectOverview(body));
        return;
      }

      if (pathname === '/api/usage/project-detail') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = (await readJsonBody(req, this.maxBodyBytes)) as Partial<PulseIpcProjectDetailInput> | null;
        const projectKey = typeof body?.projectKey === 'string' ? body.projectKey.trim() : '';
        if (!projectKey) throw new HttpError(400, 'projectKey is required');
        sendJson(
          res,
          200,
          await this.handlers.getProjectDetail({
            projectKey,
            scope: body?.scope ?? null,
            from: typeof body?.from === 'string' ? body.from : undefined,
            to: typeof body?.to === 'string' ? body.to : undefined,
            timeZone: typeof body?.timeZone === 'string' ? body.timeZone : undefined,
          }),
        );
        return;
      }

      if (pathname === '/api/host-state') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        if (!this.handlers.getHostState) throw new HttpError(404, 'Not found');
        sendJson(res, 200, await this.handlers.getHostState());
        return;
      }

      if (pathname === '/api/preferences') {
        if (method === 'GET') {
          sendJson(res, 200, await this.handlers.getPreferences());
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, this.maxBodyBytes);
          try {
            sendJson(res, 200, await this.handlers.setPreferences(body as PreferencesUpdateInput));
          } catch (error) {
            sendJson(res, 400, { error: formatPreferenceError(error) });
          }
          return;
        }
        throw new HttpError(405, 'Method not allowed');
      }

      throw new HttpError(404, 'Not found');
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      sendJson(res, 400, { error: errorMessage(error) || 'Request failed' });
    }
  }
}
