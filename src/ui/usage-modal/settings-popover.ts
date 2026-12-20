import type { PreferencesSnapshot, PreferencesUpdateInput, ThemeStyle } from '../../contracts/index.ts';
import { DEFAULT_THEME_STYLE, resolveThemeStyle } from '../../contracts/preferences.ts';
import { createEl, setAttr } from '../../shared/dom.ts';
import type { CostCurrency } from '../../shared/pricing.ts';
import { createAnchoredPopover } from '../shared/anchored-popover.ts';
import { createFontScaleControls, type FontScaleValues } from '../shared/font-popover.ts';
import { SVG_NS } from '../shared/model-donut.ts';
import type { UsageDomContext } from './types.ts';

export interface UsageSettingsPopoverHandlers {
  onBeforeOpen?: () => void;
  onSelectThemeStyle: (next: ThemeStyle) => void | Promise<void>;
  onToggleLanguage: () => void | Promise<void>;
  onSelectCurrency: (next: CostCurrency) => void | Promise<void>;
  onOpenPricing: () => void;
  onFontChange: (update: PreferencesUpdateInput, nextState: FontScaleValues) => void | Promise<void>;
  onOpenManual: () => void;
}

export interface UsageSettingsPopoverController {
  element: HTMLDivElement;
  isOpen(): boolean;
  open(): void;
  close(restore?: boolean): void;
  position(): void;
  syncPreferences(prefs?: Partial<PreferencesSnapshot> | null): void;
  syncCurrency(): void;
  syncStyle(): void;
  localize(): void;
  dispose(): void;
}

function createPlusIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M8 3v10M3 8h10');
  svg.append(path);
  return svg;
}

