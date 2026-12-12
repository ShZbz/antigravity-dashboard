import {
  buildDensityMotion,
  computeDensityBounds,
  DENSITY_INTERACTIVE_SELECTOR,
  snapshotDensityPieces,
  type ActiveDensityMotion,
  type DensitySnapshot,
} from './density-animate.ts';
import type { ComposerMatch, WidgetLanguage } from './types.ts';

interface DensityProbe {
  key: string;
  width: number;
}

export interface DensityFitContext {
  node: HTMLElement;
  root: ShadowRoot;
  composer: ComposerMatch;
  language: WidgetLanguage;
  lastConversation: string | null;
  isUsageOpen: boolean;
  force?: boolean;
  reserveNativeSpace: () => void;
  nativeComfortable: () => boolean;
  hide: () => void;
  position: () => void;
  updateGuide: () => void;
}

const COLLISION_SELECTOR = `${DENSITY_INTERACTIVE_SELECTOR},[contenteditable="true"]`;

function canFitRibbon(
  node: HTMLElement,
  bar: HTMLElement,
  composer: ComposerMatch,
  nativeComfortable: () => boolean,
): boolean {
  const rect = node.getBoundingClientRect();
  const row = composer.row.getBoundingClientRect();
  const intersects = (other: DOMRect): boolean =>
    Math.min(rect.right, other.right) - Math.max(rect.left, other.left) > 1 &&
    Math.min(rect.bottom, other.bottom) - Math.max(rect.top, other.top) > 1;
  if (
    bar.scrollWidth > bar.clientWidth + 2 ||
    rect.width <= 0 ||
    rect.left < -1 ||
    rect.right > innerWidth + 1 ||
    rect.top < -1 ||
    rect.bottom > innerHeight + 1 ||
    rect.left < row.left - 1 ||
    rect.right > row.right + 1
  ) {
    return false;
  }
  if (!nativeComfortable()) return false;
  if (composer.kind === 'subagent' && composer.anchor && intersects(composer.anchor.getBoundingClientRect())) {
    return false;
  }

  // 1. Check local composer siblings/controls only (never scan all messages in document).
  const localScope = composer.box ?? composer.row.parentElement ?? composer.row;
  for (const control of localScope.querySelectorAll(COLLISION_SELECTOR)) {
    if (control === node || node.contains(control)) continue;
    const other = control.getBoundingClientRect();
    if (other.width <= 0 || other.height <= 0 || !intersects(other)) continue;
    if (control.closest('[hidden],[inert]') || getComputedStyle(control).visibility === 'hidden') {
      continue;
    }
    return false;
  }

  // 2. O(1) hit-test for external floating controls actually painted on top of our ribbon
  // (e.g. jump-to-bottom button), ignoring clipped/scrolled links behind the fixed composer.
  if (typeof document.elementFromPoint === 'function') {
    const midX = (rect.left + rect.right) / 2;
    const midY = (rect.top + rect.bottom) / 2;
    const xL = Math.min(midX, rect.left + 1);
    const xR = Math.max(midX, rect.right - 1);
    const yT = Math.min(midY, rect.top + 1);
    const yB = Math.max(midY, rect.bottom - 1);
    const points: readonly (readonly [number, number])[] = [
      [midX, midY],
      [xL, yT],
      [xR, yT],
      [xL, yB],
      [xR, yB],
      [midX, yT],
      [midX, yB],
      [xL, midY],
      [xR, midY],
    ];
    for (let i = 0; i < points.length; i++) {
      const hit = document.elementFromPoint(points[i][0], points[i][1]);
      if (!hit || hit === node || node.contains(hit)) continue;
      const control = hit.closest(COLLISION_SELECTOR);
      if (
        control &&
        control !== node &&
        !node.contains(control) &&
        !control.closest('[hidden],[inert]') &&
        getComputedStyle(control).visibility !== 'hidden'
      ) {
        return false;
      }
    }
  }
  return true;
}

