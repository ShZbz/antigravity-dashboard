import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script, createContext } from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

let esbuildPromise;
async function loadEsbuild() {
  if (!esbuildPromise) {
    esbuildPromise = import('esbuild').catch(() => null);
  }
  return esbuildPromise;
}

async function bundleTsModule(t, entryRel, format = 'cjs') {
  const esbuild = await loadEsbuild();
  if (!esbuild) {
    t.skip('esbuild is absent in zero-dependency release environment');
    return null;
  }
  const result = await esbuild.build({
    entryPoints: [resolve(ROOT, entryRel)],
    bundle: true,
    format,
    platform: 'browser',
    target: 'es2023',
    loader: { '.css': 'text' },
    write: false,
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}

function loadCjsInSandbox(code, filename, globals = {}) {
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    Promise,
    URL,
    URLSearchParams,
    Error,
    Map,
    Set,
    WeakMap,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    performance,
    ...globals,
  };
  createContext(sandbox);
  new Script(code, { filename }).runInContext(sandbox);
  return { exports: mod.exports, sandbox };
}

function createFakeEventTarget(tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const children = [];
  const target = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    id: '',
    hidden: false,
    open: false,
    disabled: false,
    isConnected: true,
    tabIndex: 0,
    dataset: {},
    style: {
      props: new Map(),
      cssText: '',
      visibility: '',
      setProperty(k, v) { this.props.set(k, String(v)); },
      getPropertyValue(k) { return this.props.get(k) || ''; },
      removeProperty(k) { this.props.delete(k); },
    },
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
    },
    children,
    parentElement: null,
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((x) => classes.add(x)); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const passive = typeof opts === 'object' && opts !== null && 'passive' in opts ? opts.passive : undefined;
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, capture, passive });
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.findIndex((item) => item.fn === fn && item.capture === capture);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const list = [...(listeners.get(event.type) || [])];
      for (const item of list) item.fn(event);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    allListeners() {
      const out = [];
      for (const [type, list] of listeners) {
        for (const item of list) out.push({ type, ...item });
      }
      return out;
    },
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') {
          if (n.tagName === 'FRAGMENT' && Array.isArray(n.children)) {
            for (const c of [...n.children]) {
              c.parentElement = target;
              children.push(c);
            }
            n.children.length = 0;
          } else {
            n.parentElement = target;
            children.push(n);
          }
        }
      }
    },
    replaceChildren(...nodes) {
      children.length = 0;
      target.append(...nodes);
    },
    after(...nodes) {
      if (this.parentElement) this.parentElement.append(...nodes);
    },
    remove() {
      this.isConnected = false;
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
    },
    focus() { this.focused = true; },
    matches() { return false; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 10, right: 200, top: 10, bottom: 200, width: 190, height: 190 }; },
    getClientRects() { return [{}]; },
    contains(other) { return other === this || children.some((c) => c === other || c.contains?.(other)); },
  };
  return target;
}

test('focus-trap attaches document listeners only during present() and detaches idempotently on conceal()/dispose()', async (t) => {
  const code = await bundleTsModule(t, 'src/ui/usage-modal/focus-trap.ts');
  if (!code) return;
  const doc = createFakeEventTarget('document');
  const dialog = createFakeEventTarget('dialog');
  let popoverOpen = false;
  dialog.matches = (sel) => sel === ':popover-open' && popoverOpen;
  dialog.showPopover = () => { popoverOpen = true; dialog.open = true; };
  dialog.hidePopover = () => { popoverOpen = false; dialog.open = false; };
  dialog.setAttribute = (k, v) => { if (k === 'open') dialog.open = true; createFakeEventTarget().setAttribute.call(dialog, k, v); };
  dialog.removeAttribute = (k) => { if (k === 'open') dialog.open = false; };
  const localeBtn = createFakeEventTarget('button');
  const elements = new Map([['locale', localeBtn]]);
  const view = {
    activeElement: null,
    querySelectorAll: () => [],
    getElementById: (id) => elements.get(id) || null,
  };
  const { exports } = loadCjsInSandbox(code, 'focus-trap.ts', {
    document: doc,
    getComputedStyle: () => ({ visibility: 'visible' }),
  });
  const ctx = {
    dialog,
    view,
    state: { disposed: false, opener: createFakeEventTarget('button') },
    options: { displayMode: 'modal' },
    $: (id) => elements.get(id) || null,
  };
  const trap = exports.createFocusTrap(ctx, {
    onCloseYear: () => {},
    onIsYearOpen: () => false,
    onCloseSubPopovers: () => false,
    onCloseManualModal: () => {},
  });

  // Zero listeners before present()
  assert.equal(doc.allListeners().length, 0);

  // present() attaches capture listeners (and repeated present() does not duplicate)
  trap.present();
  trap.present();
  const activeTypes = doc.allListeners().map((l) => `${l.type}:${l.capture}:${l.passive}`).sort();
  assert.deepEqual(activeTypes, [
    'click:true:undefined',
    'focusin:true:undefined',
    'keydown:true:undefined',
    'mousedown:true:undefined',
    'pointerdown:true:undefined',
    'touchmove:true:false',
    'wheel:true:false',
  ]);

  // Esc closes modal and detaches all listeners
  let prevented = false;
  doc.dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    preventDefault() { prevented = true; },
    stopImmediatePropagation() {},
  });
  assert.equal(prevented, true);
  assert.equal(popoverOpen, false);
  assert.equal(doc.allListeners().length, 0);

  // Re-open, then idempotent conceal() and dispose()
  trap.present();
  assert.equal(doc.allListeners().length, 7);
  trap.conceal();
  trap.conceal();
  assert.equal(doc.allListeners().length, 0);
  trap.dispose();
  trap.dispose();
  assert.equal(doc.allListeners().length, 0);
});

