import {
  SVG_NS,
  createDonutSegment,
  type PartitionedModelSlice,
} from '../../shared/model-donut.ts';
import { createDomNode } from '../dom-shell.ts';
import type { UsageDomContext } from '../types.ts';

export interface ProjectDonutState {
  donutSegs: SVGElement[];
  donutSegById: Map<string, SVGElement>;
  convRowsById: Map<string, HTMLElement[]>;
  sliceById: Map<string, PartitionedModelSlice>;
  activeConvRows: HTMLElement[];
  donutDimmed: boolean;
  centerValEl: HTMLElement | null;
  centerSubEl: HTMLElement | null;
}

export function createProjectDonutState(): ProjectDonutState {
  return {
    donutSegs: [],
    donutSegById: new Map(),
    convRowsById: new Map(),
    sliceById: new Map(),
    activeConvRows: [],
    donutDimmed: false,
    centerValEl: null,
    centerSubEl: null,
  };
}

export function clearProjectDonutState(ds: ProjectDonutState): void {
  ds.donutSegs = [];
  ds.donutSegById.clear();
  ds.convRowsById.clear();
  ds.sliceById.clear();
  ds.activeConvRows = [];
  ds.donutDimmed = false;
  ds.centerValEl = null;
  ds.centerSubEl = null;
}

export function buildProjectDonutPanel(
  slices: readonly PartitionedModelSlice[],
  totalTokens: number,
  showAllMain: boolean,
  w: UsageDomContext['w'],
  compactNum: UsageDomContext['compactNum'],
  ds: ProjectDonutState,
  registerConvRow: (id: string, el: HTMLElement) => void,
): HTMLElement {
  const donutPanel = createDomNode('div', 'proj-donut-panel');
  donutPanel.append(createDomNode('div', 'proj-panel-label', w('主会话占比环形图', 'Main Session Share')));
  const donutWrap = createDomNode('div', 'proj-donut-layout');
  const chartBox = createDomNode('div', 'proj-donut-box');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 120 120');
  svg.setAttribute('class', 'proj-donut-svg');
  svg.setAttribute('aria-label', w('主会话用量环形图', 'Main session share donut chart'));

  const trackCircle = document.createElementNS(SVG_NS, 'circle');
  trackCircle.setAttribute('class', 'proj-donut-track');
  trackCircle.setAttribute('cx', '60');
  trackCircle.setAttribute('cy', '60');
  trackCircle.setAttribute('r', '44');
  svg.append(trackCircle);

  let offset = 0;
  for (const slice of slices) {
    const len = Math.max(0.25, slice.share * 100);
    const seg = createDonutSegment({
      className: 'proj-donut-seg',
      cx: 60,
      cy: 60,
      r: 44,
      pathLength: 100,
      dasharray: `${len} ${Math.max(0, 100 - len)}`,
      dashoffset: String(-offset),
      modelId: slice.id,
      color: slice.color,
      tabIndex: 0,
      role: 'img',
      ariaLabel: `${slice.name}: ${(slice.share * 100).toFixed(1)}%`,
    });
    offset += slice.share * 100;
    ds.donutSegs.push(seg);
    ds.donutSegById.set(slice.id, seg);
    svg.append(seg);
  }

  const center = createDomNode('div', 'proj-donut-center');
  const cVal = createDomNode('strong', '', compactNum(totalTokens));
  cVal.id = 'proj-donut-center-val';
  const cSub = createDomNode('span', '', w('项目总用量', 'Project total'));
  cSub.id = 'proj-donut-center-sub';
  ds.centerValEl = cVal;
  ds.centerSubEl = cSub;
  center.append(cVal, cSub);
  chartBox.append(svg, center);

  const shareList = createDomNode('div', `proj-donut-list${showAllMain ? ' is-all' : ''}`);
  for (const slice of slices) {
    const item = createDomNode('div', 'proj-donut-item');
    item.dataset.convId = slice.id;
    const dot = createDomNode('i', 'proj-donut-dot');
    dot.style.background = slice.color;
    const nameEl = createDomNode('span', 'proj-donut-item-name', slice.name);
    nameEl.title = slice.name;
    item.append(dot, nameEl, createDomNode('span', 'proj-donut-item-pct', `${(slice.share * 100).toFixed(1)}%`));
    registerConvRow(slice.id, item);
    shareList.append(item);
  }

  donutWrap.append(chartBox, shareList);
  donutPanel.append(donutWrap);
  return donutPanel;
}

export function applyProjectDonutHighlight(
  ds: ProjectDonutState,
  prevId: string | null,
  convId: string | null,
  totalTokensText: string,
  totalLabel: string,
): void {
  if (convId === prevId && (convId !== null || (!ds.donutDimmed && ds.activeConvRows.length === 0))) {
    return;
  }

  for (let i = 0; i < ds.activeConvRows.length; i++) {
    ds.activeConvRows[i].classList.remove('is-active');
  }
  ds.activeConvRows = [];

  if (convId) {
    const targetSeg = ds.donutSegById.get(convId) ?? null;
    for (let i = 0; i < ds.donutSegs.length; i++) {
      const seg = ds.donutSegs[i];
      seg.classList.toggle('is-active', seg === targetSeg);
      seg.classList.toggle('is-dimmed', seg !== targetSeg);
    }
    ds.donutDimmed = ds.donutSegs.length > 0;
    const rows = ds.convRowsById.get(convId);
    if (rows) {
      for (let i = 0; i < rows.length; i++) {
        rows[i].classList.add('is-active');
      }
      ds.activeConvRows = rows;
    }
  } else if (ds.donutDimmed) {
    for (let i = 0; i < ds.donutSegs.length; i++) {
      ds.donutSegs[i].classList.remove('is-active', 'is-dimmed');
    }
    ds.donutDimmed = false;
  }

  if (ds.centerValEl && ds.centerSubEl) {
    if (convId) {
      const sl = ds.sliceById.get(convId);
      if (sl) {
        ds.centerValEl.textContent = `${(sl.share * 100).toFixed(1)}%`;
        ds.centerSubEl.textContent = sl.name;
        return;
      }
    }
    ds.centerValEl.textContent = totalTokensText;
    ds.centerSubEl.textContent = totalLabel;
  }
}
