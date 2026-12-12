import type { ModelPriceRate } from '../../shared/pricing.ts';
import { SVG_NS } from '../shared/model-donut.ts';
import { createDomNode } from './dom-shell.ts';

export const RATE_FIELDS: ReadonlyArray<keyof ModelPriceRate> = ['input', 'cacheRead', 'cacheWrite', 'output'];
export const ZERO_RATE: ModelPriceRate = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

export interface PricingDialogDomRefs {
  closeX: HTMLButtonElement;
  curSeg: HTMLDivElement;
  fxInput: HTMLInputElement;
  unpricedBanner: HTMLDivElement;
  theadRow: HTMLTableRowElement;
  tbody: HTMLTableSectionElement;
  addName: HTMLInputElement;
  addRateInputs: Map<keyof ModelPriceRate, HTMLInputElement>;
  addBtn: HTMLButtonElement;
  resetAllBtn: HTMLButtonElement;
  statusEl: HTMLSpanElement;
  cancelBtn: HTMLButtonElement;
  saveBtn: HTMLButtonElement;
}

export function clonePrices(src: Record<string, ModelPriceRate> | null | undefined): Record<string, ModelPriceRate> {
  const out: Record<string, ModelPriceRate> = {};
  if (!src) return out;
  for (const [k, v] of Object.entries(src)) {
    if (!v) continue;
    out[k] = {
      input: Number(v.input) || 0,
      cacheRead: Number(v.cacheRead) || 0,
      cacheWrite: Number(v.cacheWrite) || 0,
      output: Number(v.output) || 0,
    };
  }
  return out;
}

export function ratesEqual(a: ModelPriceRate, b: ModelPriceRate | null): boolean {
  if (!b) return false;
  return (
    Math.abs(a.input - b.input) < 1e-9 &&
    Math.abs(a.cacheRead - b.cacheRead) < 1e-9 &&
    Math.abs(a.cacheWrite - b.cacheWrite) < 1e-9 &&
    Math.abs(a.output - b.output) < 1e-9
  );
}

export function clampRate(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(10000, Math.round(value * 10000) / 10000);
}

export function createCloseIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'm4 4 8 8M12 4l-8 8');
  svg.append(path);
  return svg;
}

