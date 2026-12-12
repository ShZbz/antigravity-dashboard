/**
 * Zero-dependency SEP-1865 MCP Apps client over `window.parent.postMessage` (JSON-RPC 2.0).
 *
 * Replaces `@modelcontextprotocol/ext-apps` (and its Zod / MCP client SDK bundle weight)
 * while maintaining wire-protocol parity for `ui/initialize`, `ui/notifications/initialized`,
 * `tools/call`, inbound `ui/notifications/*`, `ping`, `ui/resource-teardown`, and host theme helpers.
 */

export const LATEST_PROTOCOL_VERSION = '2026-01-26';
export const INITIALIZE_METHOD = 'ui/initialize';
export const INITIALIZED_METHOD = 'ui/notifications/initialized';
export const TOOL_INPUT_METHOD = 'ui/notifications/tool-input';
export const TOOL_INPUT_PARTIAL_METHOD = 'ui/notifications/tool-input-partial';
export const TOOL_RESULT_METHOD = 'ui/notifications/tool-result';
export const TOOL_CANCELLED_METHOD = 'ui/notifications/tool-cancelled';
export const HOST_CONTEXT_CHANGED_METHOD = 'ui/notifications/host-context-changed';
export const SIZE_CHANGED_METHOD = 'ui/notifications/size-changed';
export const RESOURCE_TEARDOWN_METHOD = 'ui/resource-teardown';
export const REQUEST_TEARDOWN_METHOD = 'ui/notifications/request-teardown';
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export type McpUiTheme = 'light' | 'dark';
export type McpUiDisplayMode = 'inline' | 'fullscreen' | 'pip';
export type McpUiStyles = Record<string, string | undefined>;

export interface McpUiHostCss {
  fonts?: string;
}

export interface McpUiHostStyles {
  variables?: McpUiStyles;
  css?: McpUiHostCss;
}

export interface McpUiHostContext {
  theme?: McpUiTheme;
  styles?: McpUiHostStyles;
  displayMode?: McpUiDisplayMode;
  availableDisplayModes?: McpUiDisplayMode[];
  locale?: string;
  timeZone?: string;
  userAgent?: string;
  platform?: 'web' | 'desktop' | 'mobile';
  [key: string]: unknown;
}

export interface McpAppInfo {
  name: string;
  version: string;
}

export interface McpAppCapabilities {
  experimental?: Record<string, Record<string, unknown>>;
  tools?: { listChanged?: boolean };
  availableDisplayModes?: McpUiDisplayMode[];
}

