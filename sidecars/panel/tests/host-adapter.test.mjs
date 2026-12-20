import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

let esbuildPromise;
async function loadEsbuild() {
  if (!esbuildPromise) {
    esbuildPromise = import('esbuild').catch(() => null);
  }
  return esbuildPromise;
}

async function loadHostAdapterModules(t) {
  const esbuild = await loadEsbuild();
  if (!esbuild) {
    t.skip('esbuild is absent in zero-dependency release environment');
    return null;
  }
  const outDir = mkdtempSync(join(tmpdir(), 'pulse-host-adapter-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  await esbuild.build({
    entryPoints: {
      'redux-sidebar': join(ROOT, 'src/ui/host-adapter/redux-sidebar.ts'),
      'react-fiber': join(ROOT, 'src/ui/host-adapter/react-fiber.ts'),
      'preact-vnode': join(ROOT, 'src/ui/host-adapter/preact-vnode.ts'),
    },
    outdir: outDir,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outExtension: { '.js': '.mjs' },
  });
  const reduxSidebar = await import(pathToFileURL(join(outDir, 'redux-sidebar.mjs')).href);
  const reactFiber = await import(pathToFileURL(join(outDir, 'react-fiber.mjs')).href);
  const preactVnode = await import(pathToFileURL(join(outDir, 'preact-vnode.mjs')).href);
  return { reduxSidebar, reactFiber, preactVnode };
}