export function isOutsideDialog(e: PointerEvent, dlg: HTMLDialogElement): boolean {
  const r = dlg.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

export function buildPricingDialogDom(dlg: HTMLDialogElement): PricingDialogDomRefs {
  const head = createDomNode('div', 'pricing-head');
  const headText = createDomNode('div', 'pricing-head-text');
  const titleEl = createDomNode('h2', 'pricing-title');
  titleEl.id = 'pricing-modal-title';
  const subEl = createDomNode('p', 'pricing-sub');
  subEl.id = 'pricing-modal-sub';
  headText.append(titleEl, subEl);
  const closeX = createDomNode('button', 'pricing-close-btn');
  closeX.id = 'pricing-close-x';
  closeX.type = 'button';
  closeX.append(createCloseIcon());
  head.append(headText, closeX);

  const toolbar = createDomNode('div', 'pricing-toolbar');
  const curGroup = createDomNode('div', 'pricing-toolbar-group');
  const curLbl = createDomNode('span', 'pricing-lbl');
  curLbl.id = 'pricing-currency-lbl';
  const curSeg = createDomNode('div', 'seg pricing-seg');
  curSeg.id = 'pricing-currency-controls';
  curSeg.setAttribute('role', 'group');
  for (const [code, lbl] of [['USD', 'USD ($)'], ['CNY', 'CNY (¥)']] as const) {
    const btn = createDomNode('button', '', lbl);
    btn.type = 'button';
    btn.dataset.pricingCurrency = code;
    curSeg.append(btn);
  }
  curGroup.append(curLbl, curSeg);

  const fxGroup = createDomNode('div', 'pricing-toolbar-group');
  const fxLbl = createDomNode('label', 'pricing-lbl');
  fxLbl.id = 'pricing-fx-lbl';
  fxLbl.setAttribute('for', 'pricing-fx');
  const fxInput = createDomNode('input', 'pricing-fx-input');
  fxInput.id = 'pricing-fx';
  fxInput.type = 'number';
  fxInput.step = '0.01';
  fxInput.min = '0.01';
  fxInput.max = '1000';
  const fxUnit = createDomNode('span', 'pricing-lbl', 'CNY');
  fxGroup.append(fxLbl, fxInput, fxUnit);
  toolbar.append(curGroup, fxGroup);

  const unpricedBanner = createDomNode('div', 'pricing-unpriced-banner');
  unpricedBanner.id = 'pricing-unpriced-banner';
  unpricedBanner.hidden = true;

  const body = createDomNode('div', 'pricing-body');
  const tableWrap = createDomNode('div', 'pricing-table-wrap');
  const table = createDomNode('table', 'pricing-table');
  const thead = createDomNode('thead');
  const theadRow = createDomNode('tr');
  theadRow.id = 'pricing-table-head';
  thead.append(theadRow);
  const tbody = createDomNode('tbody');
  tbody.id = 'pricing-table-body';
  table.append(thead, tbody);
  tableWrap.append(table);

  const addRow = createDomNode('div', 'pricing-add-row');
  const addLabel = createDomNode('label', 'pricing-add-label');
  addLabel.id = 'pricing-add-label';
  addLabel.setAttribute('for', 'pricing-add-name');
  const addInputs = createDomNode('div', 'pricing-add-inputs');
  const addName = createDomNode('input', 'pricing-text-input');
  addName.id = 'pricing-add-name';
  addName.type = 'text';
  addName.maxLength = 120;
  const addRateInputs = new Map<keyof ModelPriceRate, HTMLInputElement>();
  const addFieldIds: ReadonlyArray<[keyof ModelPriceRate, string]> = [
    ['input', 'pricing-add-input'],
    ['cacheRead', 'pricing-add-cache-read'],
    ['cacheWrite', 'pricing-add-cache-write'],
    ['output', 'pricing-add-output'],
  ];
  addInputs.append(addName);
  for (const [field, id] of addFieldIds) {
    const inp = createDomNode('input', 'pricing-num-input');
    inp.id = id;
    inp.type = 'number';
    inp.step = '0.005';
    inp.min = '0';
    inp.max = '10000';
    addRateInputs.set(field, inp);
    addInputs.append(inp);
  }
  const addBtn = createDomNode('button', 'pricing-add-btn');
  addBtn.id = 'pricing-add-btn';
  addBtn.type = 'button';
  addInputs.append(addBtn);
  addRow.append(addLabel, addInputs);
  body.append(tableWrap, addRow);

  const foot = createDomNode('div', 'pricing-foot');
  const resetAllBtn = createDomNode('button', 'pricing-btn-ghost');
  resetAllBtn.id = 'pricing-reset-all';
  resetAllBtn.type = 'button';
  const statusEl = createDomNode('span', 'pricing-status');
  statusEl.id = 'pricing-status';
  statusEl.setAttribute('role', 'status');
  const footActions = createDomNode('div', 'pricing-foot-actions');
  const cancelBtn = createDomNode('button', 'pricing-btn-ghost');
  cancelBtn.id = 'pricing-cancel';
  cancelBtn.type = 'button';
  const saveBtn = createDomNode('button', 'btn-primary pricing-btn-primary');
  saveBtn.id = 'pricing-save';
  saveBtn.type = 'button';
  footActions.append(cancelBtn, saveBtn);
  foot.append(resetAllBtn, statusEl, footActions);

  dlg.replaceChildren(head, toolbar, unpricedBanner, body, foot);

  return {
    closeX,
    curSeg,
    fxInput,
    unpricedBanner,
    theadRow,
    tbody,
    addName,
    addRateInputs,
    addBtn,
    resetAllBtn,
    statusEl,
    cancelBtn,
    saveBtn,
  };
}
