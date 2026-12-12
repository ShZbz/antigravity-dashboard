import type { LanguageCode } from '../../../contracts/preferences.ts';
import { setAttr, setHidden, setText } from '../../../shared/dom.ts';
import type { DashboardI18n } from '../../i18n/index.ts';

export interface LanguageSectionHandle {
  element: HTMLDivElement;
  sync: (lang?: LanguageCode, saveError?: boolean) => void;
  localize: () => void;
}

export function createLanguageSection(params: {
  doc: Document;
  language: DashboardI18n;
  onSelectLanguage: (lang: LanguageCode) => void | Promise<void>;
}): LanguageSectionHandle {
  const { doc, language, onSelectLanguage } = params;
  const t = language.t;
  let languageSaveError = false;

  const section = doc.createElement('div');
  section.className = 'settings-section';
  const row = doc.createElement('div');
  row.className = 'settings-row settings-lang-row';
  const titleEl = doc.createElement('span');
  titleEl.className = 'settings-row-title';

  const group = doc.createElement('div');
  group.id = 'language-selector';
  group.className = 'lang-seg';
  group.setAttribute('role', 'group');

  const btnZh = doc.createElement('button');
  btnZh.id = 'lang-opt-zh';
  btnZh.type = 'button';
  btnZh.className = 'lang-pill';
  btnZh.dataset.lang = 'zh-CN';
  btnZh.textContent = '简体中文';
  btnZh.addEventListener('click', () => {
    void onSelectLanguage('zh-CN');
  });

  const btnEn = doc.createElement('button');
  btnEn.id = 'lang-opt-en';
  btnEn.type = 'button';
  btnEn.className = 'lang-pill';
  btnEn.dataset.lang = 'en';
  btnEn.textContent = 'English';
  btnEn.addEventListener('click', () => {
    void onSelectLanguage('en');
  });

  group.append(btnZh, btnEn);
  row.append(titleEl, group);

  const errorEl = doc.createElement('p');
  errorEl.id = 'language-save-error';
  errorEl.className = 'settings-lang-error';
  errorEl.setAttribute('role', 'status');
  errorEl.hidden = true;
  section.append(row, errorEl);

  const sync = (lang: LanguageCode = language.language, saveError = languageSaveError): void => {
    languageSaveError = saveError;
    const isZh = lang === 'zh-CN';
    setAttr(btnZh, 'aria-pressed', String(isZh));
    setAttr(btnEn, 'aria-pressed', String(!isZh));
    btnZh.classList.toggle('is-active', isZh);
    btnEn.classList.toggle('is-active', !isZh);
    setHidden(errorEl, !saveError);
    if (saveError) setText(errorEl, t('languageSaveFailed'));
  };

  return {
    element: section,
    sync,
    localize: () => {
      setText(titleEl, t('languageSection'));
      setAttr(group, 'aria-label', t('languageSection'));
      setText(btnZh, t('languageZhLabel'));
      setText(btnEn, t('languageEnLabel'));
      sync(language.language, languageSaveError);
    },
  };
}