export class DensityMotionController {
  private readonly media: MediaQueryList;
  private frame: DensitySnapshot | null = null;
  private motion: ActiveDensityMotion | null = null;
  private probe: DensityProbe | null = null;
  private lastFitSig: string | null = null;
  private lastFitRow: HTMLElement | null = null;
  private lastFitBranch: HTMLElement | null = null;
  private readonly onMediaChange = (): void => {
    this.stop();
  };

  constructor() {
    this.media = matchMedia('(prefers-reduced-motion: reduce)');
    this.media.addEventListener('change', this.onMediaChange);
  }

  stop(node?: HTMLElement | null): void {
    const active = this.motion;
    this.motion = null;
    if (!active) return;
    for (const animation of active.animations) {
      animation.cancel();
    }
    active.stage.remove();
    if (node) {
      delete node.dataset.motion;
    }
  }

  reset(node?: HTMLElement | null): void {
    this.stop(node);
    this.frame = null;
    this.probe = null;
    this.lastFitSig = null;
    this.lastFitRow = null;
    this.lastFitBranch = null;
  }

  dispose(node?: HTMLElement | null): void {
    this.media.removeEventListener('change', this.onMediaChange);
    this.reset(node);
  }

  private clip(node: HTMLElement, next: DensitySnapshot, composer: ComposerMatch): void {
    if (!this.motion) return;
    const limits = computeDensityBounds(next, composer);
    if (!limits) {
      this.stop(node);
      return;
    }
    // The ribbon follows its parent 1:1 while dragging. Keep its existing
    // compositor animation and clock; only crop to current safe host bounds.
    const stage = this.motion.stage;
    const r = stage.getBoundingClientRect();
    stage.style.clipPath = `inset(0px ${Math.max(0, r.right - limits.right)}px 0px ${Math.max(0, limits.left - r.left)}px)`;
  }