test('inline-widget polling uses includeUsage:false when closed, reads usageTotals fallback, and fetches usage on demand', async (t) => {
  const pollingCode = await bundleTsModule(t, 'src/ui/inline-widget/polling-state.ts');
  if (!pollingCode) return;
  const speedCode = await bundleTsModule(t, 'src/ui/inline-widget/speed-card.ts');
  const mountCode = await bundleTsModule(t, 'src/ui/inline-widget/mount-dom.ts');
  if (!speedCode || !mountCode) return;

  const metricCalls = [];
  let modalOpen = false;
  const fullUsage = {
    accountKey: 'acc-1',
    today: '2026-11-27',
    todayTokens: 1234,
    monthTokens: 98765,
    totalTokens: 99999,
    weekTokens: 5000,
    models: [],
    days: [],
    requests: 1,
    firstDate: '2026-11-27',
  };
  const host = {
    async getMetrics(input) {
      metricCalls.push(input);
      if (input.includeUsage) {
        return { connection: 'live', error: null, serverTime: '2026-11-27T00:00:00Z', groups: [], speed: null, usage: fullUsage };
      }
      return {
        connection: 'live',
        error: null,
        serverTime: '2026-11-27T00:00:00Z',
        groups: [],
        speed: null,
        usageTotals: { todayTokens: 1234, monthTokens: 98765 },
      };
    },
    getPreferences: async () => ({ language: 'en', revision: 1 }),
    setPreferences: async (x) => x,
    clearTimeline: async () => ({ cleared: true }),
    updatePlugin: async () => ({ state: 'idle', host: 'app', currentVersion: '0.12.7' }),
  };

  const doc = createFakeEventTarget('document');
  doc.hidden = false;
  const node = createFakeEventTarget('div');
  const rootNodes = new Map([
    ['usage-entry', createFakeEventTarget('div')],
    ['usage-today', createFakeEventTarget('strong')],
    ['usage-month', createFakeEventTarget('strong')],
    ['dot', createFakeEventTarget('span')],
    ['cache-card', createFakeEventTarget('section')],
    ['context-card', createFakeEventTarget('section')],
    ['speed-card', createFakeEventTarget('section')],
  ]);
  const cacheChip = createFakeEventTarget('button');
  const root = {
    getElementById: (id) => rootNodes.get(id) || null,
    querySelector: (sel) => (sel === '[data-card="cache"]' ? cacheChip : null),
    querySelectorAll: () => [],
  };
  const { exports: pollingExports } = loadCjsInSandbox(pollingCode, 'polling-state.ts', { document: doc });
  const { exports: speedExports } = loadCjsInSandbox(speedCode, 'speed-card.ts', { document: doc });
  const { exports: mountExports } = loadCjsInSandbox(mountCode, 'mount-dom.ts', {
    document: doc,
    window: { innerWidth: 1280, innerHeight: 800 },
    MutationObserver: class { observe() {} disconnect() {} },
  });

  let renders = 0;
  const polling = new pollingExports.WidgetPollingState(host, {
    getConversationId: () => null,
    getRoot: () => root,
    getNode: () => node,
    getLanguage: () => ({ language: 'en', t: (k) => k, rateNote: () => '', countdown: () => '—', elapsed: () => '—', resetDate: () => '—', errorMessage: () => '' }),
    isUsageOpen: () => modalOpen,
    onConversationReset: () => {},
    onRender: () => { renders++; },
    onHide: () => {},
    onPreferencesSync: () => {},
    onThemeSync: () => {},
  });

  await polling.refresh();
  assert.equal(metricCalls.length, 1);
  assert.equal(metricCalls[0].includeUsage, false);
  assert.equal(polling.data.usage, undefined);
  assert.deepEqual(polling.data.usageTotals, { todayTokens: 1234, monthTokens: 98765 });

  // Render cards & usage summary from usageTotals while full usage is absent
  const updatedUsageCalls = [];
  const fakeDashboard = {
    get isOpen() { return modalOpen; },
    update(u) { updatedUsageCalls.push(u); },
    open() { modalOpen = true; },
  };
  const language = { language: 'en', t: (k) => k, rateNote: () => '', countdown: () => '—', elapsed: () => '—', resetDate: () => '—', errorMessage: () => '' };
  mountExports.renderWidgetTree({
    root,
    polling,
    usageDashboard: fakeDashboard,
    cards: { hasOpenGroupMenu: false },
    chosen: null,
    composer: null,
    surface: undefined,
    language,
    onSelectGroup: () => {},
    onAfterRender: () => {},
  });
  speedExports.renderSpeedContextCacheCards({ root, data: polling.data, composer: null, lastConversation: null, surface: undefined, language });
  assert.equal(rootNodes.get('usage-entry').hidden, false);
  assert.equal(rootNodes.get('usage-today').textContent, '1.2K');
  assert.equal(rootNodes.get('usage-month').textContent, '98.8K');
  assert.equal(cacheChip.hidden, false);

  // On-demand fetchUsage dedupes concurrent requests and populates polling.data.usage
  const [u1, u2] = await Promise.all([polling.fetchUsage(), polling.fetchUsage()]);
  assert.equal(u1, fullUsage);
  assert.equal(u2, fullUsage);
  assert.equal(metricCalls.length, 2);
  assert.equal(metricCalls[1].includeUsage, true);
  assert.equal(polling.data.usage, fullUsage);

  // While open, polling sends includeUsage: true; after closing, drops usage
  modalOpen = true;
  await polling.refresh();
  assert.equal(metricCalls[2].includeUsage, true);
  modalOpen = false;
  await polling.refresh();
  assert.equal(metricCalls[3].includeUsage, false);
  assert.equal(polling.data.usage, undefined);
  assert.ok(renders >= 3);
  polling.dispose();
});