function withDomGlobals(t, { search = '', rootFiber = null, querySelector = () => null } = {}) {
  const keys = ['window', 'document', 'location', 'HTMLElement', 'MouseEvent'];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  t.after(() => {
    for (const [k, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  class MockHTMLElement {}
  class MockMouseEvent {
    constructor(type, init) {
      this.type = type;
      this.init = init;
    }
  }

  const rootEl = { __reactFiber$test: rootFiber };
  const fakeWindow = {
    agPulseHost: null,
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeDocument = {
    querySelector,
    querySelectorAll() {
      return [];
    },
    getElementById(id) {
      return id === 'root' ? rootEl : null;
    },
    body: {
      firstElementChild: rootEl,
      append() {},
    },
    createElement() {
      return {
        href: '',
        style: {},
        setAttribute() {},
        dispatchEvent() {
          return true;
        },
        remove() {},
      };
    },
  };

  Object.defineProperties(globalThis, {
    window: { value: fakeWindow, configurable: true, writable: true },
    document: { value: fakeDocument, configurable: true, writable: true },
    location: { value: { search }, configurable: true, writable: true },
    HTMLElement: { value: MockHTMLElement, configurable: true, writable: true },
    MouseEvent: { value: MockMouseEvent, configurable: true, writable: true },
  });
}

function defaultSidecarRecord(overrides = {}) {
  return {
    sidecarId: 'antigravity-pulse/panel',
    baseUrl: 'http://127.0.0.1:4321',
    config: {
      uiConfig: {
        displayName: 'Antigrative Dashboard',
        views: [
          {
            entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
            path: '/',
            title: 'Antigrative Dashboard',
          },
        ],
      },
    },
    ...overrides,
  };
}

// Mirrors Antigravity's ES6 class FeatureManager (`qpa.prototype.get`) where detaching
// `value.get` throws TypeError because `this.getCache` is undefined in strict mode.
class MockFeatureContainer {
  constructor(serviceMap, storeObj, routerObj) {
    this.getCache = new Map(Object.entries(serviceMap));
    this.store = storeObj;
    this.router = routerObj;
  }

  get(name) {
    return this.getCache.get(name) ?? null;
  }
}

function createHostFiber({
  redesignEnabled,
  state = { sidePanelV2: {}, sidePanel: {} },
  sidecars = [defaultSidecarRecord()],
  scopedSidecars = null,
  onEnsureStarted = null,
} = {}) {
  const dispatched = [];
  const navCalls = [];
  const extensibility = {
    resolveSidecarUrl(baseUrl, path) {
      return `${baseUrl}${path}`;
    },
    provider: {
      getState() {
        return sidecars;
      },
    },
    ...(scopedSidecars
      ? {
          hasSidecarsProvider: (convId) => Object.hasOwn(scopedSidecars, convId),
          getSidecarsProvider: (convId) => ({
            getState: () => scopedSidecars[convId] ?? [],
          }),
        }
      : {}),
    ...(onEnsureStarted ? { ensureSidecarStarted: onEnsureStarted } : {}),
  };
  const services = {
    extensibility,
    ...(typeof redesignEnabled === 'boolean'
      ? { auxPaneComponent: { redesignEnabled } }
      : {}),
  };

  const storeObj = {
    getState: () => state,
    dispatch: (action) => {
      dispatched.push(action);
      return action;
    },
  };
  const routerObj = {
    state: { location: { pathname: '/' } },
    navigate(opts) {
      navCalls.push(opts);
      return Promise.resolve();
    },
  };

  const diFiber = {
    memoizedProps: {
      value: new MockFeatureContainer(services, storeObj, routerObj),
    },
    return: null,
    child: null,
    sibling: null,
  };

  return { rootFiber: diFiber, dispatched, navCalls };
}

test('openSidebarPanel dispatches 2.33.0 panelScope and legacy treeId on sidePanelV2', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reduxSidebar } = mods;
  const cascadeId = '11111111-1111-1111-1111-111111111111';
  const { rootFiber, dispatched, navCalls } = createHostFiber({ redesignEnabled: true });
  withDomGlobals(t, { search: `?cascadeId=${cascadeId}&project=ignored`, rootFiber });

  const method = reduxSidebar.openSidebarPanel();
  assert.equal(method, 'redux');
  assert.equal(dispatched.length, 2);

  const expectedScope = { kind: 'cascadeId', cascadeId };
  assert.equal(dispatched[0].type, 'sidePanelV2/setContent');
  assert.deepEqual(dispatched[0].payload.panelScope, expectedScope);
  assert.deepEqual(dispatched[0].payload.treeId, expectedScope);
  assert.equal(dispatched[0].payload.tabId, 'sidecar__antigravity-pulse/panel__/');
  assert.equal(dispatched[0].payload.content.sidecarView.url, 'http://127.0.0.1:4321/');
  assert.equal(dispatched[0].payload.deferActivation, false);

  assert.equal(dispatched[1].type, 'sidePanel/setSidePanelOpen');
  assert.deepEqual(dispatched[1].payload.panelScope, expectedScope);
  assert.deepEqual(dispatched[1].payload.treeId, expectedScope);
  assert.equal(dispatched[1].payload.isOpen, true);

  assert.equal(navCalls.length, 1);
  assert.equal(navCalls[0].to, undefined);
  assert.deepEqual(navCalls[0].search({ cascadeId }), {
    cascadeId,
    tab: 'sidecar__antigravity-pulse/panel__/',
  });
  assert.equal(navCalls[0].replace, true);
});

test('openSidebarPanel respects auxPaneComponent.redesignEnabled === false and falls back to sidePanel', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reduxSidebar } = mods;
  const { rootFiber, dispatched, navCalls } = createHostFiber({ redesignEnabled: false });
  withDomGlobals(t, { search: '', rootFiber });

  const method = reduxSidebar.openSidebarPanel();
  assert.equal(method, 'redux');
  assert.equal(dispatched.length, 2);

  const expectedScope = { kind: 'home' };
  assert.equal(dispatched[0].type, 'sidePanel/setContent');
  assert.deepEqual(dispatched[0].payload.panelScope, expectedScope);
  assert.deepEqual(dispatched[0].payload.treeId, expectedScope);
  assert.equal(dispatched[1].type, 'sidePanel/setSidePanelOpen');
  assert.deepEqual(dispatched[1].payload.panelScope, expectedScope);
  assert.deepEqual(dispatched[1].payload.treeId, expectedScope);
  assert.equal(dispatched[1].payload.isOpen, true);

  assert.equal(navCalls.length, 1);
  assert.equal(navCalls[0].to, '/');
  assert.deepEqual(navCalls[0].search({}), { tab: 'sidecar__antigravity-pulse/panel__/' });
});

test('openSidebarPanel uses newConversation scope when project query param is present on legacy host', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reduxSidebar } = mods;
  const { rootFiber, dispatched } = createHostFiber({
    redesignEnabled: true,
    state: { sidePanelV2: { homePane: {}, newConversationPanes: {} }, sidePanel: {} },
  });
  withDomGlobals(t, { search: '?project=demo-ws', rootFiber });

  const method = reduxSidebar.openSidebarPanel();
  assert.equal(method, 'redux');
  assert.deepEqual(dispatched[0].payload.panelScope, {
    kind: 'newConversation',
    projectId: 'demo-ws',
  });
  assert.deepEqual(dispatched[0].payload.treeId, {
    kind: 'newConversation',
    projectId: 'demo-ws',
  });
});

