// Full panel i18n entrypoint (shared + panel-webview dictionaries) bundled into sidecars/panel/app.js.
import { createI18nFactory, type DashboardI18n } from './core.ts';
import { PANEL_EN_DICTIONARY } from './dictionary-panel-en.ts';
import { PANEL_ZH_DICTIONARY } from './dictionary-panel-zh.ts';
import { SHARED_EN_DICTIONARY } from './dictionary-shared-en.ts';
import { SHARED_ZH_DICTIONARY } from './dictionary-shared-zh.ts';

export type {
  ConnectPreferencesOptions,
  DashboardI18n,
  PreferencesController,
  RateNoteSpeedInput,
} from './core.ts';
export type { I18nDictionary, I18nKey } from './dictionary-en.ts';
export type { PanelI18nDictionary, PanelI18nKey } from './dictionary-panel-en.ts';
export type { SharedI18nDictionary, SharedI18nKey } from './dictionary-shared-en.ts';
export { createSharedDashboardI18n } from './shared.ts';

const PANEL_FULL_EN_DICTIONARY = { ...SHARED_EN_DICTIONARY, ...PANEL_EN_DICTIONARY } as const;
const PANEL_FULL_ZH_DICTIONARY = { ...SHARED_ZH_DICTIONARY, ...PANEL_ZH_DICTIONARY } as const;

const createPanelFactory = createI18nFactory(PANEL_FULL_EN_DICTIONARY, PANEL_FULL_ZH_DICTIONARY);

export function createPanelDashboardI18n(initialLanguage?: unknown): DashboardI18n {
  return createPanelFactory(initialLanguage);
}

export default function createDashboardI18n(initialLanguage?: unknown): DashboardI18n {
  return createPanelFactory(initialLanguage);
}