test('mount-dom skips scroll layout when idle and skips unrelated style/class mutations with node connected', async (t) => {
  const mountCode = await bundleTsModule(t, 'src/ui/inline-widget/mount-dom.ts');
  if (!mountCode) return;
  const doc = createFakeEventTarget('document');
  doc.documentElement = createFakeEventTarget('html');
  const win = createFakeEventTarget('window');
  let observerCb = null;
  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() {}
  }
  const { exports } = loadCjsInSandbox(mountCode, 'mount-dom.ts', {
    document: doc,
    window: win,
    MutationObserver: FakeMutationObserver,
  });

  const node = createFakeEventTarget('div');
  const parent = createFakeEventTarget('div');
  parent.append(node);
  let trackScroll = false;
  let layouts = 0;
  const unbind = exports.bindHostLifecycleListeners({
    getNode: () => node,
    shouldTrackScroll: () => trackScroll,
    scheduleLayout: () => { layouts++; },
    hideCards: () => {},
  });

  // Ordinary scroll when node is connected and no card/guide is open -> 0 layouts
  doc.dispatchEvent({ type: 'scroll' });
  assert.equal(layouts, 0);

  // Scroll when card/guide is active -> triggers scheduleLayout()
  trackScroll = true;
  doc.dispatchEvent({ type: 'scroll' });
  assert.equal(layouts, 1);

  // Unrelated div style/class mutation must NOT call querySelector or scheduleLayout
  trackScroll = false;
  let querySelectorCalled = false;
  const unrelatedDiv = createFakeEventTarget('div');
  unrelatedDiv.matches = () => false;
  unrelatedDiv.querySelector = () => { querySelectorCalled = true; return null; };
  observerCb([{ type: 'attributes', attributeName: 'style', target: unrelatedDiv, addedNodes: [], removedNodes: [] }]);
  observerCb([{ type: 'attributes', attributeName: 'class', target: unrelatedDiv, addedNodes: [], removedNodes: [] }]);
  assert.equal(querySelectorCalled, false);
  assert.equal(layouts, 1);

  // Direct contenteditable element style mutation still triggers layout without subtree querySelector
  const editorEl = createFakeEventTarget('div');
  editorEl.matches = (sel) => sel.includes('[contenteditable="true"]');
  editorEl.querySelector = () => { querySelectorCalled = true; return null; };
  observerCb([{ type: 'attributes', attributeName: 'style', target: editorEl, addedNodes: [], removedNodes: [] }]);
  assert.equal(querySelectorCalled, false);
  assert.equal(layouts, 2);

  // Disconnected node triggers layout on scroll and mutation
  node.isConnected = false;
  doc.dispatchEvent({ type: 'scroll' });
  assert.equal(layouts, 3);
  unbind();
});