export interface McpUiToolInputParams {
  arguments?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpUiToolCancelledParams {
  reason?: string;
  [key: string]: unknown;
}

export interface McpUiToolCallResult {
  content?: unknown[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpUiInitializeResult {
  protocolVersion: string;
  hostInfo?: McpAppInfo;
  hostCapabilities?: Record<string, unknown>;
  hostContext?: McpUiHostContext;
  [key: string]: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface PostMessageTarget {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface MessageEventListenerTarget {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface Sep1865Transport {
  start(): Promise<void> | void;
  send(message: JsonRpcMessage): Promise<void> | void;
  close(): Promise<void> | void;
  onmessage?: (message: JsonRpcMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
}

export interface Sep1865RequestOptions {
  timeout?: number;
  resetTimeoutOnProgress?: boolean;
}

export interface Sep1865AppOptions {
  autoResize?: boolean;
  timeout?: number;
}

export class Sep1865RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = 'Sep1865RpcError';
    this.code = code;
    this.data = data;
  }
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  timeoutMs: number;
  resetTimeoutOnProgress: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
  return Boolean(value && typeof value === 'object' && (value as { jsonrpc?: unknown }).jsonrpc === '2.0');
}

export class PostMessageTransport implements Sep1865Transport {
  private readonly _eventTarget: PostMessageTarget;
  private readonly _eventSource: unknown;
  private readonly _listenerTarget: MessageEventListenerTarget;
  private readonly _messageListener: (event: MessageEvent) => void;
  private _started = false;

  onmessage?: (message: JsonRpcMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;

  constructor(
    eventTarget?: PostMessageTarget,
    eventSource?: unknown,
    listenerTarget?: MessageEventListenerTarget,
  ) {
    this._eventTarget = eventTarget ?? window.parent;
    this._eventSource = eventSource;
    this._listenerTarget = listenerTarget ?? window;
    this._messageListener = (event: MessageEvent) => {
      if (
        this._eventSource !== undefined &&
        this._eventSource !== null &&
        event.source !== this._eventSource
      ) {
        return;
      }
      if (!isJsonRpcMessage(event.data)) return;
      this.onmessage?.(event.data);
    };
  }

  start(): void {
    if (this._started) return;
    this._started = true;
    this._listenerTarget.addEventListener('message', this._messageListener);
  }

  send(message: JsonRpcMessage): void {
    this._eventTarget.postMessage(message, '*');
  }

  close(): void {
    if (this._started) {
      this._started = false;
      this._listenerTarget.removeEventListener('message', this._messageListener);
    }
    this.onclose?.();
  }
}

export class App {
  private readonly _appInfo: McpAppInfo;
  private readonly _appCapabilities: McpAppCapabilities;
  private readonly _options: Sep1865AppOptions;
  private _transport: Sep1865Transport | null = null;
  private _nextId = 1;
  private _pending = new Map<number | string, PendingRequest>();
  private _initializedSent = false;
  private _hostCapabilities?: Record<string, unknown>;
  private _hostInfo?: McpAppInfo;
  private _hostContext?: McpUiHostContext;
  private _disconnectResize: (() => void) | null = null;

  ontoolinput?: (params: McpUiToolInputParams) => void;
  ontoolinputpartial?: (params: McpUiToolInputParams) => void;
  ontoolresult?: (result: McpUiToolCallResult) => void;
  ontoolcancelled?: (params: McpUiToolCancelledParams) => void;
  onhostcontextchanged?: (ctx: McpUiHostContext) => void;
  onteardown?: (params: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;

  constructor(
    appInfo: McpAppInfo,
    appCapabilities: McpAppCapabilities = {},
    options: Sep1865AppOptions = { autoResize: true },
  ) {
    this._appInfo = appInfo;
    this._appCapabilities = appCapabilities;
    this._options = options;
  }

  getHostCapabilities(): Record<string, unknown> | undefined {
    return this._hostCapabilities;
  }

  getHostVersion(): McpAppInfo | undefined {
    return this._hostInfo;
  }

  getHostContext(): McpUiHostContext | undefined {
    return this._hostContext;
  }

  async connect(transport?: Sep1865Transport, options?: Sep1865RequestOptions): Promise<void> {
    if (this._transport) {
      throw new Error('App is already connected. Call close() before connecting again.');
    }
    const activeTransport = transport ?? new PostMessageTransport(window.parent, window.parent, window);
    this._initializedSent = false;
    this._transport = activeTransport;
    activeTransport.onmessage = (msg) => {
      this._handleMessage(msg);
    };
    activeTransport.onclose = () => {
      if (this._transport === activeTransport) {
        this._transport = null;
        this._initializedSent = false;
      }
      this._rejectAllPending(new Error('SEP-1865 transport closed'));
    };

    try {
      await activeTransport.start();
      const result = await this._sendRequest<McpUiInitializeResult>(
        INITIALIZE_METHOD,
        {
          appCapabilities: this._appCapabilities,
          appInfo: this._appInfo,
          protocolVersion: LATEST_PROTOCOL_VERSION,
        },
        options,
      );
      if (!result || typeof result !== 'object') {
        throw new Error(`Server sent invalid initialize result: ${String(result)}`);
      }
      this._hostCapabilities = result.hostCapabilities;
      this._hostInfo = result.hostInfo;
      this._hostContext = result.hostContext;
      await this._sendNotification(INITIALIZED_METHOD);
      this._initializedSent = true;
      if (this._options.autoResize !== false) {
        this.setupSizeChangedNotifications();
      }
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async callServerTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: Sep1865RequestOptions,
  ): Promise<McpUiToolCallResult> {
    if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
      throw new Error('callServerTool() expects an object with a tool name');
    }
    const wireParams: Record<string, unknown> = { name: params.name };
    if (params.arguments !== undefined) {
      wireParams.arguments = params.arguments;
    }
    return await this._sendRequest<McpUiToolCallResult>('tools/call', wireParams, {
      resetTimeoutOnProgress: true,
      ...options,
    });
  }

  async sendSizeChanged(params: { width?: number; height?: number }): Promise<void> {
    await this._sendNotification(SIZE_CHANGED_METHOD, params);
  }

  setupSizeChangedNotifications(): () => void {
    this._disconnectResize?.();
    this._disconnectResize = null;
    if (
      typeof window === 'undefined' ||
      typeof document === 'undefined' ||
      typeof ResizeObserver === 'undefined' ||
      typeof requestAnimationFrame === 'undefined' ||
      !document.documentElement ||
      !document.body
    ) {
      return () => {};
    }

    let rafId: number | null = null;
    let lastWidth = 0;
    let lastHeight = 0;
    const measureAndNotify = (): void => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!this._transport || !this._initializedSent) return;
        const root = document.documentElement;
        const prevHeight = root.style.height;
        root.style.height = 'max-content';
        const height = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = prevHeight;
        const width = Math.ceil(window.innerWidth);
        if (width !== lastWidth || height !== lastHeight) {
          lastWidth = width;
          lastHeight = height;
          void this.sendSizeChanged({ width, height }).catch(() => {});
        }
      });
    };

    measureAndNotify();
    const observer = new ResizeObserver(measureAndNotify);
    observer.observe(document.documentElement);
    observer.observe(document.body);

    const disconnect = (): void => {
      observer.disconnect();
      if (rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
    this._disconnectResize = disconnect;
    return disconnect;
  }

  async close(): Promise<void> {
    this._disconnectResize?.();
    this._disconnectResize = null;
    this._initializedSent = false;
    this._rejectAllPending(new Error('SEP-1865 transport closed'));
    const transport = this._transport;
    this._transport = null;
    if (transport) {
      transport.onmessage = undefined;
      transport.onclose = undefined;
      await transport.close();
    }
  }

  private _sendNotification(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this._transport) {
      return Promise.reject(new Error('SEP-1865 transport is not connected'));
    }
    const message: JsonRpcMessage =
      params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    return Promise.resolve(this._transport.send(message));
  }

  private _sendRequest<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: Sep1865RequestOptions,
  ): Promise<T> {
    if (!this._transport) {
      return Promise.reject(new Error('SEP-1865 transport is not connected'));
    }
    const id = this._nextId++;
    const timeoutMs = options?.timeout ?? this._options.timeout ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const resetTimeoutOnProgress = Boolean(options?.resetTimeoutOnProgress);

    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null,
        timeoutMs,
        resetTimeoutOnProgress,
      };
      this._armTimeout(id, entry);
      this._pending.set(id, entry);

      const message: JsonRpcMessage =
        params !== undefined
          ? { jsonrpc: '2.0', id, method, params }
          : { jsonrpc: '2.0', id, method };

      Promise.resolve(this._transport!.send(message)).catch((err) => {
        const current = this._pending.get(id);
        if (!current) return;
        this._pending.delete(id);
        if (current.timer !== null) clearTimeout(current.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private _armTimeout(id: number | string, entry: PendingRequest): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!Number.isFinite(entry.timeoutMs) || entry.timeoutMs <= 0) return;
    entry.timer = setTimeout(() => {
      if (!this._pending.delete(id)) return;
      entry.reject(new Error(`SEP-1865 request timed out after ${entry.timeoutMs}ms (id=${String(id)})`));
    }, entry.timeoutMs);
  }

  private _rejectAllPending(error: Error): void {
    for (const entry of this._pending.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this._pending.clear();
  }

  private _handleMessage(msg: JsonRpcMessage): void {
    // 1. JSON-RPC Response (has id, no method)
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(
          new Sep1865RpcError(
            msg.error.message || 'MCP request failed',
            typeof msg.error.code === 'number' ? msg.error.code : -32603,
            msg.error.data,
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method !== 'string') return;

    // 2. Inbound JSON-RPC Request (has id and method)
    if (msg.id !== undefined && msg.id !== null) {
      void this._handleInboundRequest(msg.id, msg.method, msg.params);
      return;
    }

    // 3. Inbound JSON-RPC Notification (method without id)
    const params = asRecord(msg.params);
    switch (msg.method) {
      case 'notifications/progress': {
        const token = params.progressToken;
        if (typeof token === 'number' || typeof token === 'string') {
          const pending = this._pending.get(token);
          if (pending?.resetTimeoutOnProgress) {
            this._armTimeout(token, pending);
          }
        }
        break;
      }
      case TOOL_INPUT_METHOD:
        this.ontoolinput?.(params as McpUiToolInputParams);
        break;
      case TOOL_INPUT_PARTIAL_METHOD:
        this.ontoolinputpartial?.(params as McpUiToolInputParams);
        break;
      case TOOL_RESULT_METHOD:
        this.ontoolresult?.(params as McpUiToolCallResult);
        break;
      case TOOL_CANCELLED_METHOD:
        this.ontoolcancelled?.(params as McpUiToolCancelledParams);
        break;
      case HOST_CONTEXT_CHANGED_METHOD: {
        const next = params as McpUiHostContext;
        this._hostContext = { ...this._hostContext, ...next };
        this.onhostcontextchanged?.(next);
        break;
      }
      default:
        break;
    }
  }

  private async _handleInboundRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    try {
      let result: unknown;
      if (method === 'ping') {
        result = {};
      } else if (method === RESOURCE_TEARDOWN_METHOD) {
        result = this.onteardown ? (await this.onteardown(asRecord(params))) ?? {} : {};
      } else {
        await this._sendRaw({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
        return;
      }
      await this._sendRaw({ jsonrpc: '2.0', id, result });
    } catch (error) {
      await this._sendRaw({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async _sendRaw(message: JsonRpcMessage): Promise<void> {
    if (!this._transport) return;
    try {
      await this._transport.send(message);
    } catch {
      // Ignore send errors on closing/detached transport.
    }
  }
}

export function getDocumentTheme(doc: Document = document): McpUiTheme {
  const attr = doc.documentElement.getAttribute('data-theme');
  if (attr === 'dark' || attr === 'light') return attr;
  return doc.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

export function applyDocumentTheme(theme: McpUiTheme, doc: Document = document): void {
  const root = doc.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
}

export function applyHostStyleVariables(
  styles: McpUiStyles,
  root: HTMLElement = document.documentElement,
): void {
  for (const [key, value] of Object.entries(styles)) {
    if (value !== undefined) root.style.setProperty(key, value);
  }
}

export function applyHostFonts(fontCss: string, doc: Document = document): void {
  if (doc.getElementById('__mcp-host-fonts')) return;
  const style = doc.createElement('style');
  style.id = '__mcp-host-fonts';
  style.textContent = fontCss;
  doc.head.appendChild(style);
}
