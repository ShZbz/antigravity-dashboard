import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readHostTheme} from '../../../compat/host-theme.mjs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const theme=createRequire(import.meta.url)('../../../compat/theme.cjs')();

test('host theme seeds are normalized and only safe theme colors cross the bridge',()=>{
  assert.deepEqual(theme.normalizeHostTheme({mode:'dark',dark:{primary:'#DA7756',background:'#262624',foregroundOverride:'#CCC',secret:'excluded'},light:{primary:'#07c'},token:'excluded'}),
    {mode:'dark',dark:{primary:'#da7756',background:'#262624',foregroundOverride:'#cccccc'},light:{primary:'#0077cc'}});
  for(const primary of ['var(--secret)','url(https://example.com)', '#ffffff00', '#abc;--bad:red',42,null,'']){
    assert.deepEqual(theme.normalizeHostTheme({mode:'unexpected',dark:{primary},light:{primary}}),{});
    assert.deepEqual(theme.normalizeHostTheme({dark:{background:primary,foregroundOverride:primary}}),{});
  }
  for(const value of [null,undefined,[],false,'bad'])assert.deepEqual(theme.normalizeHostTheme(value),{});
});

test('configuration reader returns only theme settings, reacts to file changes and never writes user config',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ag-theme-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'config.json');
  const values={userSettings:{themeMode:'THEME_MODE_DARK',customThemeSeedsDark:{primary:'#DA7756',background:'#262624'},customThemeSeedsLight:{primary:'#007acc'},apiKey:'must-not-leak'},plugins:{other:'keep'}};
  let writes=0;
  const save=async value=>{writes++;await writeFile(file,JSON.stringify(value));};
  await save(values);
  assert.deepEqual(await readHostTheme({file}),{mode:'dark',dark:{primary:'#da7756',background:'#262624'},light:{primary:'#007acc'}});
  values.userSettings.themeMode='THEME_MODE_LIGHT';values.userSettings.customThemeSeedsLight.primary='#7b3fe4';await save(values);
  assert.deepEqual(await readHostTheme({file}),{mode:'light',dark:{primary:'#da7756',background:'#262624'},light:{primary:'#7b3fe4'}});
  const {readFile}=await import('node:fs/promises');
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),values);assert.equal(writes,2);
  await writeFile(file,'{partial');assert.deepEqual(await readHostTheme({file}),{});
  await writeFile(file,JSON.stringify({userSettings:{themeMode:'THEME_MODE_SYSTEM'}}));
  assert.deepEqual(await readHostTheme({file}),{mode:'system'});
});

test('missing, oversized and unreadable host config safely use the default palette',async()=>{
  assert.deepEqual(await readHostTheme({read:async()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});}}),{});
  assert.deepEqual(await readHostTheme({read:async()=>{throw Object.assign(new Error('denied'),{code:'EACCES'});}}),{});
  assert.deepEqual(await readHostTheme({read:async()=> ' '.repeat(1048577)}),{});
  assert.deepEqual(await readHostTheme({read:async()=> '\uFEFF'+JSON.stringify({userSettings:{customThemeSeedsDark:{primary:'#da7756'}}})}),{dark:{primary:'#da7756'}});
});

function createMockStyle(initial = {}) {
  const props = new Map(Object.entries(initial));
  const writes = [];
  return {
    get colorScheme() { return props.get('color-scheme') || ''; },
    set colorScheme(v) { props.set('color-scheme', v); },
    get backgroundColor() { return props.get('background-color') || ''; },
    set backgroundColor(v) { props.set('background-color', v); },
    get fontFamily() { return props.get('font-family') || ''; },
    set fontFamily(v) { props.set('font-family', v); },
    getPropertyValue(name) { return props.get(name) ?? ''; },
    setProperty(name, value) {
      writes.push({ op: 'set', name, value: String(value) });
      props.set(name, String(value));
    },
    removeProperty(name) {
      writes.push({ op: 'remove', name });
      props.delete(name);
    },
    _props: props,
    _writes: writes,
  };
}

function createMockElement(doc, parentElement = null, computedInit = {}) {
  const attrs = new Map();
  const classes = new Set();
  const style = createMockStyle();
  const computed = createMockStyle(computedInit);
  const el = {
    ownerDocument: doc,
    parentElement,
    dataset: {},
    style,
    _computed: computed,
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    getAttribute(name) {
      if (name === 'data-theme' && el.dataset.theme !== undefined) return el.dataset.theme;
      return attrs.get(name) ?? null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
      if (name === 'data-theme') el.dataset.theme = String(value);
    },
    removeAttribute(name) {
      attrs.delete(name);
      if (name === 'data-theme') delete el.dataset.theme;
    },
  };
  return el;
}

