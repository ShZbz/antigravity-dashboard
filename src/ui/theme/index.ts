// Shared theme controller for the injected Shadow DOM and the SDK side panel.
import type { HostThemeConfig } from '../../contracts/ipc.ts';
import { normalizeHostTheme, type RgbTuple } from '../../shared/color.ts';
import { createCssColorResolver, rgbKey } from './color-parser.ts';
import {
  PALETTES,
  css,
  explicitTheme,
  shadowCss,
  type PaletteKey,
  type ThemeMode,
  type ThemeStyle,
} from './palettes.ts';
import { deriveSurfacePalette, sanitizeFontFamily } from './surface-palette.ts';

export type { ThemeMode, ThemeStyle } from './palettes.ts';

export interface AttachThemeOptions {
  embedded?: boolean;
  style?: ThemeStyle;
}

export interface AgPulseThemeAttachment {
  update: () => ThemeMode | undefined;
  setHostTheme: (value: unknown) => ThemeMode | undefined;
  setStyle: (style: ThemeStyle) => ThemeMode | undefined;
  setBatch?: (next: { hostTheme?: unknown; style?: ThemeStyle }) => ThemeMode | undefined;
  dispose: () => void;
}

export interface AgPulseThemeController {
  css: (selector: string) => string;
  shadowCss: () => string;
  attach: (target: HTMLElement, options?: AttachThemeOptions) => AgPulseThemeAttachment;
  normalizeHostTheme: (value: unknown) => HostThemeConfig;
}

const FALLBACK_POLL_MS = 4000;
const WATCHED_STYLE_PROPS = [
  '--background',
  '--color-background',
  '--popover',
  '--card',
  '--color-card',
  '--foreground',
  '--color-foreground',
  '--primary',
  '--color-primary',
  '--font-sans',
  '--vscode-font-family',
  '--font-family-sans',
  'font-family',
  'background',
  'background-color',
  'color-scheme',
] as const;

const ROOT_SIG_PROPS = [
  '--background',
  '--color-background',
  '--popover',
  '--card',
  '--color-card',
  '--foreground',
  '--color-foreground',
  '--primary',
  '--color-primary',
  '--font-sans',
  '--vscode-font-family',
  '--font-family-sans',
] as const;

const WATCHED_THEME_ATTRS = [
  'class',
  'style',
  'data-theme',
  'data-color-mode',
  'data-theme-mode',
  'data-vscode-theme-kind',
];

function readWatchedInlineStyle(el: HTMLElement): string {
  const style = el.style;
  let out = '';
  for (let i = 0; i < WATCHED_STYLE_PROPS.length; i++) {
    out += `${style.getPropertyValue(WATCHED_STYLE_PROPS[i])}\0`;
  }
  return out;
}

interface SharedDocStyles {
  root: CSSStyleDeclaration;
  body: CSSStyleDeclaration | null;
  declared: ThemeMode | null;
  rootThemeSig: string;
  hasValidRootBg: boolean;
}

interface ThemeSubscriber {
  onDocMutations: (records: MutationRecord[]) => void;
  onImmediateUpdate: (shared: SharedDocStyles) => void;
  onHidden: () => void;
}

interface DocumentThemeHub {
  readonly mediaMatches: boolean;
  rgb: (color: string | undefined) => RgbTuple | null;
  getComputedStyle: (el: Element) => CSSStyleDeclaration;
  readDocStyles: () => SharedDocStyles;
  takeDocRecords: () => void;
  schedule: (sub: ThemeSubscriber) => void;
  cancel: (sub: ThemeSubscriber) => void;
  subscribe: (sub: ThemeSubscriber) => void;
  unsubscribe: (sub: ThemeSubscriber) => void;
}