test('panel-webview excludes eager usage-modal bundle and lazy-loads /usage-ui.js with dedup and error retry', async (t) => {
  const panelCode = await bundleTsModule(t, 'src/ui/panel-webview/index.ts', 'iife');
  if (!panelCode) return;
  assert.doesNotMatch(panelCode, /usage-intro-history/);
  assert.doesNotMatch(panelCode, /录入远程用量/);
  // Unminified slim panel bundle stays far below the ~470 KB eager-usage-modal size.
  assert.ok(Buffer.byteLength(panelCode, 'utf8') < 300 * 1024, `Expected slim panel bundle < 300 KB, got ${Buffer.byteLength(panelCode, 'utf8')}`);

  const doc = createFakeEventTarget('document');
  doc.readyState = 'complete';
  doc.documentElement = createFakeEventTarget('html');
  doc.head = createFakeEventTarget('head');
  doc.body = createFakeEventTarget('body');
  const injectedScripts = [];
  const metaVersion = { getAttribute: (k) => (k === 'content' ? 'abc123' : null) };

  const widgetEl = createFakeEventTarget('main');
  const openUsageBtn = createFakeEventTarget('button');
  const healthNote = createFakeEventTarget('p');
  const panelUsageHost = createFakeEventTarget('div');
  panelUsageHost.attachShadow = () => createFakeEventTarget('shadow');
  const byId = new Map([
    ['open-usage-button', openUsageBtn],
    ['health-note', healthNote],
    ['panel-usage-host', panelUsageHost],
    ['card-stage', createFakeEventTarget('section')],
    ['speed-card', createFakeEventTarget('article')],
    ['cache-card', createFakeEventTarget('article')],
    ['context-card', createFakeEventTarget('article')],
  ]);
  doc.getElementById = (id) => byId.get(id) || null;
  doc.querySelector = (sel) => {
    if (sel === '.widget') return widgetEl;
    if (sel === 'meta[name="ag-pulse-panel-assets"]') return metaVersion;
    if (sel === 'script[data-ag-pulse-usage-ui="1"]') return injectedScripts.find((s) => s.isConnected) || null;
    return null;
  };
  doc.querySelectorAll = () => [];
  doc.createElement = (tag) => {
    const el = createFakeEventTarget(tag);
    if (tag === 'script') injectedScripts.push(el);
    return el;
  };
  const win = createFakeEventTarget('window');
  win.document = doc;
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const openedSnapshots = [];
  const fullUsage = { accountKey: 'a', today: '2026-11-27', todayTokens: 10, monthTokens: 20, totalTokens: 30, weekTokens: 10, models: [], days: [], requests: 1, firstDate: '2026-11-27' };
  let openedInHost = false;
  win.sidecar = {
    async fetch(url) {
      if (url === '/api/usage/open') return { ok: true, json: async () => ({ openedInHost }) };
      if (url.startsWith('/api/metrics')) {
        const inc = !url.includes('includeUsage=0');
        return {
          ok: true,
          json: async () => ({
            connection: 'live',
            error: null,
            serverTime: '2026-11-27T00:00:00Z',
            groups: [],
            speed: null,
            preferences: { language: 'en', revision: 1 },
            ...(inc ? { usage: fullUsage } : {}),
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    },
  };

  t.after(() => win.dispatchEvent({ type: 'pagehide' }));
  loadCjsInSandbox(panelCode, 'panel-webview.js', {
    window: win,
    document: doc,
    setTimeout: (fn, ms, ...args) => {
      const id = setTimeout(fn, ms, ...args);
      id?.unref?.();
      return id;
    },
    setInterval: (fn, ms, ...args) => {
      const id = setInterval(fn, ms, ...args);
      id?.unref?.();
      return id;
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '', opacity: '1' }),
    CSS: { supports: () => false },
    localStorage: { getItem: () => null, setItem() {} },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(injectedScripts.length, 0, 'No /usage-ui.js script injected on cold start');

  // If host CDP modal opens it, /usage-ui.js is still not injected
  openedInHost = true;
  openUsageBtn.dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(injectedScripts.length, 0);

  // Fallback path: first click fails with script error -> error surfaced and retryable
  openedInHost = false;
  openUsageBtn.dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(injectedScripts.length, 1);
  assert.equal(injectedScripts[0].src, '/usage-ui.js?v=abc123');
  injectedScripts[0].dispatchEvent({ type: 'error' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(openUsageBtn.disabled, false);
  assert.equal(healthNote.classList.contains('warning'), true);
  assert.equal(injectedScripts[0].isConnected, false);

  // Retry succeeds and mounts modal
  openUsageBtn.dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(injectedScripts.length, 2);
  // Concurrent click while script #2 is still loading must dedupe and NOT inject a 3rd script
  openUsageBtn.disabled = false;
  openUsageBtn.dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(injectedScripts.length, 2, 'Concurrent clicks must share the in-flight /usage-ui.js script load');
  let usageFactoryCalls = 0;
  win.__agPulseUsageFactory = () => {
    usageFactoryCalls++;
    return {
      isOpen: false,
      open(data) { this.isOpen = true; openedSnapshots.push(data); },
      update() {},
      restoreModal() {},
      syncGuideDismissed() {},
      syncPreferences() {},
      dispose() {},
    };
  };
  injectedScripts[1].dispatchEvent({ type: 'load' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(usageFactoryCalls, 1);
  assert.ok(openedSnapshots.length >= 1);
  assert.equal(openedSnapshots[0], fullUsage);
  assert.equal(openUsageBtn.disabled, false);

  // Source contract check on tools/check-panel-ui.mjs
  const checkPanelSrc = await readFile(resolve(ROOT, 'tools/check-panel-ui.mjs'), 'utf8');
  assert.match(checkPanelSrc, /\/usage-ui\.js/);
});

test('inline-widget __agPulseOpenUsage fetches includeUsage:true on demand when absent and opens synchronously when cached', async (t) => {
  const widgetCode = await bundleTsModule(t, 'src/ui/inline-widget/index.ts');
  if (!widgetCode) return;
  const doc = createFakeEventTarget('document');
  doc.readyState = 'complete';
  doc.hidden = false;
  doc.documentElement = createFakeEventTarget('html');
  doc.body = createFakeEventTarget('body');
  const editor = createFakeEventTarget('div');
  editor.setAttribute('role', 'combobox');
  editor.setAttribute('contenteditable', 'true');
  const modelBtn = createFakeEventTarget('button');
  modelBtn.setAttribute('data-testid', 'model-selector-trigger');
  const left = createFakeEventTarget('div');
  const actions = createFakeEventTarget('div');
  const composer = createFakeEventTarget('div');
  left.append(modelBtn);
  actions.append(left);
  composer.append(editor, actions);
  doc.body.append(composer);

  doc.querySelectorAll = (sel) => {
    if (sel.includes('contenteditable')) return [editor];
    return [];
  };
  doc.createElement = (tag) => {
    const el = createFakeEventTarget(tag);
    el.attachShadow = () => {
      const nodes = new Map([
        ['cache-card', createFakeEventTarget('section')],
        ['context-card', createFakeEventTarget('section')],
        ['speed-card', createFakeEventTarget('section')],
        ['usage-entry', createFakeEventTarget('div')],
        ['usage-today', createFakeEventTarget('strong')],
        ['usage-month', createFakeEventTarget('strong')],
        ['dot', createFakeEventTarget('span')],
      ]);
      const shadow = createFakeEventTarget('shadow');
      shadow.getElementById = (id) => nodes.get(id) || null;
      shadow.querySelectorAll = () => [];
      shadow.querySelector = () => null;
      return shadow;
    };
    el.insertBefore = (child) => { el.children.push(child); child.parentElement = el; };
    return el;
  };
  const origAppend = actions.append;
  actions.insertBefore = (child) => { origAppend(child); };

  const metricCalls = [];
  const fullUsage = { accountKey: 'acc', today: '2026-11-27', todayTokens: 50, monthTokens: 100, totalTokens: 150, weekTokens: 50, models: [], days: [], requests: 1, firstDate: '2026-11-27' };
  const opened = [];
  let modalOpen = false;
  let resolveFetch = null;
  const win = createFakeEventTarget('window');
  win.document = doc;
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  win.__agPulseI18nFactory = () => ({
    language: 'en',
    t: (k) => k,
    rateNote: () => '',
    countdown: () => '—',
    elapsed: () => '—',
    resetDate: () => '—',
    errorMessage: () => '',
    connectPreferences: () => ({ ready: Promise.resolve(), error: false, pending: false, sync() {}, choose: async () => {}, toggle: async () => {}, dispose() {} }),
  });
  win.__agPulseThemeFactory = () => ({
    shadowCss: () => '',
    attach: () => ({ update() {}, setHostTheme() {}, dispose() {} }),
  });
  win.__agPulseUsageFactory = () => ({
    get isOpen() { return modalOpen; },
    open(data) { modalOpen = true; opened.push(data); },
    update() {},
    restoreModal() {},
    syncGuideDismissed() {},
    syncPreferences() {},
    dispose() {},
  });
  win.__agPulseSurface = {
    findComposer: () => ({ editor, model: modelBtn, row: actions, branch: left, box: composer, kind: 'main' }),
    conversationId: () => '11111111-1111-1111-1111-111111111111',
    nativeReserve: () => 0,
    setMarkup: () => {},
  };
  win.agPulseHost = {
    getPreferences: async () => ({ language: 'en', revision: 1 }),
    setPreferences: async (x) => x,
    async getMetrics(input) {
      metricCalls.push(input);
      if (input.includeUsage) {
        return await new Promise((resolve) => {
          resolveFetch = () => resolve({
            connection: 'live',
            error: null,
            serverTime: '2026-11-27T00:00:00Z',
            groups: [],
            speed: null,
            usage: fullUsage,
          });
        });
      }
      return {
        connection: 'live',
        error: null,
        serverTime: '2026-11-27T00:00:00Z',
        groups: [],
        speed: null,
        usageTotals: { todayTokens: 50, monthTokens: 100 },
      };
    },
  };

  t.after(() => win.__agPulseDispose?.());
  const { exports } = loadCjsInSandbox(widgetCode, 'inline-widget.js', {
    window: win,
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    setTimeout: (fn, ms, ...args) => { const id = setTimeout(fn, ms, ...args); id?.unref?.(); return id; },
    setInterval: (fn, ms, ...args) => { const id = setInterval(fn, ms, ...args); id?.unref?.(); return id; },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible', opacity: '1', marginLeft: '0', marginRight: '0', paddingLeft: '0', paddingRight: '0', columnGap: '0', gap: '0' }),
    HTMLElement: class {},
  });
  exports.default();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(metricCalls.length, 1);
  assert.equal(metricCalls[0].includeUsage, false);

  // Calling __agPulseOpenUsage twice while usage is absent dedupes to one includeUsage:true fetch
  assert.equal(win.__agPulseOpenUsage(), true);
  assert.equal(win.__agPulseOpenUsage(), true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(metricCalls.filter((c) => c.includeUsage).length, 1);
  resolveFetch();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(opened.length, 1);
  assert.equal(opened[0], fullUsage);

  // When usage is already cached on polling.data, __agPulseOpenUsage opens synchronously with zero new fetch
  const beforeCalls = metricCalls.length;
  assert.equal(win.__agPulseOpenUsage(), true);
  assert.equal(metricCalls.length, beforeCalls);
  assert.equal(opened.length, 2);
});

test('RuntimeUi omits usage-ui.cjs from initial CDP attach and injects lazily once per context', async (t) => {
  const esbuild = await loadEsbuild();
  if (!esbuild) {
    t.skip('esbuild is absent in zero-dependency release environment');
    return;
  }
  const outDir = mkdtempSync(join(tmpdir(), 'pulse-runtime-ui-lazy-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const outfile = join(outDir, 'runtime-ui.mjs');
  await esbuild.build({
    entryPoints: [resolve(ROOT, 'src/ui/runtime-ui/runtime-ui.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    logLevel: 'silent',
  });
  const mod = await import(pathToFileURL(outfile).href);
  const RuntimeUi = mod.RuntimeUi || mod.default;

  let usageLoaderCalls = 0;
  const connections = [];
  class FakeConn {
    constructor(options) {
      this.options = options;
      this.calls = [];
      this.closed = false;
    }
    async open() { return this; }
    async command(method, params = {}) {
      this.calls.push({ method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Runtime.enable') {
        this.options.onEvent({
          method: 'Runtime.executionContextCreated',
          params: { context: { id: 11, origin: 'https://127.0.0.1:5000', auxData: { isDefault: true, frameId: 'main' } } },
        });
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'preload-1' };
      if (method === 'Runtime.evaluate') {
        if (String(params.expression || '').includes('__agPulseOpenUsage')) return { result: { value: true } };
        return { result: { value: { mounted: true, installed: true, bridge: true } } };
      }
      return {};
    }
    close() { this.closed = true; }
  }

  const ui = new RuntimeUi({
    source: '/*BASE_WIDGET_ONLY*/',
    usageUiSource: async () => {
      usageLoaderCalls++;
      return '/*LAZY_USAGE_UI_PAYLOAD*/';
    },
    snapshot: async () => ({ connection: 'live', groups: [], speed: null }),
    discover: async () => [{
      type: 'page',
      url: 'https://127.0.0.1:5000/c/chat',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9123/devtools/page/one',
    }],
    enabled: () => true,
    connect: (_url, opts) => {
      const c = new FakeConn(opts);
      connections.push(c);
      return c;
    },
  });
  t.after(() => ui.stop());

  await ui.tick();
  assert.equal(connections.length, 1);
  const conn = connections[0];
  assert.equal(usageLoaderCalls, 0);
  for (const call of conn.calls) {
    const src = String(call.params?.source || call.params?.expression || '');
    assert.doesNotMatch(src, /LAZY_USAGE_UI_PAYLOAD/);
  }

  // Trigger on-demand loadUsageUi via renderer binding
  const bindingPayload = JSON.stringify({ id: 1, type: 'loadUsageUi', input: {} });
  await conn.options.onEvent({
    method: 'Runtime.bindingCalled',
    params: { name: ui.binding, executionContextId: 11, payload: bindingPayload },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(usageLoaderCalls, 1);
  const lazyEvals = conn.calls.filter(
    (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('LAZY_USAGE_UI_PAYLOAD'),
  );
  assert.equal(lazyEvals.length, 1);
  assert.equal(lazyEvals[0].params.contextId, 11);

  // Second loadUsageUi on the same contextId is a cached no-op
  await conn.options.onEvent({
    method: 'Runtime.bindingCalled',
    params: { name: ui.binding, executionContextId: 11, payload: JSON.stringify({ id: 2, type: 'loadUsageUi', input: {} }) },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(usageLoaderCalls, 1);
  assert.equal(
    conn.calls.filter((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('LAZY_USAGE_UI_PAYLOAD')).length,
    1,
  );

  // Context cleared resets usageUiContexts; after remount tick, openUsageModal re-injects once
  await conn.options.onEvent({ method: 'Runtime.executionContextsCleared', params: {} });
  await conn.options.onEvent({
    method: 'Runtime.executionContextCreated',
    params: { context: { id: 12, origin: 'https://127.0.0.1:5000', auxData: { isDefault: true, frameId: 'main' } } },
  });
  await ui.tick();
  assert.equal(
    conn.calls.filter((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('LAZY_USAGE_UI_PAYLOAD')).length,
    1,
    'Remount tick must not eagerly inject usage-ui.cjs',
  );
  const openedOk = await ui.openUsageModal();
  assert.equal(openedOk, true);
  assert.equal(
    conn.calls.filter((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('LAZY_USAGE_UI_PAYLOAD')).length,
    2,
  );
  // Repeating openUsageModal on the same context reuses cached usageUiContexts
  assert.equal(await ui.openUsageModal(), true);
  assert.equal(
    conn.calls.filter((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('LAZY_USAGE_UI_PAYLOAD')).length,
    2,
  );
});

test('inline-widget defers usage dashboard factory instantiation until first open and calls bridge.loadUsageUi', async (t) => {
  const widgetCode = await bundleTsModule(t, 'src/ui/inline-widget/index.ts', 'cjs');
  if (!widgetCode) return;

  const doc = createFakeEventTarget('document');
  doc.readyState = 'complete';
  doc.documentElement = createFakeEventTarget('html');
  doc.body = createFakeEventTarget('body');
  const editor = createFakeEventTarget('div');
  editor.isContentEditable = true;
  editor.getBoundingClientRect = () => ({ left: 100, top: 600, width: 640, height: 48, right: 740, bottom: 648 });
  const modelBtn = createFakeEventTarget('button');
  modelBtn.textContent = 'Gemini';
  const left = createFakeEventTarget('div');
  const actions = createFakeEventTarget('div');
  const composer = createFakeEventTarget('div');
  left.append(modelBtn);
  actions.append(left);
  composer.append(editor, actions);
  doc.body.append(composer);
  const origAppend = actions.append;
  actions.insertBefore = (child) => { origAppend(child); };

  doc.querySelectorAll = (sel) => (sel.includes('contenteditable') ? [editor] : []);
  doc.querySelector = () => null;
  doc.createElement = (tag) => {
    const el = createFakeEventTarget(tag);
    el.attachShadow = () => {
      const nodes = new Map([
        ['cache-card', createFakeEventTarget('section')],
        ['context-card', createFakeEventTarget('section')],
        ['speed-card', createFakeEventTarget('section')],
        ['usage-entry', createFakeEventTarget('div')],
        ['open-usage', createFakeEventTarget('button')],
        ['usage-today', createFakeEventTarget('strong')],
        ['usage-month', createFakeEventTarget('strong')],
        ['dot', createFakeEventTarget('span')],
      ]);
      const shadow = createFakeEventTarget('shadow');
      shadow.host = el;
      shadow.getElementById = (id) => nodes.get(id) || null;
      shadow.querySelectorAll = () => [];
      shadow.querySelector = () => null;
      return shadow;
    };
    el.insertBefore = (child) => { el.children.push(child); child.parentElement = el; };
    return el;
  };

  let factoryCalls = 0;
  let loadUsageCalls = 0;
  const opened = [];
  let modalOpen = false;
  const fullUsage = { accountKey: 'a', today: '2026-11-27', todayTokens: 10, monthTokens: 20, totalTokens: 30, weekTokens: 10, models: [], days: [], requests: 1, firstDate: '2026-11-27' };
  const win = createFakeEventTarget('window');
  win.document = doc;
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  win.__agPulseI18nFactory = () => ({
    language: 'en',
    t: (k) => k,
    rateNote: () => '',
    countdown: () => '—',
    elapsed: () => '—',
    resetDate: () => '—',
    errorMessage: () => '',
    connectPreferences: () => ({ ready: Promise.resolve(), error: false, pending: false, sync() {}, choose: async () => {}, toggle: async () => {}, dispose() {} }),
  });
  win.__agPulseThemeFactory = () => ({
    shadowCss: () => '',
    attach: () => ({ update() {}, setHostTheme() {}, dispose() {} }),
  });
  win.__agPulseSurface = {
    findComposer: () => ({ editor, model: modelBtn, row: actions, branch: left, box: composer, kind: 'main' }),
    conversationId: () => '11111111-1111-1111-1111-111111111111',
    nativeReserve: () => 0,
    setMarkup: () => {},
  };
  win.agPulseHost = {
    getPreferences: async () => ({ language: 'en', revision: 1 }),
    setPreferences: async (x) => x,
    async loadUsageUi() {
      loadUsageCalls++;
      win.__agPulseUsageFactory = () => {
        factoryCalls++;
        return {
          get isOpen() { return modalOpen; },
          open(data) { modalOpen = true; opened.push(data); },
          update() {},
          close() { modalOpen = false; },
          restoreModal() {},
          syncGuideDismissed() {},
          syncPreferences() {},
          dispose() {},
        };
      };
      return { ok: true };
    },
    async getMetrics(req) {
      return {
        connection: 'live',
        error: null,
        serverTime: '2026-11-27T00:00:00Z',
        groups: [],
        speed: null,
        usageTotals: { todayTokens: 50, monthTokens: 100 },
        ...(req?.includeUsage ? { usage: fullUsage } : {}),
      };
    },
  };

  t.after(() => win.__agPulseDispose?.());
  const { exports } = loadCjsInSandbox(widgetCode, 'inline-widget.js', {
    window: win,
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    setTimeout: (fn, ms, ...args) => { const id = setTimeout(fn, ms, ...args); id?.unref?.(); return id; },
    setInterval: (fn, ms, ...args) => { const id = setInterval(fn, ms, ...args); id?.unref?.(); return id; },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible', opacity: '1', marginLeft: '0', marginRight: '0', paddingLeft: '0', paddingRight: '0', columnGap: '0', gap: '0' }),
    HTMLElement: class {},
  });
  exports.default();
  await new Promise((r) => setTimeout(r, 25));

  // Mounted without calling loadUsageUi or instantiating usage dashboard
  assert.equal(loadUsageCalls, 0);
  assert.equal(factoryCalls, 0);

  // Opening usage calls loadUsageUi once and lazily creates the dashboard
  assert.equal(win.__agPulseOpenUsage(), true);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(loadUsageCalls, 1);
  assert.equal(factoryCalls, 1);
  assert.equal(opened.length, 1);
  assert.equal(opened[0], fullUsage);

  // Second open reuses lazy instance without calling loadUsageUi or factory again
  assert.equal(win.__agPulseOpenUsage(), true);
  assert.equal(loadUsageCalls, 1);
  assert.equal(factoryCalls, 1);
  assert.equal(opened.length, 2);
});

test('theme/index.ts shares one document MutationObserver, timer, and matchMedia across multiple attach() targets', async (t) => {
  const themeCode = await bundleTsModule(t, 'src/ui/theme/index.ts', 'cjs');
  if (!themeCode) return;

  const doc = createFakeEventTarget('document');
  doc.documentElement = createFakeEventTarget('html');
  doc.body = createFakeEventTarget('body');
  doc.head = createFakeEventTarget('head');
  doc.hidden = false;

  const targetA = doc.documentElement;
  targetA.ownerDocument = doc;
  const targetB = createFakeEventTarget('div');
  targetB.ownerDocument = doc;
  targetB.parentElement = doc.body;

  let moCreated = 0;
  let moActive = 0;
  let intervalsCreated = 0;
  let intervalsActive = 0;
  let mediaCreated = 0;
  let mediaListeners = 0;
  class CountingMO {
    constructor() { moCreated++; moActive++; }
    observe() {}
    takeRecords() { return []; }
    disconnect() { moActive--; }
  }
  const win = createFakeEventTarget('window');
  win.document = doc;
  win.matchMedia = () => {
    mediaCreated++;
    return {
      matches: true,
      addEventListener() { mediaListeners++; },
      removeEventListener() { mediaListeners--; },
    };
  };

  const { exports } = loadCjsInSandbox(themeCode, 'theme.js', {
    window: win,
    document: doc,
    MutationObserver: CountingMO,
    getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '', colorScheme: 'dark', fontFamily: '' }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setInterval: () => { intervalsCreated++; intervalsActive++; return intervalsCreated; },
    clearInterval: () => { intervalsActive--; },
  });

  const theme = exports.default();
  const a = theme.attach(targetA);
  const b = theme.attach(targetB, { embedded: true });

  // Both attachments share a single document hub
  assert.equal(moCreated, 1);
  assert.equal(moActive, 1);
  assert.equal(intervalsCreated, 1);
  assert.equal(intervalsActive, 1);
  assert.equal(mediaCreated, 1);
  assert.equal(mediaListeners, 1);
  assert.equal(doc.listenerCount('visibilitychange'), 1);

  // Disposing first keeps hub active
  a.dispose();
  assert.equal(moActive, 1);
  assert.equal(intervalsActive, 1);
  assert.equal(mediaListeners, 1);

  // Disposing last tears down hub completely
  b.dispose();
  assert.equal(moActive, 0);
  assert.equal(intervalsActive, 0);
  assert.equal(mediaListeners, 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);
});

test('UsageDayIndex caches per-day costs and heatmap delegates events + cleans up view pointerdown on dispose', async (t) => {
  const aggCode = await bundleTsModule(t, 'src/ui/usage-modal/aggregator.ts', 'cjs');
  const heatCode = await bundleTsModule(t, 'src/ui/usage-modal/heatmap.ts', 'cjs');
  if (!aggCode || !heatCode) return;

  const { exports: aggMod } = loadCjsInSandbox(aggCode, 'aggregator.js', {});
  const idx = new aggMod.UsageDayIndex();
  const snapshot = {
    today: '2026-11-27',
    firstDate: '2026-11-26',
    days: [
      {
        date: '2026-11-26',
        models: { 'claude-sonnet-4-6': { total: 1000, requests: 2, uncached: 500, cacheRead: 300, cacheWrite: 0, output: 200 } },
        users: {},
        hours: Array(24).fill(0),
        legacyTokens: 0,
      },
      {
        date: '2026-11-27',
        models: { 'claude-sonnet-4-6': { total: 2000, requests: 4, uncached: 1000, cacheRead: 600, cacheWrite: 0, output: 400 } },
        users: {},
        hours: Array(24).fill(0),
        legacyTokens: 0,
      },
    ],
  };
  idx.rebuild(snapshot);
  const c1 = idx.getDayCost('2026-11-27', {});
  const c2 = idx.getDayCost('2026-11-27', {});
  assert.ok(c1 && c1 === c2, 'Expected identical cached DayCostEntry object reference');
  const c3 = idx.getDayCost('2026-11-27', { 'Claude Sonnet 4.6': { input: 99, cacheRead: 1, cacheWrite: 1, output: 99 } });
  assert.ok(c3 && c3 !== c1 && c3.costUsd > c1.costUsd, 'Expected cache invalidation when customModelPrices changes');

  // Verify heatmap uses container delegation (0 per-cell listeners) and detaches view pointerdown on dispose
  const doc = createFakeEventTarget('document');
  let cellListenersAdded = 0;
  doc.createElement = (tag) => {
    const el = createFakeEventTarget(tag);
    if (tag === 'button') {
      const origAdd = el.addEventListener.bind(el);
      el.addEventListener = (...args) => {
        cellListenersAdded++;
        return origAdd(...args);
      };
    }
    return el;
  };
  doc.createDocumentFragment = () => createFakeEventTarget('fragment');
  doc.createTextNode = (txt) => ({ nodeType: 3, textContent: txt });

  const view = createFakeEventTarget('shadow');
  const page = createFakeEventTarget('div');
  const dialog = createFakeEventTarget('dialog');
  const heatEl = createFakeEventTarget('div');
  const els = new Map([
    ['heat', heatEl],
    ['months', createFakeEventTarget('div')],
    ['weekdays', createFakeEventTarget('div')],
    ['year', createFakeEventTarget('button')],
    ['year-menu', createFakeEventTarget('div')],
    ['selection-models', createFakeEventTarget('div')],
  ]);
  const win = createFakeEventTarget('window');
  const { exports: heatMod } = loadCjsInSandbox(heatCode, 'heatmap.js', { window: win, document: doc });
  const shownTips = [];
  const tooltipStub = {
    show(bucket, target) { shownTips.push({ bucket, target }); },
    showNodes() {},
    hide() {},
    highlightItem() {},
    invalidateHighlightCache() {},
    bindBucket() { throw new Error('heatmap should delegate instead of calling bindBucket per cell'); },
  };
  const state = {
    value: snapshot,
    year: '2026',
    heatMode: 'day',
    heatMetric: 'cost',
    selected: null,
    anchor: '2026-11-27',
    customModelPrices: {},
  };
  const ctx = {
    $: (id) => els.get(id) || null,
    text: () => {},
    w: (_cn, en) => en,
    zh: () => false,
    full: (n) => String(n),
    compactNum: (n) => String(n),
    formatMoney: (n) => `$${Number(n).toFixed(2)}`,
    state,
    view,
    page,
    dialog,
    options: { root: { host: dialog }, setMarkup: () => {} },
  };
  const heatmap = heatMod.createHeatmapController(
    ctx,
    idx,
    tooltipStub,
    () => ({ dimension: 'model', modelViewMode: 'simple', disabledModels: new Set(), disabledUsers: new Set() }),
    { modelColor: () => '#5b8ff9', sync: () => {} },
  );
  assert.equal(view.listenerCount('pointerdown'), 1);

  cellListenersAdded = 0;
  heatmap.renderHeat();
  // Year menu buttons (1 year) may bind click, but 371 heatmap cells must bind 0 listeners!
  const heatCellButtons = heatEl.children;
  assert.ok(heatCellButtons.length >= 365, `Expected full year of cells, got ${heatCellButtons.length}`);
  assert.equal(
    heatCellButtons.reduce((sum, btn) => sum + btn.allListeners().length, 0),
    0,
    'Heatmap day cells must have 0 per-button event listeners',
  );

  // Delegated click selects the cell's bucket
  const activeBtn = heatCellButtons.find((b) => b.dataset.from === '2026-11-27');
  assert.ok(activeBtn);
  activeBtn.closest = (sel) => (sel.includes('data-heat-idx') ? activeBtn : null);
  heatEl.dispatchEvent({ type: 'click', target: activeBtn });
  assert.equal(state.selected?.from, '2026-11-27');
  assert.equal(state.selected?.total, 2000);

  // Delegated pointerover shows tooltip
  heatEl.dispatchEvent({ type: 'pointerover', target: activeBtn });
  assert.equal(shownTips.length, 1);
  assert.equal(shownTips[0].bucket.from, '2026-11-27');

  // dispose() removes view pointerdown, window resize, page scroll, and #heat delegated listeners
  heatmap.dispose();
  assert.equal(view.listenerCount('pointerdown'), 0);
  assert.equal(win.listenerCount('resize'), 0);
  assert.equal(page.listenerCount('scroll'), 0);
  assert.equal(heatEl.listenerCount('click'), 0);
});

test('panel-webview subagent sources avoid raw innerHTML and inline HTML event handlers; i18n reverse lookup matches parity', async (t) => {
  const [subHelpersSrc, subTreeSrc, panelHtml] = await Promise.all([
    readFile(resolve(ROOT, 'src/ui/panel-webview/subagent-helpers.ts'), 'utf8'),
    readFile(resolve(ROOT, 'src/ui/panel-webview/subagent-tree.ts'), 'utf8'),
    readFile(resolve(ROOT, 'sidecars/panel/index.html'), 'utf8'),
  ]);
  assert.doesNotMatch(subHelpersSrc, /\.innerHTML\s*=/);
  assert.doesNotMatch(subTreeSrc, /\.innerHTML\s*=/);
  assert.doesNotMatch(panelHtml, /\bonerror\s*=/i);

  const i18nCode = await bundleTsModule(t, 'src/ui/i18n/index.ts', 'cjs');
  if (!i18nCode) return;
  const { exports } = loadCjsInSandbox(i18nCode, 'i18n.js', {});
  const zh = exports.default('zh-CN');
  const en = exports.default('en');
  assert.equal(zh.errorMessage('Waiting to reconnect'), '等待控件重新连接');
  assert.equal(en.errorMessage('请先打开 Antigravity'), 'Open Antigravity to connect.');
  assert.equal(en.errorMessage('Antigravity 接口 GetUserStatus 返回 503'), 'Antigravity GetUserStatus returned HTTP 503.');
  assert.equal(en.errorMessage('未知错误'), 'Statistics are temporarily unavailable.');
});
