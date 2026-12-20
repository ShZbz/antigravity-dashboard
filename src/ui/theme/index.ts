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
  'background',
  'background-color',
  'color-scheme',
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

interface ThemeSubscriber {
  onDocMutations: (records: MutationRecord[]) => void;
  onImmediateUpdate: () => void;
  onHidden: () => void;
}

interface DocumentThemeHub {
  readonly mediaMatches: boolean;
  rgb: (color: string | undefined) => RgbTuple | null;
  takeDocRecords: () => void;
  subscribe: (sub: ThemeSubscriber) => void;
  unsubscribe: (sub: ThemeSubscriber) => void;
}

function createDocumentThemeHub(doc: Document): DocumentThemeHub {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const rgb = createCssColorResolver(doc);
  const subscribers = new Set<ThemeSubscriber>();
  let docObserver: MutationObserver | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let active = false;

  const fanOutUpdate = (): void => {
    for (const sub of [...subscribers]) sub.onImmediateUpdate();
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
    takeDocRecords: () => {
      docObserver?.takeRecords();
    },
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
      if (subscribers.size !== 0 || !active) return;
      active = false;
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
  let lastTargetWatchedStyle = readWatchedInlineStyle(target);
  let scheduledRaf: number | null = null;
  let scheduledMicrotask = false;
  const rgb = hub.rgb;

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
    }

    const collectStyles = (): ResolvedStyles => ({
      root: getComputedStyle(document.documentElement),
      body: document.body ? getComputedStyle(document.body) : null,
      parent: embedded && target.parentElement ? getComputedStyle(target.parentElement) : null,
    });

    const resolve = (styles: ResolvedStyles): ThemeMode => {
      const root = document.documentElement;
      const declared = explicitTheme(document.body) || explicitTheme(root);
      if (declared) return declared;
      const sdk = fromColor(styles.root.getPropertyValue('--background').trim());
      if (sdk) return sdk;
      if (embedded) {
        for (let element = target.parentElement; element; element = element.parentElement) {
          const theme = explicitTheme(element) || fromColor(getComputedStyle(element).backgroundColor);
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

    const cancelScheduled = (): void => {
      if (scheduledRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scheduledRaf);
      }
      scheduledRaf = null;
      scheduledMicrotask = false;
    };

    const update = (): ThemeMode | undefined => {
      if (stopped) return undefined;
      cancelScheduled();
      const styles = collectStyles();
      const theme = resolve(styles);
      let bg = hostColor(['--background', '--color-background'], styles) || rgb(hostTheme[theme]?.background);
      if (!bg && embedded) {
        for (let element = target.parentElement; element; element = element.parentElement) {
          bg = rgb(getComputedStyle(element).backgroundColor);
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

    const scheduleUpdate = (): void => {
      if (stopped || scheduledRaf !== null || scheduledMicrotask) return;
      if (typeof requestAnimationFrame === 'function' && !document.hidden) {
        scheduledRaf = requestAnimationFrame(() => {
          scheduledRaf = null;
          update();
        });
      } else {
        scheduledMicrotask = true;
        queueMicrotask(() => {
          if (!scheduledMicrotask) return;
          scheduledMicrotask = false;
          update();
        });
      }
    };

    const handleMutations = (records: MutationRecord[]): void => {
      if (stopped) return;
      let relevant = false;
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        if (record.type === 'attributes' && record.attributeName === 'style' && record.target === target) {
          const nextWatched = readWatchedInlineStyle(target);
          if (nextWatched !== lastTargetWatchedStyle) {
            lastTargetWatchedStyle = nextWatched;
            relevant = true;
            break;
          }
          continue;
        }
        relevant = true;
        break;
      }
      if (relevant) scheduleUpdate();
    };

    let ancestorObserver: MutationObserver | null = null;
    if (embedded) {
      const extraAncestors: Element[] = [];
      for (let element = target.parentElement; element; element = element.parentElement) {
        if (element !== doc.documentElement && element !== doc.body) extraAncestors.push(element);
      }
      if (extraAncestors.length > 0) {
        ancestorObserver = new MutationObserver(handleMutations);
        for (const element of extraAncestors) {
          ancestorObserver.observe(element, { attributes: true, attributeFilter: WATCHED_THEME_ATTRS });
        }
      }
    }

    const subscriber: ThemeSubscriber = {
      onDocMutations: handleMutations,
      onImmediateUpdate: () => {
        if (!stopped) update();
      },
      onHidden: cancelScheduled,
    };
    hub.subscribe(subscriber);
    update();
    return {
      update,
      setHostTheme(value: unknown): ThemeMode | undefined {
        hostTheme = normalizeHostTheme(value);
        return update();
      },
      setStyle(nextStyle: ThemeStyle): ThemeMode | undefined {
        const normalized: ThemeStyle = nextStyle === 'spectrum' ? 'spectrum' : 'native';
        if (normalized === activeStyle && target.dataset.pulseStyle === normalized) {
          return target.dataset.pulseTheme === 'light' ? 'light' : 'dark';
        }
        activeStyle = normalized;
        return update();
      },
      setBatch(next: { hostTheme?: unknown; style?: ThemeStyle }): ThemeMode | undefined {
        if ('hostTheme' in next) {
          hostTheme = normalizeHostTheme(next.hostTheme);
        }
        if ('style' in next && next.style !== undefined) {
          activeStyle = next.style === 'spectrum' ? 'spectrum' : 'native';
        }
        return update();
      },
      dispose(): void {
        if (stopped) return;
        stopped = true;
        cancelScheduled();
        ancestorObserver?.disconnect();
        ancestorObserver = null;
        hub.unsubscribe(subscriber);
      },
    };
}

export default function createAgPulseTheme(): AgPulseThemeController {
  return { css, shadowCss, attach: attachAgPulseTheme, normalizeHostTheme };
}
