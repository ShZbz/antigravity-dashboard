// Type-only compatibility shim preserving `I18nKey` / `I18nDictionary` imports across panel modules.
import type { PanelI18nKey } from './dictionary-panel-en.ts';
import type { SharedI18nKey } from './dictionary-shared-en.ts';

export type I18nKey = SharedI18nKey | PanelI18nKey;
export type I18nDictionary = Record<I18nKey, string>;