function setupMockThemeEnv(t, { rootComputed = {}, bodyComputed = {}, prefersDark = true } = {}) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };

  const observers = new Set();
  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Map();
      this.connected = false;
    }
    observe(target, options = {}) {
      this.targets.set(target, options);
      this.connected = true;
      observers.add(this);
    }
    disconnect() {
      this.targets.clear();
      this.connected = false;
      observers.delete(this);
    }
    takeRecords() {
      return [];
    }
  }

  let nextTimerId = 1;
  const intervals = new Map();
  let nextRafId = 1;
  const rafCallbacks = new Map();
  let rafScheduledCount = 0;

  const computedCounts = new Map();
  const mockGetComputedStyle = (el) => {
    computedCounts.set(el, (computedCounts.get(el) || 0) + 1);
    return el._computed;
  };

  const mediaListeners = new Set();
  const media = {
    matches: prefersDark,
    addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn); },
  };

  const visibilityListeners = new Set();
  const doc = {
    hidden: false,
    defaultView: null,
    documentElement: null,
    body: null,
    head: null,
    addEventListener(type, fn) { if (type === 'visibilitychange') visibilityListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'visibilitychange') visibilityListeners.delete(fn); },
    createElement() { return { getContext: () => null }; },
  };
  const win = {
    matchMedia: () => media,
    getComputedStyle: mockGetComputedStyle,
  };
  doc.defaultView = win;
  doc.documentElement = createMockElement(doc, null, rootComputed);
  doc.body = createMockElement(doc, doc.documentElement, bodyComputed);
  doc.head = createMockElement(doc, doc.documentElement, {});

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.getComputedStyle = mockGetComputedStyle;
  globalThis.MutationObserver = MockMutationObserver;
  globalThis.requestAnimationFrame = (cb) => {
    rafScheduledCount++;
    const id = nextRafId++;
    rafCallbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafCallbacks.delete(id);
  };
  globalThis.setInterval = (cb, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { cb, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };

  const disposables = [];
  t.after(() => {
    for (const d of disposables.splice(0)) d.dispose();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });

  return {
    doc,
    attach(target, options) {
      const handle = theme.attach(target, options);
      disposables.push(handle);
      return handle;
    },
    createElement(parent, computedInit) {
      return createMockElement(doc, parent, computedInit);
    },
    countOf(el) {
      return computedCounts.get(el) || 0;
    },
    resetCounts() {
      computedCounts.clear();
      rafScheduledCount = 0;
    },
    get rafScheduledCount() {
      return rafScheduledCount;
    },
    tickFallback() {
      for (const { cb } of [...intervals.values()]) cb();
    },
    flushRaf() {
      const pending = [...rafCallbacks.values()];
      rafCallbacks.clear();
      for (const cb of pending) cb(0);
      return pending.length;
    },
    emitMutation(target, attributeName = 'style', type = 'attributes') {
      const record = { type, target, attributeName };
      for (const obs of [...observers]) {
        const opts = obs.targets.get(target);
        if (!opts) continue;
        if (type === 'attributes') {
          if (!opts.attributes) continue;
          if (opts.attributeFilter && !opts.attributeFilter.includes(attributeName)) continue;
        }
        obs.callback([record], obs);
      }
    },
  };
}

