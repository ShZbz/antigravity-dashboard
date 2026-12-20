import type { RuntimeBridgeApi } from '../../contracts/ipc.ts';
import { findReactFiber, readDesktopConversationId, walkReactFibers } from './react-fiber.ts';
import type {
  OpenSidebarPanelOptions,
  ReactFiberNode,
  SidebarOpenMethod,
} from './types.ts';

const DEFAULT_SIDECAR_ID = 'antigravity-pulse/panel';
const DEFAULT_SIDECAR_URI = 'sidecar://antigravity-pulse/panel/';
const DEFAULT_DISPLAY_NAME = 'Antigrative Dashboard';

interface SidePanelSliceLike {
  draftCascadeIds?: Record<string, string> | null;
  conversationPanes?: Record<string, unknown> | null;
  customViewPanes?: Record<string, unknown> | null;
  homePane?: unknown;
  newConversationPanes?: unknown;
}

interface ReduxStateLike {
  sidePanelV2?: SidePanelSliceLike | null;
  sidePanel?: SidePanelSliceLike | null;
}

interface ReduxStoreLike {
  dispatch(action: { type: string; payload: Record<string, unknown> }): unknown;
  getState(): ReduxStateLike | null | undefined;
}

interface SidecarViewLike {
  entrypoint?: unknown;
  path?: string;
  title?: string;
}

interface SidecarRecordLike {
  sidecarId?: string;
  baseUrl?: string;
  config?: {
    uiConfig?: {
      displayName?: string;
      views?: SidecarViewLike[];
    };
  };
}

interface SidecarsProviderLike {
  getState?: () => SidecarRecordLike[] | null | undefined;
}

interface ExtensibilityLike {
  resolveSidecarUrl(baseUrl: string, path: string): string | null | undefined;
  provider?: SidecarsProviderLike;
  hasSidecarsProvider?: (conversationId: string) => boolean;
  getSidecarsProvider?: (conversationId: string) => SidecarsProviderLike | null | undefined;
  ensureSidecarStarted?: (sidecarId: string, conversationId?: string) => unknown;
}

interface ServiceContainerLike {
  get(name: string): unknown;
}

interface RouterLike {
  state?: { location?: unknown };
  navigate(options: Record<string, unknown>): unknown;
}

interface HostBridgeWindow {
  agPulseHost?: Pick<RuntimeBridgeApi, 'openSidebar'> | null;
}

function isReduxStore(value: unknown): value is ReduxStoreLike {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ReduxStoreLike>;
  if (typeof candidate.dispatch !== 'function' || typeof candidate.getState !== 'function') {
    return false;
  }
  try {
    const state = candidate.getState();
    return Boolean(state && (state.sidePanelV2 || state.sidePanel));
  } catch {
    return false;
  }
}

function isRouter(value: unknown): value is RouterLike {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<RouterLike>;
  return typeof candidate.navigate === 'function' && Boolean(candidate.state?.location);
}

function probeReduxDependencies(startFiber: ReactFiberNode): {
  store: ReduxStoreLike | null;
  ext: ExtensibilityLike | null;
  router: RouterLike | null;
  useSidePanelV2: boolean | null;
} {
  let store: ReduxStoreLike | null = null;
  let ext: ExtensibilityLike | null = null;
  let router: RouterLike | null = null;
  let useSidePanelV2: boolean | null = null;

  walkReactFibers(startFiber, (fiber) => {
    const props = fiber.memoizedProps;
    if (!props || typeof props !== 'object') return false;
    const valueProp = props.value as Record<string, unknown> | undefined;

    if (!store) {
      for (const candidate of [props.store, valueProp?.store]) {
        if (isReduxStore(candidate)) {
          store = candidate;
          break;
        }
      }
    }

    if (valueProp && typeof valueProp.get === 'function') {
      const container = valueProp as unknown as ServiceContainerLike;
      if (!ext) {
        try {
          // Must invoke as a method on `container` so ES6 class prototype getters keep `this`.
          const svc = container.get('extensibility') as Partial<ExtensibilityLike> | null | undefined;
          if (
            svc &&
            typeof svc.resolveSidecarUrl === 'function' &&
            (svc.provider?.getState || typeof svc.getSidecarsProvider === 'function')
          ) {
            ext = svc as ExtensibilityLike;
          }
        } catch {
          // Ignore unavailable DI service lookups.
        }
      }
      if (useSidePanelV2 === null) {
        try {
          const auxPane = container.get('auxPaneComponent') as
            | { redesignEnabled?: unknown }
            | null
            | undefined;
          if (typeof auxPane?.redesignEnabled === 'boolean') {
            useSidePanelV2 = auxPane.redesignEnabled;
          }
        } catch {
          // Ignore unavailable DI service lookups.
        }
      }
    }

    if (!router) {
      for (const candidate of [props.router, valueProp?.router, valueProp]) {
        if (isRouter(candidate)) {
          router = candidate;
          break;
        }
      }
    }

    return Boolean(store && ext && router);
  });

  return { store, ext, router, useSidePanelV2 };
}