function createDocumentThemeHub(doc: Document): DocumentThemeHub {
  const matchMediaFn =
    doc.defaultView?.matchMedia?.bind(doc.defaultView) ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia.bind(window)
      : null);
  const media = matchMediaFn
    ? matchMediaFn('(prefers-color-scheme: dark)')
    : ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as MediaQueryList);
  const rgb = createCssColorResolver(doc);
  const subscribers = new Set<ThemeSubscriber>();
  const pendingSubs = new Set<ThemeSubscriber>();
  let docObserver: MutationObserver | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let scheduledRaf: number | null = null;
  let scheduledMicrotask = false;
  let active = false;

  const readElementStyle = (el: Element): CSSStyleDeclaration =>
    doc.defaultView?.getComputedStyle ? doc.defaultView.getComputedStyle(el) : getComputedStyle(el);

  const computeRootThemeSig = (
    root: CSSStyleDeclaration,
    body: CSSStyleDeclaration | null,
    declared: ThemeMode | null,
    mediaMatches: boolean,
  ): string => {
    let sig = `${declared ?? ''}\0${mediaMatches ? '1' : '0'}\0${root.colorScheme || ''}\0${root.backgroundColor || ''}\0${root.fontFamily || ''}`;
    for (let i = 0; i < ROOT_SIG_PROPS.length; i++) {
      sig += `\0${root.getPropertyValue(ROOT_SIG_PROPS[i]).trim()}`;
    }
    if (body) {
      sig += `\x001\x00${body.backgroundColor || ''}\x00${body.fontFamily || ''}`;
      for (let i = 0; i < ROOT_SIG_PROPS.length; i++) {
        sig += `\x00${body.getPropertyValue(ROOT_SIG_PROPS[i]).trim()}`;
      }
    } else {
      sig += '\x000';
    }
    return sig;
  };

  const readDocStyles = (): SharedDocStyles => {
    const rootEl = doc.documentElement;
    const bodyEl = doc.body;
    const root = readElementStyle(rootEl);
    const body = bodyEl ? readElementStyle(bodyEl) : null;
    const declared = explicitTheme(bodyEl) || explicitTheme(rootEl);
    const rootBgRaw = root.getPropertyValue('--background').trim();
    const hasValidRootBg = Boolean(rootBgRaw && (rgb(rootBgRaw) || rgb(`hsl(${rootBgRaw})`)));
    return {
      root,
      body,
      declared,
      rootThemeSig: computeRootThemeSig(root, body, declared, media.matches),
      hasValidRootBg,
    };
  };

  const cancelScheduledFrame = (): void => {
    if (scheduledRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scheduledRaf);
    }
    scheduledRaf = null;
    scheduledMicrotask = false;
  };

  const flushScheduled = (): void => {
    if (!active || pendingSubs.size === 0) {
      pendingSubs.clear();
      return;
    }
    const toRun = [...pendingSubs];
    pendingSubs.clear();
    const shared = readDocStyles();
    for (const sub of toRun) {
      if (subscribers.has(sub)) sub.onImmediateUpdate(shared);
    }
  };

  const schedule = (sub: ThemeSubscriber): void => {
    if (!active || !subscribers.has(sub)) return;
    pendingSubs.add(sub);
    if (scheduledRaf !== null || scheduledMicrotask) return;
    if (typeof requestAnimationFrame === 'function' && !doc.hidden) {
      scheduledRaf = requestAnimationFrame(() => {
        scheduledRaf = null;
        flushScheduled();
      });
    } else {
      scheduledMicrotask = true;
      queueMicrotask(() => {
        if (!scheduledMicrotask) return;
        scheduledMicrotask = false;
        flushScheduled();
      });
    }
  };

  const cancel = (sub: ThemeSubscriber): void => {
    pendingSubs.delete(sub);
    if (pendingSubs.size === 0) cancelScheduledFrame();
  };

  const fanOutUpdate = (): void => {
    if (subscribers.size === 0) return;
    cancelScheduledFrame();
    pendingSubs.clear();
    const shared = readDocStyles();
    for (const sub of [...subscribers]) {
      if (subscribers.has(sub)) sub.onImmediateUpdate(shared);
    }
  };
  const onPollTick = (): void => {
    if (!doc.hidden) fanOutUpdate();
  };
  const stopTimer = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  const startTimer = (): void => {
    if (active && !doc.hidden && timer === null) timer = setInterval(onPollTick, FALLBACK_POLL_MS);
  };
  const onVisibilityChange = (): void => {
    if (!active) return;
    if (doc.hidden) {
      stopTimer();
      cancelScheduledFrame();
      pendingSubs.clear();
      for (const sub of [...subscribers]) sub.onHidden();
    } else {
      fanOutUpdate();
      startTimer();
    }
  };

  return {
    get mediaMatches() {
      return media.matches;
    },
    rgb,
    getComputedStyle: readElementStyle,
    readDocStyles,
    takeDocRecords: () => {
      docObserver?.takeRecords();
    },
    schedule,
    cancel,
    subscribe(sub) {
      subscribers.add(sub);
      if (subscribers.size !== 1 || active) return;
      active = true;
      docObserver = new MutationObserver((records) => {
        if (!active || records.length === 0) return;
        for (const s of [...subscribers]) s.onDocMutations(records);
      });
      const attrOpts = { attributes: true, attributeFilter: WATCHED_THEME_ATTRS };
      if (doc.documentElement) docObserver.observe(doc.documentElement, attrOpts);
      if (doc.body) docObserver.observe(doc.body, attrOpts);
      if (doc.head) {
        docObserver.observe(doc.head, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['href', 'media', 'disabled'],
        });
      }
      media.addEventListener('change', fanOutUpdate);
      doc.addEventListener('visibilitychange', onVisibilityChange);
      startTimer();
    },
    unsubscribe(sub) {
      subscribers.delete(sub);
      pendingSubs.delete(sub);
      if (pendingSubs.size === 0) cancelScheduledFrame();
      if (subscribers.size !== 0 || !active) return;
      active = false;
      cancelScheduledFrame();
      pendingSubs.clear();
      docObserver?.disconnect();
      docObserver = null;
      media.removeEventListener('change', fanOutUpdate);
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      stopTimer();
    },
  };
}