test('DocumentThemeHub shares a single root/body getComputedStyle snapshot per fallback tick across multiple subscribers', (t) => {
  const env = setupMockThemeEnv(t, {
    rootComputed: { '--background': '#18191b', '--primary': '#85a8ff' },
    bodyComputed: { 'background-color': 'rgb(24, 25, 27)' },
  });

  const ancestorA = env.createElement(env.doc.body, { 'background-color': 'rgb(30, 32, 36)' });
  const ancestorB = env.createElement(env.doc.body, { 'background-color': 'rgb(28, 30, 34)' });
  const targetA = env.createElement(ancestorA);
  const targetB = env.createElement(ancestorB);

  env.attach(targetA, { embedded: true });
  env.attach(targetB, { embedded: true });
  assert.equal(targetA.dataset.pulseTheme, 'dark');
  assert.equal(targetB.dataset.pulseTheme, 'dark');

  // Idle fallback tick: root & body styles are read once total, and ancestors are skipped.
  env.resetCounts();
  env.tickFallback();
  assert.equal(env.countOf(env.doc.documentElement), 1);
  assert.equal(env.countOf(env.doc.body), 1);
  assert.equal(env.countOf(ancestorA), 0);
  assert.equal(env.countOf(ancestorB), 0);

  // Root theme change on fallback tick: still only 1 documentElement/body read shared by both subscribers.
  env.doc.documentElement._computed._props.set('--background', '#f5f7fa');
  env.resetCounts();
  env.tickFallback();
  assert.equal(env.countOf(env.doc.documentElement), 1);
  assert.equal(env.countOf(env.doc.body), 1);
  assert.equal(targetA.dataset.pulseTheme, 'light');
  assert.equal(targetB.dataset.pulseTheme, 'light');
});

test('embedded subscriber updates immediately when an ancestor mutation sets ancestorDirty even with root unchanged', (t) => {
  const env = setupMockThemeEnv(t, {
    rootComputed: {},
    bodyComputed: { 'background-color': 'transparent' },
    prefersDark: true,
  });

  const composer = env.createElement(env.doc.body, { 'background-color': 'rgb(245, 246, 248)' });
  const widget = env.createElement(composer);

  env.attach(widget, { embedded: true });
  assert.equal(widget.dataset.pulseTheme, 'light');
  assert.equal(widget.style.getPropertyValue('--pulse-background'), 'rgb(245 246 248)');

  // Steady-state fallback tick skips ancestor traversal while cached surface is valid.
  env.resetCounts();
  env.tickFallback();
  assert.equal(env.countOf(env.doc.documentElement), 1);
  assert.equal(env.countOf(composer), 0);

  // Localized ancestor transition (root & body untouched) must still react immediately via ancestorObserver.
  composer._computed._props.set('background-color', 'rgb(24, 26, 30)');
  env.resetCounts();
  env.emitMutation(composer, 'style');
  assert.equal(env.flushRaf(), 1);
  assert.equal(widget.dataset.pulseTheme, 'dark');
  assert.equal(widget.style.getPropertyValue('--pulse-background'), 'rgb(24 26 30)');
  assert.equal(env.countOf(composer), 1);

  // Subsequent idle fallback tick skips ancestor traversal again after ancestorDirty resets.
  env.resetCounts();
  env.tickFallback();
  assert.equal(env.countOf(composer), 0);
});

test('non-theme style mutations do not trigger redundant theme recalculation or ancestor traversal', (t) => {
  // 1) Target === documentElement (panel webview pattern): non-watched inline CSS vars schedule zero work.
  const panelEnv = setupMockThemeEnv(t, {
    rootComputed: { '--background': '#18191b' },
    bodyComputed: { 'background-color': 'rgb(24, 25, 27)' },
  });
  panelEnv.attach(panelEnv.doc.documentElement, { embedded: false });
  panelEnv.resetCounts();
  panelEnv.doc.documentElement.style._writes.length = 0;

  panelEnv.doc.documentElement.style.setProperty('--pulse-sidebar-font-scale', '1.25');
  panelEnv.emitMutation(panelEnv.doc.documentElement, 'style');
  assert.equal(panelEnv.rafScheduledCount, 0);
  assert.equal(panelEnv.flushRaf(), 0);
  assert.equal(panelEnv.countOf(panelEnv.doc.documentElement), 0);

  // 2) Embedded subscriber: unrelated root style mutation keeps ancestorDirty=false and avoids ancestor/DOM work.
  const hostEnv = setupMockThemeEnv(t, {
    rootComputed: { '--background': '#18191b' },
    bodyComputed: { 'background-color': 'rgb(24, 25, 27)' },
  });
  const container = hostEnv.createElement(hostEnv.doc.body, { 'background-color': 'rgb(30, 32, 36)' });
  const target = hostEnv.createElement(container);
  hostEnv.attach(target, { embedded: true });
  hostEnv.resetCounts();
  target.style._writes.length = 0;

  hostEnv.doc.documentElement.style.setProperty('--unrelated-host-layout-var', '42px');
  hostEnv.emitMutation(hostEnv.doc.documentElement, 'style');
  hostEnv.flushRaf();
  assert.equal(hostEnv.countOf(container), 0);
  assert.equal(target.style._writes.length, 0);
});