test('openSidebarPanel succeeds on cold start without any DOM sidecar slot using class-bound container.get()', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reduxSidebar } = mods;
  const cascadeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  let domSlotQueries = 0;
  const { rootFiber, dispatched } = createHostFiber({
    state: { sidePanelV2: { conversationPanes: {}, customViewPanes: {} }, sidePanel: { conversationPanes: {}, customViewPanes: {} } },
  });
  withDomGlobals(t, {
    search: `?cascadeId=${cascadeId}`,
    rootFiber,
    querySelector(selector) {
      if (selector.includes('data-sidecar-url')) domSlotQueries++;
      return null;
    },
  });

  const method = reduxSidebar.openSidebarPanel();
  assert.equal(method, 'redux');
  assert.equal(domSlotQueries, 0, 'Should resolve URL from extensibility without needing a pre-opened DOM slot');
  assert.equal(dispatched[0].type, 'sidePanelV2/setContent');
  assert.equal(dispatched[0].payload.content.sidecarView.url, 'http://127.0.0.1:4321/');
  assert.equal(dispatched[1].type, 'sidePanel/setSidePanelOpen');
});

test('openSidebarPanel resolves existing AGY 2.40 draftCascadeIds on Home without dispatching ensureDraftCascadeId', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reduxSidebar } = mods;
  const draftId = '22222222-2222-4222-8222-222222222222';
  const { rootFiber, dispatched } = createHostFiber({
    state: {
      sidePanelV2: { conversationPanes: {}, customViewPanes: {}, draftCascadeIds: { __home__: draftId } },
      sidePanel: { conversationPanes: {}, customViewPanes: {}, draftCascadeIds: { __home__: draftId } },
    },
  });
  withDomGlobals(t, { search: '', rootFiber });

  const method = reduxSidebar.openSidebarPanel();
  assert.equal(method, 'redux');
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[0].type, 'sidePanelV2/setContent');
  assert.deepEqual(dispatched[0].payload.panelScope, { kind: 'draft', cascadeId: draftId });
  assert.equal(dispatched[1].type, 'sidePanel/setSidePanelOpen');
  assert.deepEqual(dispatched[1].payload.panelScope, { kind: 'draft', cascadeId: draftId });
});

test('openSidebarPanel dispatches ensureDraftCascadeId on cold AGY 2.40 New Conversation schema', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reduxSidebar } = mods;
  const { rootFiber, dispatched } = createHostFiber({
    state: {
      sidePanelV2: { conversationPanes: {}, customViewPanes: {} },
      sidePanel: { conversationPanes: {}, customViewPanes: {} },
    },
  });
  withDomGlobals(t, { search: '?project=proj-alpha', rootFiber });

  const method = reduxSidebar.openSidebarPanel();
  assert.equal(method, 'redux');
  assert.equal(dispatched.length, 3);
  assert.equal(dispatched[0].type, 'sidePanelV2/ensureDraftCascadeId');
  assert.equal(dispatched[0].payload.projectId, 'proj-alpha');
  const draftId = dispatched[0].payload.cascadeId;
  assert.match(draftId, /^[0-9a-f-]{36}$/i);
  assert.equal(dispatched[1].type, 'sidePanelV2/setContent');
  assert.deepEqual(dispatched[1].payload.panelScope, {
    kind: 'draft',
    cascadeId: draftId,
    projectId: 'proj-alpha',
  });
  assert.equal(dispatched[2].type, 'sidePanel/setSidePanelOpen');
  assert.deepEqual(dispatched[2].payload.panelScope, {
    kind: 'draft',
    cascadeId: draftId,
    projectId: 'proj-alpha',
  });
});

test('openSidebarPanel prefers conversation-scoped getSidecarsProvider and triggers ensureSidecarStarted when lazy', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reduxSidebar } = mods;
  const cascadeId = '33333333-3333-4333-8333-333333333333';
  const { rootFiber, dispatched } = createHostFiber({
    sidecars: [],
    scopedSidecars: {
      [cascadeId]: [defaultSidecarRecord({ baseUrl: 'http://127.0.0.1:5678' })],
    },
  });
  withDomGlobals(t, { search: `?cascadeId=${cascadeId}`, rootFiber });

  const method = reduxSidebar.openSidebarPanel();
  assert.equal(method, 'redux');
  assert.equal(dispatched[0].payload.content.sidecarView.url, 'http://127.0.0.1:5678/');

  // When baseUrl is missing, ensureSidecarStarted is invoked safely without throwing.
  const startCalls = [];
  const lazyHost = createHostFiber({
    sidecars: [defaultSidecarRecord({ baseUrl: '' })],
    onEnsureStarted: (id, convId) => {
      startCalls.push([id, convId]);
      return Promise.reject(new Error('already starting'));
    },
  });
  withDomGlobals(t, { search: `?cascadeId=${cascadeId}`, rootFiber: lazyHost.rootFiber });
  const lazyMethod = reduxSidebar.openSidebarPanel();
  assert.equal(lazyMethod, 'link');
  assert.deepEqual(startCalls, [['antigravity-pulse/panel', cascadeId]]);
});

