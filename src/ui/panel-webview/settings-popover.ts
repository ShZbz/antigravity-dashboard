import type { HostPrivacyConfig } from '../../contracts/ipc.ts';
import type {
  InlineCardKey,
  LanguageCode,
  PreferencesSnapshot,
  PreferencesUpdateInput,
  ThemeStyle,
} from '../../contracts/preferences.ts';
import { DEFAULT_THEME_STYLE, resolveThemeStyle } from '../../contracts/preferences.ts';
import { setAttr } from '../../shared/dom.ts';
import type { DashboardI18n } from '../i18n/index.ts';
import { createAnchoredPopover } from '../shared/anchored-popover.ts';
import { createFontScaleControls, type FontScaleValues } from '../shared/font-popover.ts';
import { resolveHostPrivacy } from '../shared/privacy.ts';
import { createDebugLaunchSection, type DebugLaunchUiState } from './settings/debug-launch.ts';
import { createInlineCardsSections } from './settings/inline-cards.ts';
import { createLanguageSection } from './settings/language.ts';
import {
  createRecordingAccountSection,
  type RecordingAccountUiState,
} from './settings/recording-account.ts';
import { createThemeStyleSection } from './settings/theme-style.ts';

export type { DebugLaunchUiState } from './settings/debug-launch.ts';
export type { RecordingAccountUiState } from './settings/recording-account.ts';

export interface SettingsPopoverOptions {
  trigger: HTMLButtonElement;
  mountRoot: HTMLElement;
  language: DashboardI18n;
  initialPreferences?: Partial<PreferencesSnapshot> | null;
  initialPrivacy?: HostPrivacyConfig | null;
  onFontChange: (update: PreferencesUpdateInput, nextState: FontScaleValues) => void | Promise<void>;
  onSelectLanguage: (lang: LanguageCode) => void | Promise<void>;
  onSelectThemeStyle?: (style: ThemeStyle) => void | Promise<void>;
  onToggleInlineCard?: (
    key: InlineCardKey,
    nextEnabled: boolean,
  ) => PreferencesSnapshot | void | Promise<PreferencesSnapshot | void>;
  onToggleHeaderQuota?: (
    nextEnabled: boolean,
  ) => PreferencesSnapshot | void | Promise<PreferencesSnapshot | void>;
  onToggleDebugLaunch: (nextEnabled: boolean) => void | Promise<void>;
  onRefreshDebugLaunch?: () => void | Promise<void>;
  onSelectRecordingAccount?: (scope: string | null) => void | Promise<void>;
  onAddRecordingAccount?: (identifier: string) => void | Promise<void>;
}

export interface SettingsPopoverHandle {
  element: HTMLDivElement;
  syncPreferences: (prefs?: Partial<PreferencesSnapshot> | null) => void;
  syncDebugLaunch: (next: Partial<DebugLaunchUiState>) => void;
  syncRecordingAccount: (next: Partial<RecordingAccountUiState>) => void;
  syncPrivacy: (privacy?: HostPrivacyConfig | null) => void;
  syncLanguage: (lang?: LanguageCode, saveError?: boolean) => void;
  syncThemeStyle: (style?: ThemeStyle, saveError?: boolean) => void;
  localize: () => void;
  close: () => void;
  dispose: () => void;
}

/**
 * Anchored gear-settings dropdown popover containing:
 * 0) Inline bottom-bar card visibility & top-right header quota switches
 * 1) Method 1 toggle (opt-in OS shortcut debug-flag injection, default OFF) + recording account selector
 * 2) Language selector (`zh-CN` / `en`)
 * 3) Font-size scale steppers (Usage modal, Sidebar, Bottom card)
 */
