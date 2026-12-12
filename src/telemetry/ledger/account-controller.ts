import type { UsageLedger } from './summary.ts';
import type { DesktopUsageStore } from './backfill-sync.ts';
import { HASH_RE, type UsageAccountsResult } from './types.ts';

export interface RecordingAccountState {
  active: string | null;
  selected: string | null;
  localMode: boolean;
  accounts: UsageAccountsResult;
}

export interface AddLocalAccountResult {
  success: true;
  account: { id: string; name: string; email?: string | null; primary?: boolean; active: boolean };
  active: string | null;
  selected: string | null;
  accounts: UsageAccountsResult;
}

export interface ReassignConversationResult {
  success: true;
  reassigned: number;
  targetScope: string;
  conversationIds: string[];
}

export interface SwitchAccountResult {
  success: true;
  active: string;
  activeAccount: string;
}

export interface AccountControllerHost {
  readonly store: DesktopUsageStore;
  readonly ledger: UsageLedger;
  viewScope: string;
  lastSync: number;
}

export async function getAccountsState(host: AccountControllerHost): Promise<UsageAccountsResult> {
  host.ledger.touchUsageActivity?.(Date.now());
  return await host.ledger.getAccounts(host.viewScope || 'all');
}

export async function getRecordingAccountState(
  host: AccountControllerHost,
): Promise<RecordingAccountState> {
  host.ledger.touchUsageActivity?.(Date.now());
  const [selected, accounts] = await Promise.all([
    host.ledger.getActiveLocalAccount(),
    host.ledger.getAccounts(host.store?.identity || null),
  ]);
  return {
    active: host.store?.identity || selected || null,
    selected,
    localMode: Boolean((host.store as { localFallbackActive?: boolean } | null)?.localFallbackActive),
    accounts,
  };
}

export async function setRecordingAccountState(
  host: AccountControllerHost,
  target: string | { scope?: string | null; account?: string | null; id?: string | null } | null | undefined,
): Promise<RecordingAccountState> {
  const raw =
    typeof target === 'string'
      ? target
      : target && typeof target === 'object'
        ? (target.scope ?? target.account ?? target.id ?? null)
        : null;
  const scope = raw === '' || raw === 'auto' ? null : raw;
  if (scope !== null && !HASH_RE.test(scope)) throw new Error('Invalid account scope');
  const saved = await host.ledger.setActiveLocalAccount(scope);
  const storeMut = host.store as { setLocalIdentity?: (next: string | null) => boolean } | null;
  if (saved) {
    storeMut?.setLocalIdentity?.(saved);
  } else if (scope === null) {
    storeMut?.setLocalIdentity?.(null);
  }
  host.lastSync = 0;
  return getRecordingAccountState(host);
}

export async function addLocalAccountState(
  host: AccountControllerHost,
  input: { email?: string; name?: string; identifier?: string; activate?: boolean },
): Promise<AddLocalAccountResult> {
  const created = await host.ledger.createLocalAccount(input);
  const activate = input?.activate !== false;
  if (activate) {
    const storeMut = host.store as { setLocalIdentity?: (next: string | null) => boolean } | null;
    storeMut?.setLocalIdentity?.(created.id);
    host.lastSync = 0;
  }
  const state = await getRecordingAccountState(host);
  return {
    success: true,
    account: created,
    active: state.active,
    selected: state.selected,
    accounts: state.accounts,
  };
}

export async function reassignConversationState(
  host: AccountControllerHost,
  input: {
    conversationId?: string;
    conversationIds?: string[];
    targetScope: string;
  },
): Promise<ReassignConversationResult> {
  const ids = [
    ...(Array.isArray(input?.conversationIds) ? input.conversationIds : []),
    ...(typeof input?.conversationId === 'string' ? [input.conversationId] : []),
  ];
  const result = await host.ledger.reassignConversationOwnership(ids, input?.targetScope || '');
  return { success: true, ...result };
}

export function switchAccountViewScope(
  host: AccountControllerHost,
  target: string | { account?: string; id?: string; accountKey?: string } | null | undefined,
): SwitchAccountResult {
  const scope = typeof target === 'string' ? target : target?.account || target?.id || target?.accountKey;
  if (!scope || (scope !== 'all' && !HASH_RE.test(scope))) throw new Error('Invalid account scope');
  host.viewScope = scope;
  return { success: true, active: scope, activeAccount: host.store?.identity || scope };
}