const DOCUMENT_HUBS = new WeakMap<Document, DocumentThemeHub>();

function getSharedThemeHub(doc: Document): DocumentThemeHub {
  let hub = DOCUMENT_HUBS.get(doc);
  if (!hub) {
    hub = createDocumentThemeHub(doc);
    DOCUMENT_HUBS.set(doc, hub);
  }
  return hub;
}

export function attachAgPulseTheme(
  target: HTMLElement,
  { embedded = false, style: initialStyle = 'native' }: AttachThemeOptions = {},
): AgPulseThemeAttachment {
  const doc = target.ownerDocument || document;
  const hub = getSharedThemeHub(doc);
  let stopped = false;
  let hostTheme: HostThemeConfig = {};
  let activeStyle: ThemeStyle = initialStyle === 'spectrum' ? 'spectrum' : 'native';
  let lastSignature: string | null = null;
  let lastTheme: ThemeMode | null = null;
  let lastRootThemeSig: string | null = null;
  let lastInputsSig: string | null = null;
  let lastSurfaceValid = false;
  let lastParentElement: Element | null = target.parentElement;
  let ancestorDirty = embedded;
  let lastTargetWatchedStyle = readWatchedInlineStyle(target);
  const rgb = hub.rgb;

  const computeInputsSig = (): string =>
    `${activeStyle}|${hostTheme.mode ?? ''}|${hostTheme.dark?.primary ?? ''}|${hostTheme.dark?.background ?? ''}|${hostTheme.dark?.foregroundOverride ?? ''}|${hostTheme.light?.primary ?? ''}|${hostTheme.light?.background ?? ''}|${hostTheme.light?.foregroundOverride ?? ''}`;

  const fromColor = (color: string): ThemeMode | null => {
    const values = rgb(color);
    return values
      ? 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2] >= 145
        ? 'light'
        : 'dark'
      : null;
  };

  interface ResolvedStyles {
    root: CSSStyleDeclaration;
    body: CSSStyleDeclaration | null;
    parent: CSSStyleDeclaration | null;
    declared: ThemeMode | null;
    ancestorCache: Map<Element, CSSStyleDeclaration>;
  }

  const collectStyles = (shared: SharedDocStyles): ResolvedStyles => {
    const parentEl = embedded ? target.parentElement : null;
    const parent = !parentEl
      ? null
      : parentEl === doc.body
        ? shared.body
        : parentEl === doc.documentElement
          ? shared.root
          : hub.getComputedStyle(parentEl);
    return {
      root: shared.root,
      body: shared.body,
      parent,
      declared: shared.declared,
      ancestorCache: new Map<Element, CSSStyleDeclaration>(),
    };
  };

  const getAncestorStyle = (element: Element, styles: ResolvedStyles): CSSStyleDeclaration => {
    if (element === target.parentElement && styles.parent) return styles.parent;
    if (element === doc.body && styles.body) return styles.body;
    if (element === doc.documentElement) return styles.root;
    let cached = styles.ancestorCache.get(element);
    if (!cached) {
      cached = hub.getComputedStyle(element);
      styles.ancestorCache.set(element, cached);
    }
    return cached;
  };

  const resolve = (styles: ResolvedStyles): ThemeMode => {
    if (styles.declared) return styles.declared;
    const sdk = fromColor(styles.root.getPropertyValue('--background').trim());
    if (sdk) return sdk;
    if (embedded) {
      for (let element = target.parentElement; element; element = element.parentElement) {
        const theme = explicitTheme(element) || fromColor(getAncestorStyle(element, styles).backgroundColor);
        if (theme) return theme;
      }
      const scheme = styles.root.colorScheme;
      if (scheme === 'light' || scheme === 'dark') return scheme;
    }
    if (hostTheme.mode === 'light' || hostTheme.mode === 'dark') return hostTheme.mode;
    return hub.mediaMatches ? 'dark' : 'light';
  };

  const hostColor = (tokens: readonly string[], styles: ResolvedStyles): RgbTuple | null => {
    const ordered = embedded ? [styles.parent, styles.body, styles.root] : [styles.root, styles.body];
    for (const style of ordered) {
      if (!style) continue;
      for (const token of tokens) {
        const value = style.getPropertyValue(token).trim();
        if (!value) continue;
        const color = rgb(value) || rgb(`hsl(${value})`);
        if (color) return color;
      }
    }
    return null;
  };

  const hostFont = (styles: ResolvedStyles): string | null => {
    const ordered = embedded ? [styles.parent, styles.body, styles.root] : [styles.root, styles.body];
    for (const style of ordered) {
      if (!style) continue;
      for (const token of ['--font-sans', '--vscode-font-family', '--font-family-sans']) {
        const candidate = sanitizeFontFamily(style.getPropertyValue(token));
        if (candidate) return candidate;
      }
    }
    return embedded ? sanitizeFontFamily(styles.parent?.fontFamily || styles.body?.fontFamily) : null;
  };

  let ancestorObserver: MutationObserver | null = null;
  let subscriber!: ThemeSubscriber;

  const scheduleUpdate = (): void => {
    if (!stopped) hub.schedule(subscriber);
  };

  const handleAncestorMutations = (records: MutationRecord[]): void => {
    if (stopped || records.length === 0) return;
    ancestorDirty = true;
    scheduleUpdate();
  };

  const reobserveAncestors = (): void => {
    ancestorObserver?.disconnect();
    ancestorObserver = null;
    if (!embedded) return;
    const extraAncestors: Element[] = [];
    for (let element = target.parentElement; element; element = element.parentElement) {
      if (element !== doc.documentElement && element !== doc.body) extraAncestors.push(element);
    }
    if (extraAncestors.length > 0) {
      ancestorObserver = new MutationObserver(handleAncestorMutations);
      for (const element of extraAncestors) {
        ancestorObserver.observe(element, { attributes: true, attributeFilter: WATCHED_THEME_ATTRS });
      }
    }
  };

  const runUpdate = (sharedDocStyles?: SharedDocStyles, force = false): ThemeMode | undefined => {
    if (stopped) return undefined;
    hub.cancel(subscriber);
    const shared = sharedDocStyles ?? hub.readDocStyles();
    const inputsSig = computeInputsSig();
    if (embedded && target.parentElement !== lastParentElement) {
      lastParentElement = target.parentElement;
      ancestorDirty = true;
      reobserveAncestors();
    }
    const sameRoot = lastRootThemeSig !== null && shared.rootThemeSig === lastRootThemeSig;
    const sameInputs = lastInputsSig !== null && inputsSig === lastInputsSig;
    const attrsSynced =
      lastTheme !== null &&
      target.dataset.pulseTheme === lastTheme &&
      target.dataset.pulseStyle === activeStyle;

    if (!force && sameRoot && sameInputs && attrsSynced) {
      if (!embedded) {
        return lastTheme!;
      }
      if (!ancestorDirty && (shared.hasValidRootBg || lastSurfaceValid)) {
        return lastTheme!;
      }
    }

    const styles = collectStyles(shared);
    const theme = resolve(styles);
    let bg = hostColor(['--background', '--color-background'], styles) || rgb(hostTheme[theme]?.background);
    if (!bg && embedded) {
      for (let element = target.parentElement; element; element = element.parentElement) {
        bg = rgb(getAncestorStyle(element, styles).backgroundColor);
        if (bg) break;
      }
    }
    const cardSeed = bg ? hostColor(['--popover', '--card', '--color-card'], styles) : null;
    const fgSeed = bg
      ? hostColor(['--foreground', '--color-foreground'], styles) || rgb(hostTheme[theme]?.foregroundOverride)
      : null;
    const primary = hostColor(['--primary', '--color-primary'], styles) || rgb(hostTheme[theme]?.primary);
    const fontFamily = hostFont(styles);
    const signature = `${activeStyle}|${theme}|${rgbKey(bg)}|${rgbKey(cardSeed)}|${rgbKey(fgSeed)}|${rgbKey(primary)}|${fontFamily ?? ''}`;

    lastRootThemeSig = shared.rootThemeSig;
    lastInputsSig = inputsSig;
    lastTheme = theme;
    lastSurfaceValid = Boolean(bg);
    ancestorDirty = false;

    if (
      signature === lastSignature &&
      target.dataset.pulseTheme === theme &&
      target.dataset.pulseStyle === activeStyle
    ) {
      return theme;
    }
    lastSignature = signature;

    if (target.dataset.pulseTheme !== theme) target.dataset.pulseTheme = theme;
    if (target.dataset.pulseStyle !== activeStyle) target.dataset.pulseStyle = activeStyle;
    const values =
      activeStyle === 'spectrum'
        ? {}
        : deriveSurfacePalette({ theme, bg, cardSeed, foregroundSeed: fgSeed, primary, rgb });

    let wroteStyle = false;
    for (const key of Object.keys(PALETTES[theme]) as PaletteKey[]) {
      const property = `--pulse-${key}`;
      const value = values[key];
      if (value) {
        if (target.style.getPropertyValue(property) !== value) {
          target.style.setProperty(property, value);
          wroteStyle = true;
        }
      } else if (target.style.getPropertyValue(property)) {
        target.style.removeProperty(property);
        wroteStyle = true;
      }
    }
    if (fontFamily) {
      if (target.style.getPropertyValue('--pulse-font') !== fontFamily) {
        target.style.setProperty('--pulse-font', fontFamily);
        wroteStyle = true;
      }
    } else if (target.style.getPropertyValue('--pulse-font')) {
      target.style.removeProperty('--pulse-font');
      wroteStyle = true;
    }
    if (wroteStyle) {
      lastTargetWatchedStyle = readWatchedInlineStyle(target);
      hub.takeDocRecords();
      ancestorObserver?.takeRecords();
    }
    return theme;
  };

  const handleDocMutations = (records: MutationRecord[]): void => {
    if (stopped) return;
    let relevant = false;
    let mayAffectAncestors = false;
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (record.type === 'attributes' && record.attributeName === 'style' && record.target === target) {
        const nextWatched = readWatchedInlineStyle(target);
        if (nextWatched !== lastTargetWatchedStyle) {
          lastTargetWatchedStyle = nextWatched;
          relevant = true;
        }
        continue;
      }
      relevant = true;
      if (record.type !== 'attributes' || record.attributeName !== 'style') {
        mayAffectAncestors = true;
      }
    }
    if (!relevant) return;
    if (embedded && mayAffectAncestors) ancestorDirty = true;
    scheduleUpdate();
  };

  reobserveAncestors();

  subscriber = {
    onDocMutations: handleDocMutations,
    onImmediateUpdate: (shared) => {
      if (!stopped) runUpdate(shared, false);
    },
    onHidden: () => {
      hub.cancel(subscriber);
    },
  };
  hub.subscribe(subscriber);
  runUpdate();
  return {
    update(): ThemeMode | undefined {
      if (embedded) ancestorDirty = true;
      return runUpdate(undefined, true);
    },
    setHostTheme(value: unknown): ThemeMode | undefined {
      hostTheme = normalizeHostTheme(value);
      if (embedded) ancestorDirty = true;
      return runUpdate(undefined, true);
    },
    setStyle(nextStyle: ThemeStyle): ThemeMode | undefined {
      const normalized: ThemeStyle = nextStyle === 'spectrum' ? 'spectrum' : 'native';
      if (normalized === activeStyle && target.dataset.pulseStyle === normalized) {
        return target.dataset.pulseTheme === 'light' ? 'light' : 'dark';
      }
      activeStyle = normalized;
      if (embedded) ancestorDirty = true;
      return runUpdate(undefined, true);
    },
    setBatch(next: { hostTheme?: unknown; style?: ThemeStyle }): ThemeMode | undefined {
      if ('hostTheme' in next) {
        hostTheme = normalizeHostTheme(next.hostTheme);
      }
      if ('style' in next && next.style !== undefined) {
        activeStyle = next.style === 'spectrum' ? 'spectrum' : 'native';
      }
      if (embedded) ancestorDirty = true;
      return runUpdate(undefined, true);
    },
    dispose(): void {
      if (stopped) return;
      stopped = true;
      hub.cancel(subscriber);
      ancestorObserver?.disconnect();
      ancestorObserver = null;
      hub.unsubscribe(subscriber);
    },
  };
}

export default function createAgPulseTheme(): AgPulseThemeController {
  return { css, shadowCss, attach: attachAgPulseTheme, normalizeHostTheme };
}
