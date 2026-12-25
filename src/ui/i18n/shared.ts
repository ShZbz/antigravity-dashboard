// Slim shared i18n entrypoint compiled into compat/i18n.cjs.
// Contains only keys shared by the inline widget, quota rings, and host overlays.
import { createI18nFactory, type DashboardI18n } from './core.ts';
import { SHARED_EN_DICTIONARY } from './dictionary-shared-en.ts';
import { SHARED_ZH_DICTIONARY } from './dictionary-shared-zh.ts';

export type {
  ConnectPreferencesOptions,
  DashboardI18n,
  PreferencesController,
  RateNoteSpeedInput,
} from './core.ts';
export type { SharedI18nDictionary, SharedI18nKey } from './dictionary-shared-en.ts';

const createSharedFactory = createI18nFactory(SHARED_EN_DICTIONARY, SHARED_ZH_DICTIONARY);

export function createSharedDashboardI18n(initialLanguage?: unknown): DashboardI18n {
  return createSharedFactory(initialLanguage);
}

export default function createDashboardI18n(initialLanguage?: unknown): DashboardI18n {
  return createSharedFactory(initialLanguage);
}