  fit(ctx: DensityFitContext): void {
    const { node, root, composer } = ctx;
    if (!node.isConnected) return;
    // A modal owns input while open. Composer collision scans behind its
    // backdrop cannot improve its layout and can hide its hosting strip.
    if (ctx.isUsageOpen) {
      this.stop(node);
      return;
    }
    if (node.classList.contains('cards-all-hidden')) {
      this.stop(node);
      this.probe = null;
      this.frame = null;
      this.lastFitSig = null;
      if (node.dataset.layout !== 'hidden') {
        node.dataset.layout = 'hidden';
      }
      node.inert = false;
      ctx.hide();
      ctx.updateGuide();
      return;
    }
    const bar = root.querySelector('.bar') as HTMLElement | null;
    if (!bar) return;
    const chipNodes = root.querySelectorAll<HTMLElement>('.bar .chip');
    let chipMask = '';
    for (let i = 0; i < chipNodes.length; i++) {
      chipMask += chipNodes[i].hidden ? '0' : '1';
    }
    const fitSig = `${innerWidth}x${innerHeight}|${composer.row.clientWidth}x${composer.row.clientHeight}|${composer.branch.offsetWidth}x${composer.branch.offsetHeight}|${node.offsetWidth}|${bar.scrollWidth}x${bar.clientWidth}|${ctx.language.language}|${ctx.lastConversation ?? ''}|${chipMask}|${bar.textContent ?? ''}|${node.dataset.density ?? ''}|${node.className}`;
    if (
      ctx.force === false &&
      !this.motion &&
      node.dataset.layout === 'ready' &&
      this.lastFitRow === composer.row &&
      this.lastFitBranch === composer.branch &&
      this.lastFitSig === fitSig
    ) {
      return;
    }
    ctx.reserveNativeSpace();
    const oldDensity = node.dataset.density;
    const oldReady = node.dataset.layout === 'ready';
    let previous = this.frame;
    if (['compact', 'narrow', 'context-only'].some((c) => node.classList.contains(c))) {
      node.classList.remove('compact', 'narrow', 'context-only');
    }

    const fits = (): boolean => canFitRibbon(node, bar, composer, ctx.nativeComfortable);
    let safe = fits();
    const rowWidth = composer.row.getBoundingClientRect().width;
    const dot = root.getElementById('dot');
    const probeKey = (): string =>
      node.style.cssText.replace(/--pulse-native-room:[^;]+;?/g, '') +
      '|' +
      ctx.language.language +
      '|' +
      ctx.lastConversation +
      '|' +
      bar.textContent +
      '|' +
      Array.from(root.querySelectorAll<HTMLElement>('.bar .chip'))
        .map((c) => (c.hidden ? '0' : '1'))
        .join('') +
      '|' +
      (dot?.className ?? '') +
      '|' +
      getComputedStyle(composer.row).gap +
      '|' +
      Array.from(composer.row.querySelectorAll(DENSITY_INTERACTIVE_SELECTOR))
        .filter((c) => c !== composer.model && !c.contains(composer.model))
        .map((c) => c.getBoundingClientRect().width)
        .join(',');

    if (oldDensity === 'icons') {
      const key = probeKey();
      // Twelve pixels of recovery headroom prevents threshold chatter. Shrinking
      // or scrolling in icon mode never toggles back to full just to measure it.
      if (!this.probe || key !== this.probe.key || rowWidth >= this.probe.width + 12) {
        previous = snapshotDensityPieces(node, root, composer, this.motion, previous);
        node.classList.remove('icons-only');
        safe = fits();
        if (!safe) {
          node.classList.add('icons-only');
          safe = fits();
          this.probe = { key, width: rowWidth };
        } else {
          this.probe = null;
        }
      }
    } else if (!safe) {
      previous = snapshotDensityPieces(node, root, composer, this.motion, previous);
      node.classList.add('icons-only');
      safe = fits();
      this.probe = { key: probeKey(), width: rowWidth };
    }

    node.dataset.density = node.classList.contains('icons-only') ? 'icons' : 'full';
    const state = safe ? 'ready' : 'blocked';
    if (node.dataset.layout !== state) {
      node.dataset.layout = state;
      node.inert = !safe;
      if (!safe) ctx.hide();
    }

    const changed = safe && oldReady && previous?.row === composer.row && oldDensity !== node.dataset.density;
    const next: DensitySnapshot = changed
      ? snapshotDensityPieces(node, root, composer, this.motion)
      : {
          pieces: new Map(),
          rect: node.getBoundingClientRect(),
          model: composer.model,
          modelRect: composer.model?.getBoundingClientRect(),
          row: composer.row,
        };

    if (changed && previous) {
      const interrupted = Boolean(this.motion);
      const modelOpacity = next.model ? getComputedStyle(next.model).opacity : '1';
      this.stop(node);
      const motion = buildDensityMotion({
        node,
        root,
        composer,
        previous,
        next,
        reduce: this.media.matches,
        interrupted,
        modelOpacity,
      });
      if (motion) {
        this.motion = motion;
        const finish = motion.animations.at(-1);
        if (finish) {
          finish.onfinish = () => {
            if (this.motion === motion) {
              this.stop(node);
              ctx.position();
            }
          };
        }
      }
    } else if (!safe || previous?.row !== composer.row || previous?.model !== composer.model) {
      this.stop(node);
    } else if (this.motion) {
      this.clip(node, next, composer);
    }

    this.frame = next;
    this.lastFitRow = composer.row;
    this.lastFitBranch = composer.branch;
    this.lastFitSig = `${innerWidth}x${innerHeight}|${composer.row.clientWidth}x${composer.row.clientHeight}|${composer.branch.offsetWidth}x${composer.branch.offsetHeight}|${node.offsetWidth}|${bar.scrollWidth}x${bar.clientWidth}|${ctx.language.language}|${ctx.lastConversation ?? ''}|${chipMask}|${bar.textContent ?? ''}|${node.dataset.density ?? ''}|${node.className}`;
    ctx.updateGuide();
  }
}
