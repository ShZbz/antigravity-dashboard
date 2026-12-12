import { DEFAULT_THEME_STYLE, resolveThemeStyle, type ThemeStyle } from '../../../contracts/preferences.ts';
import { setAttr, setHidden, setText } from '../../../shared/dom.ts';
import type { DashboardI18n } from '../../i18n/index.ts';

export interface ThemeStyleSectionHandle {
  element: HTMLDivElement;
  sync: (style?: ThemeStyle, saveError?: boolean) => void;
  localize: () => void;
}

export function createThemeStyleSection(params: {
  doc: Document;
  language: DashboardI18n;
  initialStyle?: ThemeStyle;
  onSelectThemeStyle?: (style: ThemeStyle) => void | Promise<void>;
}): ThemeStyleSectionHandle {
  const { doc, language, onSelectThemeStyle } = params;
  const t = language.t;
  let currentStyle: ThemeStyle = resolveThemeStyle(params.initialStyle, DEFAULT_THEME_STYLE);
  let styleSaveError = false;

  const section = doc.createElement('div');
  section.className = 'settings-section';
  const row = doc.createElement('div');
  row.className = 'settings-row settings-lang-row';
  const titleEl = doc.createElement('span');
  titleEl.className = 'settings-row-title';

  const group = doc.createElement('div');
  group.id = 'theme-style-selector';
  group.className = 'lang-seg';
  group.setAttribute('role', 'group');

  const btnSpectrum = doc.createElement('button');
  btnSpectrum.id = 'style-opt-spectrum';
  btnSpectrum.type = 'button';
  btnSpectrum.className = 'lang-pill';
  btnSpectrum.dataset.themeStyle = 'spectrum';
  btnSpectrum.addEventListener('click', () => {
    void onSelectThemeStyle?.('spectrum');
  });

  const btnNative = doc.createElement('button');
  btnNative.id = 'style-opt-native';
  btnNative.type = 'button';
  btnNative.className = 'lang-pill';
  btnNative.dataset.themeStyle = 'native';
  btnNative.addEventListener('click', () => {
    void onSelectThemeStyle?.('native');
  });

  group.append(btnSpectrum, btnNative);
  row.append(titleEl, group);

  const errorEl = doc.createElement('p');
  errorEl.id = 'theme-style-save-error';
  errorEl.className = 'settings-lang-error';
  errorEl.setAttribute('role', 'status');
  errorEl.hidden = true;
  section.append(row, errorEl);

  const sync = (style: ThemeStyle = currentStyle, saveError = styleSaveError): void => {
    currentStyle = resolveThemeStyle(style, DEFAULT_THEME_STYLE);
    styleSaveError = saveError;
    const isSpectrum = currentStyle === 'spectrum';
    setAttr(btnSpectrum, 'aria-pressed', String(isSpectrum));
    setAttr(btnNative, 'aria-pressed', String(!isSpectrum));
    btnSpectrum.classList.toggle('is-active', isSpectrum);
    btnNative.classList.toggle('is-active', !isSpectrum);
    setHidden(errorEl, !saveError);
    if (saveError) setText(errorEl, t('themeStyleSaveFailed'));
  };

  return {
    element: section,
    sync,
    localize: () => {
      setText(titleEl, t('themeStyleSection'));
      setAttr(group, 'aria-label', t('themeStyleSection'));
      setText(btnSpectrum, t('themeStyleSpectrum'));
      setText(btnNative, t('themeStyleNative'));
      sync(currentStyle, styleSaveError);
    },
  };
}
