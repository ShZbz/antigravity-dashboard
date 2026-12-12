import {
  INLINE_CARD_KEYS,
  resolveHeaderQuotaVisible,
  resolveInlineCardVisibility,
  type InlineCardKey,
  type InlineCardVisibility,
  type PreferencesSnapshot,
  type PreferencesState,
} from '../../../contracts/preferences.ts';
import { setAttr, setHidden, setText } from '../../../shared/dom.ts';
import type { DashboardI18n } from '../../i18n/index.ts';

interface InlineCardToggleSpec {
  key: InlineCardKey;
  id: string;
  labelId: string;
  labelKey: 'inlineCardSpeedLabel' | 'inlineCardCacheLabel' | 'inlineCardContextLabel';
  hintKey: 'inlineCardSpeedHint' | 'inlineCardCacheHint' | 'inlineCardContextHint';
}

const INLINE_CARD_TOGGLE_SPECS: readonly InlineCardToggleSpec[] = [
  {
    key: 'inlineShowSpeed',
    id: 'inline-card-speed-toggle',
    labelId: 'inline-card-speed-label',
    labelKey: 'inlineCardSpeedLabel',
    hintKey: 'inlineCardSpeedHint',
  },
  {
    key: 'inlineShowCache',
    id: 'inline-card-cache-toggle',
    labelId: 'inline-card-cache-label',
    labelKey: 'inlineCardCacheLabel',
    hintKey: 'inlineCardCacheHint',
  },
  {
    key: 'inlineShowContext',
    id: 'inline-card-context-toggle',
    labelId: 'inline-card-context-label',
    labelKey: 'inlineCardContextLabel',
    hintKey: 'inlineCardContextHint',
  },
];

export interface InlineCardsSectionHandle {
  inlineCardsSection: HTMLDivElement;
  headerQuotaSection: HTMLDivElement;
  syncPreferences: (prefs?: Partial<PreferencesSnapshot> | null) => void;
  localize: () => void;
}

