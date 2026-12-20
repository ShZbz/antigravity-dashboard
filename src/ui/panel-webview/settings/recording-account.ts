import type { UsageAccountInfo } from '../../../contracts/index.ts';
import { sortAccounts } from '../../../shared/account-order.ts';
import { setAttr, setText } from '../../../shared/dom.ts';
import type { DashboardI18n } from '../../i18n/index.ts';
import { buildAccountIndexMap, formatAccountPlaceholder } from '../../shared/privacy.ts';

export interface RecordingAccountUiState {
  active: string | null;
  selected: string | null;
  localMode?: boolean;
  accounts: UsageAccountInfo[];
  hideAccountInfo?: boolean;
  busy?: boolean;
  error?: string | null;
  notice?: string | null;
}

export interface RecordingAccountSectionHandle {
  element: HTMLDivElement;
  sync: (next: Partial<RecordingAccountUiState>) => void;
  localize: () => void;
}

export function createRecordingAccountSection(params: {
  doc: Document;
  language: DashboardI18n;
  onSelectRecordingAccount?: (scope: string | null) => void | Promise<void>;
  onAddRecordingAccount?: (identifier: string) => void | Promise<void>;
}): RecordingAccountSectionHandle {
  const { doc, language, onSelectRecordingAccount, onAddRecordingAccount } = params;
  const t = language.t;

  const accountState: RecordingAccountUiState = {
    active: null,
    selected: null,
    localMode: false,
    accounts: [],
    hideAccountInfo: false,
    busy: false,
    error: null,
    notice: null,
  };

  const section = doc.createElement('div');
  section.className = 'settings-section settings-account-section';

  const copy = doc.createElement('div');
  copy.className = 'settings-copy';
  const titleEl = doc.createElement('span');
  titleEl.className = 'settings-row-title';
  const descEl = doc.createElement('span');
  descEl.className = 'settings-row-desc';
  copy.append(titleEl, descEl);

  const controls = doc.createElement('div');
  controls.className = 'settings-account-controls';

  const selectEl = doc.createElement('select');
  selectEl.id = 'recording-account-select';
  selectEl.className = 'settings-account-select';
  selectEl.addEventListener('change', () => {
    if (accountState.busy) return;
    const val = selectEl.value;
    void onSelectRecordingAccount?.(val === 'auto' || !val ? null : val);
  });

  const addToggle = doc.createElement('button');
  addToggle.id = 'recording-account-add-toggle';
  addToggle.type = 'button';
  addToggle.className = 'settings-account-btn';

  const addForm = doc.createElement('div');
  addForm.id = 'recording-account-add-form';
  addForm.className = 'settings-account-add-form';
  addForm.hidden = true;

  const inputEl = doc.createElement('input');
  inputEl.id = 'recording-account-input';
  inputEl.type = 'text';
  inputEl.className = 'settings-account-input';
  inputEl.autocomplete = 'off';

  const addActions = doc.createElement('div');
  addActions.className = 'settings-account-add-actions';

  const cancelBtn = doc.createElement('button');
  cancelBtn.id = 'recording-account-cancel-btn';
  cancelBtn.type = 'button';
  cancelBtn.className = 'settings-account-btn';

  const saveBtn = doc.createElement('button');
  saveBtn.id = 'recording-account-save-btn';
  saveBtn.type = 'button';
  saveBtn.className = 'settings-account-btn is-primary';

  const submitNewAccount = (): void => {
    if (accountState.busy) return;
    const raw = inputEl.value.trim();
    if (!raw) {
      inputEl.focus();
      return;
    }
    void Promise.resolve(onAddRecordingAccount?.(raw)).then(() => {
      inputEl.value = '';
      addForm.hidden = true;
    });
  };

  addToggle.addEventListener('click', () => {
    addForm.hidden = !addForm.hidden;
    if (!addForm.hidden) inputEl.focus();
  });
  cancelBtn.addEventListener('click', () => {
    inputEl.value = '';
    addForm.hidden = true;
  });
  saveBtn.addEventListener('click', submitNewAccount);
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitNewAccount();
    }
  });

  addActions.append(cancelBtn, saveBtn);
  addForm.append(inputEl, addActions);
  controls.append(selectEl, addToggle);

  const statusEl = doc.createElement('p');
  statusEl.id = 'recording-account-status';
  statusEl.className = 'settings-debug-status';
  statusEl.setAttribute('role', 'status');

  section.append(copy, controls, addForm, statusEl);

  const render = (): void => {
    const busy = Boolean(accountState.busy);
    selectEl.disabled = busy;
    addToggle.disabled = busy;
    saveBtn.disabled = busy;
    cancelBtn.disabled = busy;
    inputEl.disabled = busy;

    const realAccounts = sortAccounts((accountState.accounts || []).filter((a) => a && a.id && a.id !== 'all'));
    const hideAccountInfo = accountState.hideAccountInfo === true;
    const accountIndexMap = hideAccountInfo
      ? buildAccountIndexMap(realAccounts, [accountState.active, accountState.selected])
      : new Map<string, number>();
    const selectedKey = accountState.selected || 'auto';
    const sig = `${language.language}|${hideAccountInfo ? '1' : '0'}|${selectedKey}|${realAccounts
      .map((a) => `${a.id}:${hideAccountInfo ? accountIndexMap.get(a.id) ?? '' : a.email || a.name}:${Boolean(a.primary)}`)
      .join(',')}`;
    if (selectEl.dataset.sig !== sig) {
      selectEl.dataset.sig = sig;
      const autoOpt = doc.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = t('recordingAccountAuto');
      autoOpt.selected = selectedKey === 'auto';
      const opts = [autoOpt];
      for (const acc of realAccounts) {
        const opt = doc.createElement('option');
        opt.value = acc.id;
        const label = hideAccountInfo
          ? formatAccountPlaceholder(accountIndexMap.get(acc.id), language.language)
          : acc.email || acc.name || `Account (${acc.id.slice(0, 8)})`;
        const primarySuffix = acc.primary
          ? language.language === 'zh-CN'
            ? ' (主)'
            : ' (Primary)'
          : '';
        opt.textContent = `${label}${primarySuffix}`;
        opt.selected = acc.id === selectedKey;
        opts.push(opt);
      }
      selectEl.replaceChildren(...opts);
    } else if (selectEl.value !== selectedKey) {
      selectEl.value = selectedKey;
    }

    const selectedOptText =
      selectEl.selectedOptions?.[0]?.textContent?.trim() ||
      selectEl.options?.[selectEl.selectedIndex]?.textContent?.trim() ||
      '';
    selectEl.title = selectedOptText || t('recordingAccountTitle');

    const activeId = accountState.active || accountState.selected || null;
    const matched = activeId ? realAccounts.find((a) => a.id === activeId) : null;
    const activeLabel = hideAccountInfo
      ? activeId
        ? formatAccountPlaceholder(accountIndexMap.get(activeId), language.language)
        : '—'
      : matched?.email ||
        matched?.name ||
        (activeId ? `Account (${activeId.slice(0, 8)})` : '—');

    let tone = 'ready';
    let msg = accountState.selected
      ? t('recordingAccountStatusPinned', { account: activeLabel })
      : t('recordingAccountStatusAuto', { account: activeLabel });
    if (accountState.busy) {
      tone = 'saving';
      msg = t('debugLaunchSaving');
    } else if (accountState.error) {
      tone = 'error';
      msg = accountState.error;
    } else if (accountState.notice) {
      tone = 'ready';
      msg = accountState.notice;
    }
    statusEl.dataset.tone = tone;
    setText(statusEl, msg);
  };

  return {
    element: section,
    sync: (next) => {
      for (const key of Object.keys(next) as Array<keyof RecordingAccountUiState>) {
        (accountState as unknown as Record<string, unknown>)[key] = next[key];
      }
      render();
    },
    localize: () => {
      setText(titleEl, t('recordingAccountTitle'));
      setText(descEl, t('recordingAccountDesc'));
      setAttr(selectEl, 'aria-label', t('recordingAccountTitle'));
      setText(addToggle, t('recordingAccountAddBtn'));
      inputEl.placeholder = t('recordingAccountInputPlaceholder');
      setAttr(inputEl, 'aria-label', t('recordingAccountInputPlaceholder'));
      setText(saveBtn, t('recordingAccountSaveBtn'));
      setText(cancelBtn, t('recordingAccountCancelBtn'));
      render();
    },
  };
}