function stripConversationIdParam(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has('conversationId')) return rawUrl;
    parsed.searchParams.delete('conversationId');
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function readSidecarRecords(
  ext: ExtensibilityLike | null,
  conversationId: string | null,
): SidecarRecordLike[] {
  if (!ext) return [];
  const combined: SidecarRecordLike[] = [];
  try {
    if (
      conversationId &&
      ext.hasSidecarsProvider?.(conversationId) === true &&
      typeof ext.getSidecarsProvider === 'function'
    ) {
      const scoped = ext.getSidecarsProvider(conversationId)?.getState?.();
      if (Array.isArray(scoped)) combined.push(...scoped);
    }
  } catch {
    // Fall through to the global sidecar provider.
  }
  try {
    const records = ext.provider?.getState?.();
    if (Array.isArray(records)) combined.push(...records);
  } catch {
    // Ignore global provider failures when scoped records were already collected.
  }
  return combined;
}

function createDraftCascadeId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // Fall back to RFC4122 v4 formatting below.
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function readDraftId(slice: SidePanelSliceLike | null | undefined, draftKey: string): string | null {
  const value = slice?.draftCascadeIds?.[draftKey];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function usesDraftScopeSchema(state: ReduxStateLike | null | undefined): boolean {
  if (!state) return false;
  if (state.sidePanelV2?.draftCascadeIds || state.sidePanel?.draftCascadeIds) return true;
  const v2 = state.sidePanelV2;
  return Boolean(
    v2 &&
      typeof v2 === 'object' &&
      'conversationPanes' in v2 &&
      'customViewPanes' in v2 &&
      !('homePane' in v2) &&
      !('newConversationPanes' in v2),
  );
}

function resolvePanelScope(
  store: ReduxStoreLike,
  state: ReduxStateLike | null | undefined,
  conversationId: string | null,
  projectId: string | null,
): Record<string, unknown> {
  if (conversationId) {
    return { kind: 'cascadeId', cascadeId: conversationId };
  }
  if (usesDraftScopeSchema(state)) {
    const draftKey = projectId || '__home__';
    const existingDraftId =
      readDraftId(state?.sidePanelV2, draftKey) ?? readDraftId(state?.sidePanel, draftKey);
    const draftId = existingDraftId ?? createDraftCascadeId();
    const v2Missing = Boolean(state?.sidePanelV2 && readDraftId(state.sidePanelV2, draftKey) !== draftId);
    const legacyMissing = Boolean(
      state?.sidePanel &&
        'draftCascadeIds' in state.sidePanel &&
        readDraftId(state.sidePanel, draftKey) !== draftId,
    );
    if (!existingDraftId || v2Missing || legacyMissing) {
      store.dispatch({
        type: 'sidePanelV2/ensureDraftCascadeId',
        payload: { projectId: projectId || undefined, cascadeId: draftId },
      });
    }
    return projectId
      ? { kind: 'draft', cascadeId: draftId, projectId }
      : { kind: 'draft', cascadeId: draftId };
  }
  return projectId ? { kind: 'newConversation', projectId } : { kind: 'home' };
}

function dispatchSidecarOpen(
  store: ReduxStoreLike,
  ext: ExtensibilityLike | null,
  router: RouterLike | null,
  options: {
    sidecarId: string;
    displayName: string;
    conversationId: string | null;
    useSidePanelV2: boolean | null;
  },
): boolean {
  const { sidecarId, displayName, conversationId } = options;
  const sidecars = readSidecarRecords(ext, conversationId);
  const sidecar = sidecars.find(
    (entry) =>
      entry?.sidecarId === sidecarId ||
      entry?.sidecarId?.endsWith?.(`/${sidecarId}`) ||
      (entry?.sidecarId?.endsWith?.('/panel') &&
        entry?.config?.uiConfig?.displayName === displayName),
  );
  const views = sidecar?.config?.uiConfig?.views || [];
  const view =
    views.find(
      (item) => item?.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE' || item?.entrypoint === 1,
    ) ||
    views[0] || { path: '/', title: displayName };
  const path = view.path || '/';
  const resolvedId = sidecar?.sidecarId || sidecarId;

  if (sidecar && !sidecar.baseUrl && typeof ext?.ensureSidecarStarted === 'function') {
    try {
      Promise.resolve(ext.ensureSidecarStarted(resolvedId, conversationId ?? undefined)).catch(() => {});
    } catch {
      // Ignore lazy auto-start errors and fall through to DOM lookup if available.
    }
  }

  let url: string | null = null;
  if (sidecar?.baseUrl && ext?.resolveSidecarUrl) {
    try {
      url = ext.resolveSidecarUrl(sidecar.baseUrl, path) || null;
    } catch {
      url = null;
    }
  }
  if (!url) {
    const domSlot =
      document.querySelector(`[data-sidecar-id="${resolvedId}"][data-sidecar-url]`) ??
      (resolvedId !== sidecarId
        ? document.querySelector(`[data-sidecar-id="${sidecarId}"][data-sidecar-url]`)
        : null);
    const domUrl = domSlot?.getAttribute('data-sidecar-url');
    url = domUrl ? stripConversationIdParam(domUrl) : null;
  }

  if (!url) return false;

  const projectId = new URLSearchParams(location.search).get('project');
  const state = store.getState();
  const scope = resolvePanelScope(store, state, conversationId, projectId);
  const title = view.title || sidecar?.config?.uiConfig?.displayName || displayName;
  const content = {
    type: 'sidecarView',
    sidecarView: { sidecarId: resolvedId, path, url, title },
  };
  const tabId = `sidecar__${resolvedId}__${path}`;
  const useSidePanelV2 = options.useSidePanelV2 ?? Boolean(state?.sidePanelV2);

  // Antigravity 2.33.0 renamed the scope payload key from `treeId` to `panelScope`; send both for host compatibility.
  if (useSidePanelV2 && state?.sidePanelV2) {
    store.dispatch({
      type: 'sidePanelV2/setContent',
      payload: {
        panelScope: scope,
        treeId: scope,
        content,
        tabId,
        keepOpen: false,
        background: false,
        deferActivation: false,
      },
    });
  } else if (state?.sidePanel) {
    store.dispatch({
      type: 'sidePanel/setContent',
      payload: {
        panelScope: scope,
        treeId: scope,
        content,
        tabId,
        keepOpen: false,
        background: false,
      },
    });
  }
  if (state?.sidePanel) {
    store.dispatch({
      type: 'sidePanel/setSidePanelOpen',
      payload: { panelScope: scope, treeId: scope, isOpen: true },
    });
  }

  if (router?.navigate) {
    try {
      const opts = {
        search: (prev: Record<string, unknown> | undefined) => ({ ...(prev || {}), tab: tabId }),
        replace: true,
      };
      Promise.resolve(
        conversationId ? router.navigate(opts) : router.navigate({ to: '/', ...opts }),
      ).catch(() => {});
    } catch {
      // Router sync is best-effort after Redux sidePanel dispatch.
    }
  }
  return true;
}

function triggerSidecarProtocolLink(uri: string): SidebarOpenMethod {
  try {
    const link = document.createElement('a');
    link.href = uri;
    link.setAttribute('aria-hidden', 'true');
    link.style.display = 'none';
    const preventUnhandled = (event: Event) => {
      if (event.target === link) event.preventDefault();
    };
    window.addEventListener('click', preventUnhandled, { once: true });
    document.body.append(link);
    try {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    } finally {
      link.remove();
      setTimeout(() => window.removeEventListener('click', preventUnhandled), 0);
    }
    return 'link';
  } catch {
    return 'none';
  }
}

/**
 * Opens the plugin sidebar panel via host bridge, Redux sidePanel dispatch, or sidecar URI fallback.
 */
export function openSidebarPanel(options: OpenSidebarPanelOptions = {}): SidebarOpenMethod {
  const sidecarId = options.sidecarId ?? DEFAULT_SIDECAR_ID;
  const uri = options.uri ?? DEFAULT_SIDECAR_URI;
  const displayName = options.displayName ?? DEFAULT_DISPLAY_NAME;
  const host = options.host ?? (window as unknown as HostBridgeWindow).agPulseHost;

  if (typeof host?.openSidebar === 'function') {
    Promise.resolve(host.openSidebar({ sidecarId, uri })).catch(() => {});
    return 'bridge';
  }

  try {
    const existing = document.querySelector(
      `[data-testid="plugins-submenu-item"][data-sidecar-id="${sidecarId}"]`,
    );
    if (existing instanceof HTMLElement) {
      existing.click();
      return 'submenu';
    }

    let startFiber: ReactFiberNode | null = null;
    for (const el of [
      options.composer?.box,
      document.getElementById('root'),
      document.body?.firstElementChild,
    ]) {
      startFiber = findReactFiber(el);
      if (startFiber) break;
    }

    if (startFiber) {
      const { store, ext, router, useSidePanelV2 } = probeReduxDependencies(startFiber);
      if (store) {
        const conversationId =
          options.conversationId !== undefined
            ? options.conversationId
            : readDesktopConversationId(options.composer);
        if (
          dispatchSidecarOpen(store, ext, router, {
            sidecarId,
            displayName,
            conversationId,
            useSidePanelV2,
          })
        ) {
          return 'redux';
        }
      }
    }
  } catch {
    // Fall back to the sidecar protocol link when host Redux/Fiber internals are absent.
  }

  return triggerSidecarProtocolLink(uri);
}