export function createUsageSettingsPopover(
  ctx: UsageDomContext,
  trigger: HTMLButtonElement,
  handlers: UsageSettingsPopoverHandlers,
): UsageSettingsPopoverController {
  const { dialog, view, page, options, state, zh, w } = ctx;

  const popover = createEl('div', {
    id: 'settings-popover',
    class: 'settings-popover',
    popover: 'manual',
    role: 'dialog',
  });

  // 1. Style switcher (Ambient / Native) — NO dark/light toggle (follows host theme)
  const styleRow = createEl('div', { class: 'pop-row' });
  const styleLabel = createEl('span', { id: 'settings-style-label', class: 'pop-label' });
  const styleGroup = createEl('div', {
    id: 'style-switcher',
    class: 'seg seg-sm',
    role: 'group',
  });
  const spectrumBtn = createEl('button', {
    id: 'style-opt-spectrum',
    type: 'button',
    'data-theme-style': 'spectrum',
    'aria-pressed': String(state.themeStyle === 'spectrum'),
  });
  const nativeBtn = createEl('button', {
    id: 'style-opt-native',
    type: 'button',
    'data-theme-style': 'native',
    'aria-pressed': String(state.themeStyle === 'native'),
  });
  styleGroup.append(spectrumBtn, nativeBtn);
  styleRow.append(styleLabel, styleGroup);

  // 2. Language toggle (#locale)
  const langRow = createEl('div', { class: 'pop-row' });
  const langLabel = createEl('span', { id: 'settings-lang-label', class: 'pop-label' });
  const localeBtn = createEl('button', {
    id: 'locale',
    type: 'button',
    class: 'pop-locale-btn',
    'data-active-lang': zh() ? 'zh' : 'en',
  });
  const localeLabel = createEl('span', { id: 'locale-label', class: 'locale-label' });
  localeLabel.append(
    createEl('span', { class: 'locale-opt', 'data-loc': 'zh', text: 'ZH' }),
    createEl('span', { class: 'locale-sep', text: '/' }),
    createEl('span', { class: 'locale-opt', 'data-loc': 'en', text: 'EN' }),
  );
  localeBtn.append(localeLabel);
  langRow.append(langLabel, localeBtn);

  // 3. Currency quick switch (#currency-switcher) + API Pricing modal trigger (#pricing-settings)
  const currencyRow = createEl('div', { class: 'pop-row' });
  const currencyLabel = createEl('span', { id: 'settings-currency-label', class: 'pop-label' });
  const currencyGroup = createEl('div', {
    id: 'currency-switcher',
    class: 'seg seg-sm',
    role: 'group',
  });
  const usdBtn = createEl('button', {
    type: 'button',
    'data-quick-currency': 'USD',
    text: '$ USD',
    'aria-pressed': String(state.costCurrency !== 'CNY'),
  });
  const cnyBtn = createEl('button', {
    type: 'button',
    'data-quick-currency': 'CNY',
    text: '¥ CNY',
    'aria-pressed': String(state.costCurrency === 'CNY'),
  });
  currencyGroup.append(usdBtn, cnyBtn);
  currencyRow.append(currencyLabel, currencyGroup);

  const pricingRow = createEl('div', { class: 'pop-row' });
  const pricingLabel = createEl('span', { id: 'settings-pricing-label', class: 'pop-label' });
  const pricingBtn = createEl('button', {
    id: 'pricing-settings',
    type: 'button',
    class: 'pop-action-pill',
  });
  const pricingBtnText = createEl('span', { id: 'pricing-settings-label' });
  const pricingCode = createEl('span', {
    id: 'pricing-code',
    class: 'pricing-code-chip',
    text: state.costCurrency === 'CNY' ? 'CNY' : 'USD',
  });
  pricingBtn.append(pricingBtnText, pricingCode);
  pricingRow.append(pricingLabel, pricingBtn);

  // 4. Embedded 3-row font scale controls (avoids nested popover-in-popover)
  const fontSection = createEl('div', {
    id: 'font-settings',
    class: 'pop-section settings-font-section',
  });
  const fontControls = createFontScaleControls({
    doc: document,
    mountRoot: view,
    getLanguage: () => options.language.language,
    initial: options.initialPreferences ?? null,
    onChange: handlers.onFontChange,
  });
  fontSection.append(fontControls.headElement, fontControls.rowsElement);

  // 5. Remote manual usage entry (#add-manual)
  const manualSection = createEl('div', { class: 'pop-section pop-action-row' });
  const manualBtn = createEl('button', {
    id: 'add-manual',
    type: 'button',
    class: 'pop-full-btn',
  });
  const manualLabel = createEl('span', { id: 'add-manual-label' });
  manualBtn.append(createPlusIcon(), manualLabel);
  manualSection.append(manualBtn);

  popover.append(styleRow, langRow, currencyRow, pricingRow, fontSection, manualSection);
  page.append(popover);

  const syncStyle = (): void => {
    const isSpectrum = state.themeStyle === 'spectrum';
    spectrumBtn.setAttribute('aria-pressed', String(isSpectrum));
    nativeBtn.setAttribute('aria-pressed', String(!isSpectrum));
  };

  const syncCurrency = (): void => {
    const isCny = state.costCurrency === 'CNY';
    usdBtn.setAttribute('aria-pressed', String(!isCny));
    cnyBtn.setAttribute('aria-pressed', String(isCny));
    pricingCode.textContent = isCny ? 'CNY' : 'USD';
  };

  const localize = (): void => {
    const title = w('设置与偏好', 'Settings & preferences');
    setAttr(popover, 'aria-label', title);
    trigger.title = title;
    setAttr(trigger, 'aria-label', title);

    styleLabel.textContent = w('配色风格', 'Style');
    setAttr(styleGroup, 'aria-label', w('配色风格', 'Theme style'));
    spectrumBtn.textContent = w('微光蓝紫', 'Ambient');
    nativeBtn.textContent = w('素雅单色', 'Native');
    spectrumBtn.title = w('微光蓝紫（低饱和蓝紫氛围）', 'Ambient (subtle blue-violet accent)');
    nativeBtn.title = w('素雅单色（跟随宿主配色）', 'Native (follow host theme)');
    syncStyle();

    langLabel.textContent = w('界面语言', 'Language');
    localeBtn.dataset.activeLang = zh() ? 'zh' : 'en';
    const locTitle = w('切换到英文', 'Switch to Chinese');
    localeBtn.title = locTitle;
    setAttr(localeBtn, 'aria-label', locTitle);

    currencyLabel.textContent = w('展示币种', 'Currency');
    setAttr(currencyGroup, 'aria-label', w('展示币种', 'Display currency'));
    syncCurrency();

    pricingLabel.textContent = w('API 单价', 'API pricing');
    pricingBtnText.textContent = w('编辑单价…', 'Edit pricing…');
    const pricingTitle = w('API 价格与币种设置', 'API pricing & currency settings');
    pricingBtn.title = pricingTitle;
    setAttr(pricingBtn, 'aria-label', pricingTitle);

    fontControls.localize();

    const manualText = w('录入远程用量', 'Add remote usage');
    manualLabel.textContent = manualText;
    manualBtn.title = manualText;
    setAttr(manualBtn, 'aria-label', manualText);
  };

  // No role="menu" or aria-haspopup on trigger per modern-web-guidance viewport-aware-dropdowns.
  setAttr(trigger, 'aria-expanded', 'false');
  setAttr(trigger, 'aria-controls', popover.id);

  const anchored = createAnchoredPopover({
    trigger,
    popover,
    doc: document,
    win: window,
    boundsEl: dialog,
    dismissRoot: view,
    closeOnScrollEl: page,
    align: 'right',
    gap: 8,
    margin: 12,
    flipBlock: true,
    setMaxHeight: true,
    fallbackWidth: 276,
    fallbackHeight: 340,
    clickMode: 'toggle',
    closeOnEscape: false,
    onBeforeOpen: () => {
      handlers.onBeforeOpen?.();
      localize();
      fontControls.syncInputs();
    },
  });

  const onStyleClick = (event: MouseEvent): void => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-theme-style]');
    if (!btn) return;
    const next = resolveThemeStyle(btn.dataset.themeStyle, DEFAULT_THEME_STYLE);
    if (next === state.themeStyle) return;
    void handlers.onSelectThemeStyle(next);
  };
  const onCurrencyClick = (event: MouseEvent): void => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-quick-currency]');
    if (!btn) return;
    const next: CostCurrency = btn.dataset.quickCurrency === 'CNY' ? 'CNY' : 'USD';
    if (next === state.costCurrency) return;
    void handlers.onSelectCurrency(next);
  };
  const onLocaleClick = (): void => {
    void handlers.onToggleLanguage();
  };
  const onPricingClick = (): void => {
    anchored.close(false);
    handlers.onOpenPricing();
  };
  const onManualClick = (): void => {
    anchored.close(false);
    handlers.onOpenManual();
  };

  styleGroup.addEventListener('click', onStyleClick);
  currencyGroup.addEventListener('click', onCurrencyClick);
  localeBtn.addEventListener('click', onLocaleClick);
  pricingBtn.addEventListener('click', onPricingClick);
  manualBtn.addEventListener('click', onManualClick);

  localize();

  return {
    element: popover,
    isOpen: anchored.isOpen,
    open: anchored.open,
    close: anchored.close,
    position: anchored.position,
    syncPreferences: (prefs) => {
      fontControls.sync(prefs);
      syncCurrency();
      syncStyle();
    },
    syncCurrency,
    syncStyle,
    localize,
    dispose() {
      anchored.dispose();
      styleGroup.removeEventListener('click', onStyleClick);
      currencyGroup.removeEventListener('click', onCurrencyClick);
      localeBtn.removeEventListener('click', onLocaleClick);
      pricingBtn.removeEventListener('click', onPricingClick);
      manualBtn.removeEventListener('click', onManualClick);
      popover.remove();
    },
  };
}