export function createInlineCardsSections(params: {
  doc: Document;
  language: DashboardI18n;
  initialPreferences?: Partial<PreferencesSnapshot> | null;
  onToggleInlineCard?: (
    key: InlineCardKey,
    nextEnabled: boolean,
  ) => PreferencesSnapshot | void | Promise<PreferencesSnapshot | void>;
  onToggleHeaderQuota?: (
    nextEnabled: boolean,
  ) => PreferencesSnapshot | void | Promise<PreferencesSnapshot | void>;
}): InlineCardsSectionHandle {
  const { doc, language, initialPreferences, onToggleInlineCard, onToggleHeaderQuota } = params;
  const t = language.t;
  const initialState =
    initialPreferences && !('error' in initialPreferences)
      ? (initialPreferences as Partial<PreferencesState>)
      : null;

  const inlineCardsState: InlineCardVisibility = resolveInlineCardVisibility(initialState);
  const inlineCardInFlight: Record<InlineCardKey, number> = {
    inlineShowSpeed: 0,
    inlineShowCache: 0,
    inlineShowContext: 0,
  };
  let inlineCardsError: string | null = null;
  let headerQuotaEnabled = resolveHeaderQuotaVisible(initialState?.inlineShowHeaderQuota, true);
  let headerQuotaInFlight = 0;
  let headerQuotaError: string | null = null;

  // Section 0: Independent Bottom-Bar Card Visibility Switches
  const inlineCardsSection = doc.createElement('div');
  inlineCardsSection.className = 'settings-section settings-inline-cards-section';

  const inlineCardsHead = doc.createElement('div');
  inlineCardsHead.className = 'settings-copy';
  const inlineCardsTitle = doc.createElement('span');
  inlineCardsTitle.className = 'settings-row-title';
  const inlineCardsDesc = doc.createElement('span');
  inlineCardsDesc.className = 'settings-row-desc';
  inlineCardsHead.append(inlineCardsTitle, inlineCardsDesc);

  const inlineCardsList = doc.createElement('div');
  inlineCardsList.id = 'inline-cards-toggles';
  inlineCardsList.className = 'settings-card-list';
  inlineCardsList.setAttribute('role', 'group');

  const inlineCardRefs = new Map<
    InlineCardKey,
    {
      nameEl: HTMLSpanElement;
      hintEl: HTMLSpanElement;
      toggleBtn: HTMLButtonElement;
      spec: InlineCardToggleSpec;
    }
  >();

  const inlineCardsStatusEl = doc.createElement('p');
  inlineCardsStatusEl.id = 'inline-cards-status';
  inlineCardsStatusEl.className = 'settings-debug-status';
  inlineCardsStatusEl.setAttribute('role', 'status');
  inlineCardsStatusEl.hidden = true;

  const renderInlineCards = (): void => {
    for (const spec of INLINE_CARD_TOGGLE_SPECS) {
      const ref = inlineCardRefs.get(spec.key);
      if (ref) setAttr(ref.toggleBtn, 'aria-checked', String(inlineCardsState[spec.key]));
    }
    const allOff =
      !inlineCardsState.inlineShowSpeed &&
      !inlineCardsState.inlineShowCache &&
      !inlineCardsState.inlineShowContext;
    if (inlineCardsError) {
      inlineCardsStatusEl.dataset.tone = 'error';
      setText(inlineCardsStatusEl, inlineCardsError);
      setHidden(inlineCardsStatusEl, false);
    } else if (allOff) {
      inlineCardsStatusEl.dataset.tone = 'off';
      setText(inlineCardsStatusEl, t('inlineCardsAllHiddenHint'));
      setHidden(inlineCardsStatusEl, false);
    } else {
      setText(inlineCardsStatusEl, '');
      setHidden(inlineCardsStatusEl, true);
    }
  };

  const syncInlineCardValues = (prefs?: Partial<PreferencesSnapshot> | null): void => {
    if (!prefs || typeof prefs !== 'object' || 'error' in prefs) return;
    const state = prefs as Partial<PreferencesState>;
    let changed = false;
    for (const key of INLINE_CARD_KEYS) {
      if (inlineCardInFlight[key] > 0) continue;
      if (key in state && typeof state[key] === 'boolean' && inlineCardsState[key] !== state[key]) {
        inlineCardsState[key] = state[key] as boolean;
        changed = true;
      }
    }
    if (changed) renderInlineCards();
  };

  for (const spec of INLINE_CARD_TOGGLE_SPECS) {
    const row = doc.createElement('div');
    row.className = 'settings-card-row';
    row.dataset.inlineCardKey = spec.key;

    const copy = doc.createElement('div');
    copy.className = 'settings-card-copy';
    const nameEl = doc.createElement('span');
    nameEl.id = spec.labelId;
    nameEl.className = 'settings-card-name';
    const hintEl = doc.createElement('span');
    hintEl.className = 'settings-card-hint';
    copy.append(nameEl, hintEl);

    const toggleBtn = doc.createElement('button');
    toggleBtn.id = spec.id;
    toggleBtn.type = 'button';
    toggleBtn.className = 'settings-switch';
    toggleBtn.setAttribute('role', 'switch');
    toggleBtn.setAttribute('aria-checked', String(inlineCardsState[spec.key]));
    toggleBtn.setAttribute('aria-labelledby', spec.labelId);
    const cardThumb = doc.createElement('span');
    cardThumb.className = 'settings-switch-thumb';
    toggleBtn.append(cardThumb);
    toggleBtn.addEventListener('click', () => {
      const prev = inlineCardsState[spec.key];
      const next = !prev;
      inlineCardsState[spec.key] = next;
      inlineCardsError = null;
      inlineCardInFlight[spec.key] += 1;
      renderInlineCards();
      void Promise.resolve(onToggleInlineCard?.(spec.key, next))
        .then((saved) => {
          inlineCardInFlight[spec.key] = Math.max(0, inlineCardInFlight[spec.key] - 1);
          if (saved && typeof saved === 'object' && !('error' in saved)) {
            syncInlineCardValues(saved);
          }
          renderInlineCards();
        })
        .catch(() => {
          inlineCardInFlight[spec.key] = Math.max(0, inlineCardInFlight[spec.key] - 1);
          if (inlineCardInFlight[spec.key] === 0) inlineCardsState[spec.key] = prev;
          inlineCardsError = t('inlineCardsSaveFailed');
          renderInlineCards();
        });
    });

    row.append(copy, toggleBtn);
    inlineCardsList.append(row);
    inlineCardRefs.set(spec.key, { nameEl, hintEl, toggleBtn, spec });
  }
  inlineCardsSection.append(inlineCardsHead, inlineCardsList, inlineCardsStatusEl);

  // Section 0b: Top-Right Header Quota Display Switch
  const headerQuotaSection = doc.createElement('div');
  headerQuotaSection.className = 'settings-section settings-header-quota-section';

  const headerQuotaRow = doc.createElement('div');
  headerQuotaRow.className = 'settings-row';

  const headerQuotaCopy = doc.createElement('div');
  headerQuotaCopy.className = 'settings-copy';
  const headerQuotaTitle = doc.createElement('span');
  headerQuotaTitle.id = 'header-quota-toggle-label';
  headerQuotaTitle.className = 'settings-row-title';
  const headerQuotaDesc = doc.createElement('span');
  headerQuotaDesc.className = 'settings-row-desc';
  headerQuotaCopy.append(headerQuotaTitle, headerQuotaDesc);

  const headerQuotaToggle = doc.createElement('button');
  headerQuotaToggle.id = 'header-quota-toggle';
  headerQuotaToggle.type = 'button';
  headerQuotaToggle.className = 'settings-switch';
  headerQuotaToggle.setAttribute('role', 'switch');
  headerQuotaToggle.setAttribute('aria-checked', String(headerQuotaEnabled));
  headerQuotaToggle.setAttribute('aria-labelledby', headerQuotaTitle.id);
  const headerQuotaThumb = doc.createElement('span');
  headerQuotaThumb.className = 'settings-switch-thumb';
  headerQuotaToggle.append(headerQuotaThumb);

  const headerQuotaStatusEl = doc.createElement('p');
  headerQuotaStatusEl.id = 'header-quota-status';
  headerQuotaStatusEl.className = 'settings-debug-status';
  headerQuotaStatusEl.setAttribute('role', 'status');
  headerQuotaStatusEl.hidden = true;

  const renderHeaderQuota = (): void => {
    setAttr(headerQuotaToggle, 'aria-checked', String(headerQuotaEnabled));
    if (headerQuotaError) {
      headerQuotaStatusEl.dataset.tone = 'error';
      setText(headerQuotaStatusEl, headerQuotaError);
      setHidden(headerQuotaStatusEl, false);
    } else {
      setText(headerQuotaStatusEl, '');
      setHidden(headerQuotaStatusEl, true);
    }
  };

  const syncHeaderQuotaValue = (prefs?: Partial<PreferencesSnapshot> | null): void => {
    if (!prefs || typeof prefs !== 'object' || 'error' in prefs || headerQuotaInFlight > 0) return;
    const state = prefs as Partial<PreferencesState>;
    if ('inlineShowHeaderQuota' in state && typeof state.inlineShowHeaderQuota === 'boolean') {
      if (headerQuotaEnabled !== state.inlineShowHeaderQuota) {
        headerQuotaEnabled = state.inlineShowHeaderQuota;
        renderHeaderQuota();
      }
    }
  };

  headerQuotaToggle.addEventListener('click', () => {
    const prev = headerQuotaEnabled;
    const next = !prev;
    headerQuotaEnabled = next;
    headerQuotaError = null;
    headerQuotaInFlight += 1;
    renderHeaderQuota();
    void Promise.resolve(onToggleHeaderQuota?.(next))
      .then((saved) => {
        headerQuotaInFlight = Math.max(0, headerQuotaInFlight - 1);
        if (saved && typeof saved === 'object' && !('error' in saved)) {
          syncHeaderQuotaValue(saved);
        }
        renderHeaderQuota();
      })
      .catch(() => {
        headerQuotaInFlight = Math.max(0, headerQuotaInFlight - 1);
        if (headerQuotaInFlight === 0) headerQuotaEnabled = prev;
        headerQuotaError = t('headerQuotaSaveFailed');
        renderHeaderQuota();
      });
  });

  headerQuotaRow.append(headerQuotaCopy, headerQuotaToggle);
  headerQuotaSection.append(headerQuotaRow, headerQuotaStatusEl);

  return {
    inlineCardsSection,
    headerQuotaSection,
    syncPreferences: (prefs) => {
      syncInlineCardValues(prefs);
      syncHeaderQuotaValue(prefs);
    },
    localize: () => {
      setText(inlineCardsTitle, t('inlineCardsTitle'));
      setText(inlineCardsDesc, t('inlineCardsDesc'));
      setAttr(inlineCardsList, 'aria-label', t('inlineCardsTitle'));
      for (const ref of inlineCardRefs.values()) {
        const label = t(ref.spec.labelKey);
        setText(ref.nameEl, label);
        setText(ref.hintEl, t(ref.spec.hintKey));
        ref.toggleBtn.title = label;
      }
      renderInlineCards();
      setText(headerQuotaTitle, t('headerQuotaTitle'));
      setText(headerQuotaDesc, t('headerQuotaDesc'));
      headerQuotaToggle.title = t('headerQuotaTitle');
      renderHeaderQuota();
    },
  };
}