test('openSidebarPanel strips stale conversationId query param from DOM data-sidecar-url fallback', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reduxSidebar } = mods;
  const cascadeId = '44444444-4444-4444-8444-444444444444';
  const { rootFiber, dispatched } = createHostFiber({ sidecars: [] });
  withDomGlobals(t, {
    search: `?cascadeId=${cascadeId}`,
    rootFiber,
    querySelector(selector) {
      if (selector.includes('data-sidecar-url')) {
        return {
          getAttribute: (attr) =>
            attr === 'data-sidecar-url'
              ? 'plugin://antigravity-pulse--panel-4321/?conversationId=old-conv&view=compact'
              : null,
        };
      }
      return null;
    },
  });

  const method = reduxSidebar.openSidebarPanel();
  assert.equal(method, 'redux');
  assert.equal(
    dispatched[0].payload.content.sidecarView.url,
    'plugin://antigravity-pulse--panel-4321/?view=compact',
  );
});

test('readDesktopConversationId reads ?cascadeId=<guid> and ignores invalid IDs', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { reactFiber } = mods;
  const cascadeId = '12345678-9abc-4def-8123-456789abcdef';
  withDomGlobals(t, { search: `?cascadeId=${cascadeId}` });
  assert.equal(reactFiber.readDesktopConversationId(null), cascadeId);

  withDomGlobals(t, { search: '?cascadeId=invalid-id' });
  assert.equal(reactFiber.readDesktopConversationId(null), null);
});

test('readIdeConversationState caches matched Preact VNode via WeakRef and caches negative misses for 250ms TTL', async (t) => {
  const mods = await loadHostAdapterModules(t);
  if (!mods) return;
  const { preactVnode } = mods;

  const convId = '12345678-9abc-4def-8123-456789abcdef';
  let childReads = 0;
  const region = {
    querySelectorAll() { return []; },
  };
  const panel = { __k: null };
  const box = {
    isConnected: true,
    closest(sel) {
      if (sel === '[id="conversation"][role="region"]') return region;
      if (sel === '.antigravity-agent-side-panel') return panel;
      return null;
    },
  };
  // Positive hit: leaf VNode points to `box` inside an ancestor holding props.cascadeId
  const leafVNode = { type: 'div', __e: box, __: null, __k: null };
  const stateVNode = {
    type: () => null,
    props: { cascadeId: convId },
    get __k() {
      childReads++;
      return [leafVNode];
    },
    __: null,
  };
  leafVNode.__ = stateVNode;
  const rootVNode = {
    type: () => null,
    get __k() {
      childReads++;
      return [stateVNode];
    },
  };
  stateVNode.__ = rootVNode;
  panel.__k = rootVNode;

  // First call traverses VNode tree and caches leaf WeakRef
  const first = preactVnode.readIdeConversationState({ box });
  assert.deepEqual(first, { id: convId, status: 'active' });
  const readsAfterFirst = childReads;
  assert.ok(readsAfterFirst > 0);

  // Second call hits WeakRef fast-path without re-traversing __k children
  const second = preactVnode.readIdeConversationState({ box });
  assert.deepEqual(second, { id: convId, status: 'active' });
  assert.equal(childReads, readsAfterFirst, 'Expected cached WeakRef hit to avoid full __k traversal');

  // Negative miss TTL test: panel tree has no matching composer VNode
  let missReads = 0;
  const emptyBox = {
    isConnected: true,
    closest(sel) {
      if (sel === '[id="conversation"][role="region"]') return region;
      if (sel === '.antigravity-agent-side-panel') return panel;
      return null;
    },
  };
  const emptyRoot = {
    type: () => null,
    get __k() {
      missReads++;
      return [{ type: 'span', __e: {}, __: null, __k: null }];
    },
  };
  panel.__k = emptyRoot;

  const miss1 = preactVnode.readIdeConversationState({ box: emptyBox });
  assert.deepEqual(miss1, { id: null, status: 'unavailable' });
  const readsAfterMiss1 = missReads;
  assert.ok(readsAfterMiss1 > 0);

  // Immediate repeat within 250ms TTL returns cached miss with 0 additional __k reads
  const miss2 = preactVnode.readIdeConversationState({ box: emptyBox });
  assert.deepEqual(miss2, { id: null, status: 'unavailable' });
  assert.equal(missReads, readsAfterMiss1, 'Expected negative TTL cache hit with 0 VNode scans');

  // Replacing panel.__k invalidates negative TTL cache immediately
  const newLeaf = { type: 'div', __e: emptyBox, __: null, __k: null };
  const newState = { type: () => null, props: { cascadeId: convId }, __k: [newLeaf], __: null };
  newLeaf.__ = newState;
  panel.__k = newState;
  const recovered = preactVnode.readIdeConversationState({ box: emptyBox });
  assert.deepEqual(recovered, { id: convId, status: 'active' });
});
