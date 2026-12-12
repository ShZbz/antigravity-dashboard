import type { PreferencesSnapshot } from '../../../contracts/preferences.ts';
import { setAttr, setText } from '../../../shared/dom.ts';
import type { DashboardI18n } from '../../i18n/index.ts';

export interface DebugLaunchUiState {
  enabled: boolean;
  configured?: boolean;
  activePortPresent?: boolean;
  integrationState?: string | null;
  platform?: string | null;
  busy?: boolean;
  error?: string | null;
}

export interface DebugLaunchSectionHandle {
  element: HTMLDivElement;
  sync: (next: Partial<DebugLaunchUiState>) => void;
  syncFromPreferences: (prefs?: Partial<PreferencesSnapshot> | null) => void;
  localize: () => void;
}

export function createDebugLaunchSection(params: {
  doc: Document;
  language: DashboardI18n;
  initialEnabled: boolean;
  onToggleDebugLaunch: (nextEnabled: boolean) => void | Promise<void>;
}): DebugLaunchSectionHandle {
  const { doc, language, initialEnabled, onToggleDebugLaunch } = params;
  const t = language.t;

  const debugState: DebugLaunchUiState = {
    enabled: initialEnabled,
    configured: false,
    activePortPresent: false,
    integrationState: null,
    platform: null,
    busy: false,
    error: null,
  };

  const section = doc.createElement('div');
  section.className = 'settings-section settings-debug-section';

  const row = doc.createElement('div');
  row.className = 'settings-row';

  const copy = doc.createElement('div');
  copy.className = 'settings-copy';
  const titleEl = doc.createElement('span');
  titleEl.className = 'settings-row-title';
  const descEl = doc.createElement('span');
  descEl.className = 'settings-row-desc';
  copy.append(titleEl, descEl);

  const toggleBtn = doc.createElement('button');
  toggleBtn.id = 'debug-launch-toggle';
  toggleBtn.type = 'button';
  toggleBtn.className = 'settings-switch';
  toggleBtn.setAttribute('role', 'switch');
  toggleBtn.setAttribute('aria-checked', String(debugState.enabled));
  const thumb = doc.createElement('span');
  thumb.className = 'settings-switch-thumb';
  toggleBtn.append(thumb);
  toggleBtn.addEventListener('click', () => {
    if (debugState.busy) return;
    void onToggleDebugLaunch(!debugState.enabled);
  });

  row.append(copy, toggleBtn);
  const statusEl = doc.createElement('p');
  statusEl.id = 'debug-launch-status';
  statusEl.className = 'settings-debug-status';
  statusEl.setAttribute('role', 'status');
  section.append(row, statusEl);

  const renderStatus = (): void => {
    setAttr(toggleBtn, 'aria-checked', String(debugState.enabled));
    toggleBtn.disabled = Boolean(debugState.busy);
    toggleBtn.title = t('debugLaunchTitle');
    setAttr(toggleBtn, 'aria-label', t('debugLaunchTitle'));

    let tone = 'off';
    let msg = t('debugLaunchStatusOff');
    if (debugState.busy) {
      tone = 'saving';
      msg = t('debugLaunchSaving');
    } else if (debugState.error) {
      tone = 'error';
      msg = t('debugLaunchFailed');
    } else if (!debugState.enabled) {
      if (debugState.activePortPresent) {
        tone = 'ready';
        msg = t('debugLaunchStatusExternal');
      } else {
        tone = 'off';
        msg = t('debugLaunchStatusOff');
      }
    } else if (debugState.activePortPresent) {
      tone = 'ready';
      msg = t('debugLaunchStatusReady');
    } else if (debugState.platform === 'darwin') {
      tone = 'restart';
      msg = t('debugLaunchStatusRestartMac');
    } else {
      tone = 'restart';
      msg = t('debugLaunchStatusRestart');
    }

    statusEl.dataset.tone = tone;
    setText(statusEl, msg);
  };

  return {
    element: section,
    sync: (next) => {
      let changed = false;
      for (const key of Object.keys(next) as Array<keyof DebugLaunchUiState>) {
        const value = next[key];
        if (!Object.is(debugState[key], value)) {
          (debugState as unknown as Record<string, unknown>)[key] = value;
          changed = true;
        }
      }
      if (changed) renderStatus();
    },
    syncFromPreferences: (prefs) => {
      if (!prefs || typeof prefs !== 'object' || 'error' in prefs || debugState.busy) return;
      if ('debugLaunchEnabled' in prefs && typeof prefs.debugLaunchEnabled === 'boolean') {
        if (debugState.enabled !== prefs.debugLaunchEnabled) {
          debugState.enabled = prefs.debugLaunchEnabled;
          renderStatus();
        }
      }
    },
    localize: () => {
      setText(titleEl, t('debugLaunchTitle'));
      setText(descEl, t('debugLaunchDesc'));
      renderStatus();
    },
  };
}
