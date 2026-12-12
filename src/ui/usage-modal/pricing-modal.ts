import type { PreferencesSnapshot } from '../../contracts/index.ts';
import {
  DEFAULT_COST_CURRENCY,
  DEFAULT_COST_EXCHANGE_RATE,
  listKnownPricingModels,
  type CostCurrency,
  type KnownPricingModelEntry,
  type ModelPriceRate,
} from '../../shared/pricing.ts';
import { createDomNode, resolveUsageBridge } from './dom-shell.ts';
import {
  RATE_FIELDS,
  ZERO_RATE,
  buildPricingDialogDom,
  clampRate,
  clonePrices,
  isOutsideDialog,
  ratesEqual,
} from './pricing-draft.ts';
import type { UsageDomContext } from './types.ts';

export interface PricingModalHandlers {
  onSaved: (prefs: PreferencesSnapshot) => void;
  onApplyLocal: (next: {
    costCurrency: CostCurrency;
    costExchangeRate: number;
    customModelPrices: Record<string, ModelPriceRate>;
  }) => void;
}

export interface PricingModalController {
  open(): void;
  close(restore?: boolean): void;
  isOpen(): boolean;
  localize(): void;
  dispose(): void;
}

export function bindPricingModal(
  ctx: UsageDomContext,
  handlers: PricingModalHandlers,
): PricingModalController {
  const { $, text, w, state, view, options } = ctx;
  const dlg = $<HTMLDialogElement>('pricing-modal');
  if (!dlg) {
    return {
      open: () => {},
      close: () => {},
      isOpen: () => false,
      localize: () => {},
      dispose: () => {},
    };
  }

  let opener: HTMLElement | null = null;
  let draftCurrency: CostCurrency = state.costCurrency || DEFAULT_COST_CURRENCY;
  let draftFx = state.costExchangeRate || DEFAULT_COST_EXCHANGE_RATE;
  let draftCustom: Record<string, ModelPriceRate> = {};
  let saving = false;
  let pressedOutside = false;
  let cachedLedgerModels: string[] | null = null;

  const {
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
  } = buildPricingDialogDom(dlg);

  const getLedgerModels = (): string[] => {
    if (cachedLedgerModels) return cachedLedgerModels;
    const set = new Set<string>(state.value?.models || []);
    for (const day of state.value?.days || []) {
      for (const m of Object.keys(day.models || {})) set.add(m);
    }
    cachedLedgerModels = [...set];
    return cachedLedgerModels;
  };

  const fieldLabel = (field: keyof ModelPriceRate): string => {
    if (field === 'input') return w('输入 ($/M)', 'Input ($/M)');
    if (field === 'cacheRead') return w('缓存读 ($/M)', 'Cache read');
    if (field === 'cacheWrite') return w('缓存写 ($/M)', 'Cache write');
    return w('输出 ($/M)', 'Output ($/M)');
  };

  const setStatus = (msg: string, isError = false): void => {
    statusEl.textContent = msg;
    statusEl.classList.toggle('is-error', isError);
  };

  const syncCurrencyControls = (): void => {
    for (const btn of curSeg.querySelectorAll<HTMLButtonElement>('[data-pricing-currency]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.pricingCurrency === draftCurrency));
    }
    fxInput.value = String(draftFx);
  };

  const renderUnpricedBanner = (entries: readonly KnownPricingModelEntry[]): void => {
    const unpriced = entries.filter((e) => e.source === 'unpriced');
    if (!unpriced.length) {
      unpricedBanner.hidden = true;
      unpricedBanner.replaceChildren();
      return;
    }
    unpricedBanner.hidden = false;
    const msg = createDomNode(
      'div',
      'pricing-unpriced-msg',
      w(
        `发现 ${unpriced.length} 个未配置单价的模型（明细显示 —），点击快捷配置：`,
        `${unpriced.length} unpriced model(s) found (shown as —). Click to add:`,
      ),
    );
    const chips = createDomNode('div', 'pricing-unpriced-chips');
    for (const entry of unpriced) {
      const chip = createDomNode('button', 'pricing-unpriced-chip', `+ ${entry.key}`);
      chip.type = 'button';
      chip.dataset.addUnpriced = entry.key;
      chip.addEventListener('click', () => {
        draftCustom[entry.key] = { ...ZERO_RATE };
        renderRows();
        const target = tbody.querySelector<HTMLInputElement>(
          `input[data-pricing-model="${CSS.escape(entry.key)}"][data-pricing-field="input"]`,
        );
        target?.focus();
        target?.select();
      });
      chips.append(chip);
    }
    unpricedBanner.replaceChildren(msg, chips);
  };

  const renderActionCell = (cell: HTMLElement, entryKey: string, hasDefault: boolean, isCustom: boolean): void => {
    cell.replaceChildren();
    if (isCustom && hasDefault) {
      const btn = createDomNode('button', 'pricing-row-btn', w('重置', 'Reset'));
      btn.type = 'button';
      btn.dataset.pricingReset = entryKey;
      btn.addEventListener('click', () => {
        delete draftCustom[entryKey];
        renderRows();
      });
      cell.append(btn);
    } else if (isCustom) {
      const btn = createDomNode('button', 'pricing-row-btn is-danger', w('删除', 'Delete'));
      btn.type = 'button';
      btn.dataset.pricingDelete = entryKey;
      btn.addEventListener('click', () => {
        delete draftCustom[entryKey];
        renderRows();
      });
      cell.append(btn);
    } else if (hasDefault) {
      cell.append(createDomNode('span', 'pricing-status-tag', w('官方默认', 'Built-in')));
    } else {
      cell.append(createDomNode('span', 'pricing-status-tag is-warn', w('未定价', 'Unpriced')));
    }
  };

  const renderRows = (): void => {
    syncCurrencyControls();
    const entries = listKnownPricingModels(getLedgerModels(), draftCustom);
    renderUnpricedBanner(entries);

    const frag = document.createDocumentFragment();
    for (const entry of entries) {
      const tr = createDomNode('tr');
      tr.dataset.pricingModel = entry.key;

      const tdModel = createDomNode('td', 'pricing-col-model');
      const nameWrap = createDomNode('div', 'pricing-model-cell');
      nameWrap.append(createDomNode('span', 'pricing-model-key', entry.key));
      if (entry.inLedger) {
        nameWrap.append(createDomNode('span', 'pricing-badge-use', w('使用中', 'In use')));
      }
      const customBadge = createDomNode('span', 'pricing-badge-custom', w('已修改', 'Custom'));
      customBadge.hidden = entry.source !== 'custom';
      nameWrap.append(customBadge);
      tdModel.append(nameWrap);
      tr.append(tdModel);

      const tdAction = createDomNode('td', 'pricing-col-action');
      const rowInputs = {} as Record<keyof ModelPriceRate, HTMLInputElement>;

      for (const field of RATE_FIELDS) {
        const td = createDomNode('td');
        const inp = createDomNode('input', 'pricing-num-input');
        inp.type = 'number';
        inp.step = '0.005';
        inp.min = '0';
        inp.max = '10000';
        inp.dataset.pricingModel = entry.key;
        inp.dataset.pricingField = field;
        inp.setAttribute('aria-label', `${entry.key} ${fieldLabel(field)}`);
        inp.value = entry.rate ? String(entry.rate[field]) : '';
        inp.placeholder = '—';
        rowInputs[field] = inp;

        const syncRowDraft = (): void => {
          const rawVal = inp.value.trim();
          if (rawVal === '' && !entry.defaultRate && !draftCustom[entry.key]) return;
          const base = draftCustom[entry.key] || entry.defaultRate || ZERO_RATE;
          const next: ModelPriceRate = {
            input: clampRate(rowInputs.input.value.trim() === '' ? base.input : Number(rowInputs.input.value)),
            cacheRead: clampRate(rowInputs.cacheRead.value.trim() === '' ? base.cacheRead : Number(rowInputs.cacheRead.value)),
            cacheWrite: clampRate(rowInputs.cacheWrite.value.trim() === '' ? base.cacheWrite : Number(rowInputs.cacheWrite.value)),
            output: clampRate(rowInputs.output.value.trim() === '' ? base.output : Number(rowInputs.output.value)),
          };
          if (ratesEqual(next, entry.defaultRate)) delete draftCustom[entry.key];
          else draftCustom[entry.key] = next;
          const isCustomNow = Boolean(draftCustom[entry.key]);
          customBadge.hidden = !isCustomNow;
          renderActionCell(tdAction, entry.key, Boolean(entry.defaultRate), isCustomNow);
          if (!entry.defaultRate) {
            renderUnpricedBanner(listKnownPricingModels(getLedgerModels(), draftCustom));
          }
        };

        inp.addEventListener('input', syncRowDraft);
        inp.addEventListener('change', syncRowDraft);
        td.append(inp);
        tr.append(td);
      }

      renderActionCell(tdAction, entry.key, Boolean(entry.defaultRate), entry.source === 'custom');
      tr.append(tdAction);
      frag.append(tr);
    }
    tbody.replaceChildren(frag);
  };

  const localize = (): void => {
    text('pricing-modal-title', w('API 价格与币种设置', 'API Pricing & Currency'));
    text(
      'pricing-modal-sub',
      w(
        '单价统一以美元 / 1M Tokens（标准层）录入，切换币种仅换算展示金额',
        'Rates are entered in USD / 1M tokens (standard tier). Currency only converts display amounts.',
      ),
    );
    closeX.setAttribute('aria-label', w('关闭', 'Close'));
    text('pricing-currency-lbl', w('展示币种', 'Display currency'));
    curSeg.setAttribute('aria-label', w('展示币种', 'Display currency'));
    text('pricing-fx-lbl', w('汇率：1 USD =', 'Rate: 1 USD ='));

    const headers: Array<[string, string]> = [
      [w('模型', 'Model'), 'pricing-col-model'],
      [w('输入 ($/M)', 'Input ($/M)'), ''],
      [w('缓存读 ($/M)', 'Cache read'), ''],
      [w('缓存写 ($/M)', 'Cache write'), ''],
      [w('输出 ($/M)', 'Output ($/M)'), ''],
      [w('状态', 'Status'), 'pricing-col-action'],
    ];
    theadRow.replaceChildren(
      ...headers.map(([lbl, cls]) => {
        const th = createDomNode('th', cls, lbl);
        th.scope = 'col';
        return th;
      }),
    );

    text('pricing-add-label', w('添加自定义模型', 'Add custom model'));
    addName.placeholder = w('模型名称（如 my-custom-model）', 'Model name (e.g. my-custom-model)');
    for (const field of RATE_FIELDS) {
      const inp = addRateInputs.get(field);
      if (!inp) continue;
      const lbl = fieldLabel(field);
      inp.placeholder = lbl.replace(/\s*\(\$\/M\)/, '');
      inp.setAttribute('aria-label', `${w('新增模型', 'New model')} ${lbl}`);
    }
    addBtn.textContent = w('+ 添加', '+ Add');
    resetAllBtn.textContent = w('恢复全部默认', 'Reset all defaults');
    cancelBtn.textContent = w('取消', 'Cancel');
    saveBtn.textContent = saving ? w('保存中…', 'Saving…') : w('保存并应用', 'Save & Apply');
    if (dlg.open) renderRows();
  };

  const close = (restore = true): void => {
    cachedLedgerModels = null;
    if (!dlg.open) return;
    try {
      dlg.close();
    } catch {
      dlg.removeAttribute('open');
    }
    setStatus('');
    if (restore) {
      const target = opener?.isConnected ? opener : $('pricing-settings');
      target?.focus({ preventScroll: true });
    }
  };

  const open = (): void => {
    cachedLedgerModels = null;
    getLedgerModels();
    opener = (view.activeElement as HTMLElement | null) || $('pricing-settings');
    draftCurrency = state.costCurrency || DEFAULT_COST_CURRENCY;
    draftFx = state.costExchangeRate || DEFAULT_COST_EXCHANGE_RATE;
    draftCustom = clonePrices(state.customModelPrices);
    saving = false;
    saveBtn.disabled = false;
    setStatus('');
    addName.value = '';
    for (const inp of addRateInputs.values()) inp.value = '';
    localize();
    renderRows();
    if (!dlg.open) {
      try {
        dlg.showModal();
      } catch {
        dlg.setAttribute('open', '');
      }
    }
  };

  const handleAddCustom = (): void => {
    const name = addName.value.trim();
    if (!name || name.length > 120) {
      setStatus(w('请输入 1–120 字符的模型名称', 'Enter a model name (1–120 chars)'), true);
      addName.focus();
      return;
    }
    if (!Object.hasOwn(draftCustom, name) && Object.keys(draftCustom).length >= 128) {
      setStatus(w('自定义模型数量已达上限（128）', 'Custom model limit reached (128)'), true);
      return;
    }
    draftCustom[name] = {
      input: clampRate(Number(addRateInputs.get('input')?.value || 0)),
      cacheRead: clampRate(Number(addRateInputs.get('cacheRead')?.value || 0)),
      cacheWrite: clampRate(Number(addRateInputs.get('cacheWrite')?.value || 0)),
      output: clampRate(Number(addRateInputs.get('output')?.value || 0)),
    };
    addName.value = '';
    for (const inp of addRateInputs.values()) inp.value = '';
    setStatus('');
    renderRows();
  };

  const handleSave = async (): Promise<void> => {
    if (saving) return;
    const rawFx = Number(fxInput.value);
    if (!Number.isFinite(rawFx) || rawFx < 0.01 || rawFx > 1000) {
      setStatus(w('汇率需在 0.01 至 1000 之间', 'Exchange rate must be between 0.01 and 1000'), true);
      fxInput.focus();
      return;
    }
    draftFx = Math.round(rawFx * 10000) / 10000;
    const sanitized = clonePrices(draftCustom);
    saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = w('保存中…', 'Saving…');
    setStatus('');

    const localNext = {
      costCurrency: draftCurrency,
      costExchangeRate: draftFx,
      customModelPrices: sanitized,
    };
    handlers.onApplyLocal(localNext);

    const bridge = resolveUsageBridge(options);
    if (typeof bridge?.setPreferences !== 'function') {
      saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = w('保存并应用', 'Save & Apply');
      close(true);
      return;
    }

    try {
      const saved = await bridge.setPreferences(localNext);
      if (state.disposed) return;
      if (saved && typeof saved === 'object' && !('error' in saved)) {
        handlers.onSaved(saved);
        close(true);
      } else {
        setStatus(w('保存失败，当前仅在本页生效，请重试', 'Save failed (applied locally only). Please retry.'), true);
      }
    } catch {
      if (!state.disposed) {
        setStatus(w('保存失败，当前仅在本页生效，请重试', 'Save failed (applied locally only). Please retry.'), true);
      }
    } finally {
      saving = false;
      if (!state.disposed) {
        saveBtn.disabled = false;
        saveBtn.textContent = w('保存并应用', 'Save & Apply');
      }
    }
  };

  for (const btn of curSeg.querySelectorAll<HTMLButtonElement>('[data-pricing-currency]')) {
    btn.addEventListener('click', () => {
      draftCurrency = (btn.dataset.pricingCurrency as CostCurrency) || DEFAULT_COST_CURRENCY;
      syncCurrencyControls();
    });
  }
  const syncFxFromInput = (): void => {
    const val = Number(fxInput.value);
    if (Number.isFinite(val) && val >= 0.01 && val <= 1000) {
      draftFx = Math.round(val * 10000) / 10000;
      setStatus('');
    }
  };
  fxInput.addEventListener('input', syncFxFromInput);
  fxInput.addEventListener('change', syncFxFromInput);
  addBtn.addEventListener('click', handleAddCustom);
  addName.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddCustom();
    }
  });
  resetAllBtn.addEventListener('click', () => {
    draftCurrency = DEFAULT_COST_CURRENCY;
    draftFx = DEFAULT_COST_EXCHANGE_RATE;
    draftCustom = {};
    setStatus('');
    renderRows();
  });
  closeX.addEventListener('click', () => close(true));
  cancelBtn.addEventListener('click', () => close(true));
  saveBtn.addEventListener('click', () => void handleSave());

  const onPointerDown = (e: PointerEvent): void => {
    pressedOutside = e.target === dlg && isOutsideDialog(e, dlg);
  };
  const onPointerUp = (e: PointerEvent): void => {
    if (pressedOutside && e.target === dlg && isOutsideDialog(e, dlg)) close(true);
    pressedOutside = false;
  };
  const onCancel = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
    close(true);
  };
  const onKeydown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && dlg.open) {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };

  dlg.addEventListener('pointerdown', onPointerDown);
  dlg.addEventListener('pointerup', onPointerUp);
  dlg.addEventListener('cancel', onCancel);
  dlg.addEventListener('keydown', onKeydown);

  localize();

  return {
    open,
    close,
    isOpen: () => dlg.open,
    localize,
    dispose() {
      close(false);
      dlg.removeEventListener('pointerdown', onPointerDown);
      dlg.removeEventListener('pointerup', onPointerUp);
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('keydown', onKeydown);
    },
  };
}