export function createSettingsPopover(options: SettingsPopoverOptions): SettingsPopoverHandle {
  const {
    trigger,
    mountRoot,
    language,
    onFontChange,
    onSelectLanguage,
    onSelectThemeStyle,
    onToggleInlineCard,
    onToggleHeaderQuota,
    onToggleDebugLaunch,
    onRefreshDebugLaunch,
    onSelectRecordingAccount,
    onAddRecordingAccount,
  } = options;
  const doc = trigger.ownerDocument;
  const t = language.t;

  const popover = doc.createElement('div');
  popover.id = 'settings-popover';
  popover.className = 'settings-popover';
  popover.setAttribute('popover', 'manual');
  popover.setAttribute('role', 'dialog');

  const mkDivider = (): HTMLDivElement => {
    const el = doc.createElement('div');
    el.className = 'settings-divider';
    return el;
  };

  const inlineCards = createInlineCardsSections({
    doc,
    language,
    initialPreferences: options.initialPreferences,
    onToggleInlineCard,
    onToggleHeaderQuota,
  });

  const debugLaunch = createDebugLaunchSection({
    doc,
    language,
    initialEnabled: Boolean(
      options.initialPreferences &&
        !('error' in options.initialPreferences) &&
        'debugLaunchEnabled' in options.initialPreferences &&
        options.initialPreferences.debugLaunchEnabled === true,
    ),
    onToggleDebugLaunch,
  });

  const recordingAccount = createRecordingAccountSection({
    doc,
    language,
    onSelectRecordingAccount,
    onAddRecordingAccount,
  });

  const themeStyleSection = createThemeStyleSection({
    doc,
    language,
    initialStyle:
      options.initialPreferences &&
      !('error' in options.initialPreferences) &&
      'themeStyle' in options.initialPreferences
        ? resolveThemeStyle(options.initialPreferences.themeStyle, DEFAULT_THEME_STYLE)
        : DEFAULT_THEME_STYLE,
    onSelectThemeStyle,
  });

  const langSection = createLanguageSection({
    doc,
    language,
    onSelectLanguage,
  });

  const fontSection = doc.createElement('div');
  fontSection.className = 'settings-section settings-font-section';
  const fontControls = createFontScaleControls({
    doc,
    mountRoot,
    getLanguage: () => language.language,
    initial: options.initialPreferences ?? null,
    onChange: onFontChange,
  });
  fontSection.append(fontControls.headElement, fontControls.rowsElement);

  popover.append(
    inlineCards.inlineCardsSection,
    mkDivider(),
    inlineCards.headerQuotaSection,
    mkDivider(),
    debugLaunch.element,
    mkDivider(),
    recordingAccount.element,
    mkDivider(),
    themeStyleSection.element,
    mkDivider(),
    langSection.element,
    mkDivider(),
    fontSection,
  );
  mountRoot.append(popover);

  let lastSyncedFontSig: string | null = null;

  const localize = (): void => {
    const title = t('settingsButton');
    setAttr(popover, 'aria-label', title);
    trigger.title = title;
    setAttr(trigger, 'aria-label', title);
    inlineCards.localize();
    debugLaunch.localize();
    recordingAccount.localize();
    themeStyleSection.localize();
    langSection.localize();
    fontControls.localize();
  };

  const syncPreferences = (prefs?: Partial<PreferencesSnapshot> | null): void => {
    if (!prefs || typeof prefs !== 'object' || 'error' in prefs) return;
    const p = prefs as Partial<{
      usageFontScale: unknown;
      sidebarFontScale: unknown;
      inlineFontScale: unknown;
    }>;
    const fontSig = `${p.usageFontScale ?? ''}|${p.sidebarFontScale ?? ''}|${p.inlineFontScale ?? ''}`;
    if (fontSig !== lastSyncedFontSig) {
      lastSyncedFontSig = fontSig;
      fontControls.sync(prefs);
    }
    inlineCards.syncPreferences(prefs);
    debugLaunch.syncFromPreferences(prefs);
    if ('themeStyle' in prefs) {
      themeStyleSection.sync(resolveThemeStyle(prefs.themeStyle, DEFAULT_THEME_STYLE), false);
    }
  };

  setAttr(trigger, 'aria-haspopup', 'dialog');
  setAttr(trigger, 'aria-expanded', 'false');
  setAttr(trigger, 'aria-controls', popover.id);

  const anchored = createAnchoredPopover({
    trigger,
    popover,
    doc,
    align: 'right',
    gap: 6,
    margin: 8,
    fallbackWidth: 276,
    useCssAnchor: true,
    setMaxHeight: true,
    clickMode: 'toggle',
    closeOnEscape: true,
    stopEscapePropagation: true,
    restoreFocusOnEscape: true,
    onBeforeOpen: () => {
      localize();
      fontControls.syncInputs();
    },
    onOpen: () => {
      void onRefreshDebugLaunch?.();
    },
  });

  localize();
  syncPreferences(options.initialPreferences);
  recordingAccount.sync({ hideAccountInfo: resolveHostPrivacy(options.initialPrivacy) });

  return {
    element: popover,
    syncPreferences,
    syncDebugLaunch: debugLaunch.sync,
    syncRecordingAccount: recordingAccount.sync,
    syncPrivacy: (privacy) => {
      recordingAccount.sync({ hideAccountInfo: resolveHostPrivacy(privacy) });
    },
    syncLanguage: langSection.sync,
    syncThemeStyle: themeStyleSection.sync,
    localize,
    close: () => anchored.close(false),
    dispose: () => {
      anchored.dispose();
      popover.remove();
    },
  };
}
