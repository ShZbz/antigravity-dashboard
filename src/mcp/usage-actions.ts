// Multiplexed action handler for the app-only `pulse_usage_action` MCP tool.
import type {
  AddAccountRequest,
  AddManualUsageRequest,
  DeleteManualUsageRequest,
  HostPrivacyConfig,
  HostThemeConfig,
  ManualUsageInput,
  PreferencesSnapshot,
  PreferencesUpdateInput,
  ReassignConversationRequest,
  SetRecordingAccountRequest,
  SwitchAccountRequest,
  UsageSummarySnapshot,
} from '../contracts/index.ts';
import type { PreferencesStore } from '../platform/preferences-store.ts';
import type { DesktopUsage, UsageLedger } from '../telemetry/ledger/index.ts';
import type { MetricsStore } from '../telemetry/store/index.ts';
import { errAction, isRecord, okAction, SCOPE_HASH, toPlainAccounts } from './formatters.ts';
import type { McpCallToolResult } from './protocol.ts';
import type { SidecarProxyClient, SidecarProxyResult } from './sidecar-proxy.ts';
import type { UsageActionName } from './tool-schemas.ts';

export type LedgerModule = typeof import('../telemetry/ledger/index.ts');

export interface UsageActionContext {
  tryProxy: <T>(
    invoke: (proxy: SidecarProxyClient) => Promise<SidecarProxyResult<T>>,
  ) => Promise<{ hit: true; data: T; rawBytes?: number } | { hit: false }>;
  getUsage: () => Promise<DesktopUsage>;
  getLedger: () => Promise<UsageLedger>;
  getPrefs: () => Promise<PreferencesStore>;
  getProfileDir: () => Promise<string>;
  getStoreCache: () => MetricsStore | null;
  loadLedgerModule: () => Promise<LedgerModule>;
  currentViewScope: () => string;
  buildUsageSnapshot: (force?: boolean) => Promise<UsageSummarySnapshot | null>;
  buildFullSnapshot: (force?: boolean) => Promise<{
    usage: UsageSummarySnapshot | null;
    preferences: PreferencesSnapshot;
    theme: HostThemeConfig;
    privacy: HostPrivacyConfig;
  }>;
  getHostState: () => Promise<{
    theme: HostThemeConfig;
    privacy: HostPrivacyConfig;
  }>;
  resolveScopeForWrite: (rawScope: unknown) => Promise<string>;
}

export async function dispatchUsageAction(
  ctx: UsageActionContext,
  args: Record<string, unknown>,
): Promise<McpCallToolResult> {
  const action = typeof args.action === 'string' ? args.action.trim() : '';
  const payload = isRecord(args.payload) ? args.payload : {};
  try {
    switch (action as UsageActionName) {
      case 'get_snapshot': {
        const scope = typeof payload.scope === 'string' && payload.scope.trim() ? payload.scope.trim() : null;
        const force = payload.force === true;
        const proxied = await ctx.tryProxy((proxy) => proxy.getUsageSnapshot({ scope, force }));
        const data = proxied.hit ? proxied.data : await ctx.buildFullSnapshot(force);
        return okAction('Loaded usage snapshot.', data);
      }
      case 'get_accounts': {
        const proxied = await ctx.tryProxy((proxy) => proxy.getAccounts());
        if (proxied.hit) {
          return okAction(`Loaded ${proxied.data.accounts.length} accounts.`, proxied.data);
        }
        const usage = await ctx.getUsage();
        const res = await usage.getAccounts();
        const data = {
          active: res.active ?? usage.viewScope ?? 'all',
          activeAccount: res.activeAccount ?? res.active ?? 'all',
          accounts: toPlainAccounts(res),
        };
        return okAction(`Loaded ${data.accounts.length} accounts.`, data);
      }
      case 'switch_account': {
        const proxied = await ctx.tryProxy((proxy) =>
          proxy.switchAccount(payload as SwitchAccountRequest),
        );
        if (proxied.hit) {
          return okAction(`Switched view scope to ${proxied.data.active}.`, proxied.data);
        }
        const usage = await ctx.getUsage();
        const data = await usage.switchAccount(payload as SwitchAccountRequest);
        if (payload.includeSnapshot === true) {
          const snap = await ctx.buildUsageSnapshot(false);
          return okAction(`Switched view scope to ${data.active}.`, { ...data, usage: snap });
        }
        return okAction(`Switched view scope to ${data.active}.`, data);
      }
      case 'get_recording_account': {
        const proxied = await ctx.tryProxy((proxy) => proxy.getRecordingAccount());
        if (proxied.hit) {
          return okAction('Loaded recording account state.', proxied.data);
        }
        const usage = await ctx.getUsage();
        const state = await usage.getRecordingAccountState();
        return okAction('Loaded recording account state.', {
          ...state,
          accounts: toPlainAccounts(state.accounts),
        });
      }
      case 'set_recording_account': {
        const proxied = await ctx.tryProxy((proxy) =>
          proxy.setRecordingAccount(payload as SetRecordingAccountRequest),
        );
        if (proxied.hit) {
          return okAction('Updated recording account.', proxied.data);
        }
        const usage = await ctx.getUsage();
        const state = await usage.setRecordingAccount(payload as SetRecordingAccountRequest);
        return okAction('Updated recording account.', {
          ...state,
          accounts: toPlainAccounts(state.accounts),
        });
      }
      case 'add_account': {
        const proxied = await ctx.tryProxy((proxy) => proxy.addAccount(payload as AddAccountRequest));
        if (proxied.hit) {
          return okAction(
            `Added account ${proxied.data.account?.name || proxied.data.active || 'account'}.`,
            proxied.data,
          );
        }
        const usage = await ctx.getUsage();
        const res = await usage.addLocalAccount(payload as AddAccountRequest);
        return okAction(`Added account ${res.account.name}.`, {
          ...res,
          accounts: toPlainAccounts(res.accounts),
        });
      }
      case 'reassign_conversation': {
        const proxied = await ctx.tryProxy((proxy) =>
          proxy.reassignConversation(payload as unknown as ReassignConversationRequest),
        );
        if (proxied.hit) {
          return okAction(`Reassigned ${proxied.data.reassigned} conversation(s).`, proxied.data);
        }
        const usage = await ctx.getUsage();
        const res = await usage.reassignConversation(payload as unknown as ReassignConversationRequest);
        return okAction(`Reassigned ${res.reassigned} conversation(s).`, res);
      }
      case 'add_manual_usage': {
        const proxied = await ctx.tryProxy((proxy) => proxy.addManualUsage(payload));
        if (proxied.hit) {
          return okAction(`Recorded manual usage entry ${proxied.data.id}.`, proxied.data);
        }
        const req = payload as AddManualUsageRequest;
        const scope = await ctx.resolveScopeForWrite(req.scope);
        const usage = await ctx.getUsage();
        const entry = await usage.addManualUsage(scope, (req.data || req) as ManualUsageInput);
        return okAction(`Recorded manual usage entry ${entry.id}.`, entry);
      }
      case 'delete_manual_usage': {
        const req = payload as unknown as DeleteManualUsageRequest;
        const id = typeof req === 'string' ? req : typeof req?.id === 'string' ? req.id : '';
        const proxied = await ctx.tryProxy((proxy) => proxy.deleteManualUsage(payload));
        if (proxied.hit) {
          const deleted = Boolean(proxied.data?.deleted);
          return okAction(
            deleted ? `Deleted manual usage entry ${id}.` : `Manual usage entry ${id} not found.`,
            deleted,
          );
        }
        const rawScope = typeof req === 'object' && req !== null ? req.scope : '';
        const usage = await ctx.getUsage();
        let deleted = false;
        if (typeof rawScope === 'string' && SCOPE_HASH.test(rawScope)) {
          deleted = await usage.deleteManualUsage(rawScope, id);
        } else if (!rawScope || rawScope === 'all') {
          const ledger = await ctx.getLedger();
          const dirs = await ledger.scopeDirectories();
          for (const dir of dirs) {
            if (await usage.deleteManualUsage(dir, id)) {
              deleted = true;
              break;
            }
          }
        } else {
          deleted = await usage.deleteManualUsage(rawScope, id);
        }
        return okAction(deleted ? `Deleted manual usage entry ${id}.` : `Manual usage entry ${id} not found.`, deleted);
      }
      case 'get_project_overview': {
        const proxied = await ctx.tryProxy((proxy) =>
          proxy.getProjectOverview({
            scope: typeof payload.scope === 'string' ? payload.scope : null,
            from: typeof payload.from === 'string' ? payload.from : undefined,
            to: typeof payload.to === 'string' ? payload.to : undefined,
            timeZone: typeof payload.timeZone === 'string' ? payload.timeZone : undefined,
          }),
        );
        if (proxied.hit) {
          return okAction(`Loaded ${proxied.data.projects.length} project(s).`, proxied.data);
        }
        const [ledgerMod, ledger, profileDir] = await Promise.all([
          ctx.loadLedgerModule(),
          ctx.getLedger(),
          ctx.getProfileDir(),
        ]);
        const data = await ledgerMod.queryProjectUsageOverview({
          ledger,
          store: ctx.getStoreCache() ?? undefined,
          profileDir,
          scope: typeof payload.scope === 'string' ? payload.scope : ctx.currentViewScope(),
          from: typeof payload.from === 'string' ? payload.from : undefined,
          to: typeof payload.to === 'string' ? payload.to : undefined,
          timeZone: typeof payload.timeZone === 'string' ? payload.timeZone : undefined,
        });
        return okAction(`Loaded ${data.projects.length} project(s).`, data);
      }
      case 'get_project_detail': {
        const projectKey = typeof payload.projectKey === 'string' ? payload.projectKey.trim() : '';
        const proxied = await ctx.tryProxy((proxy) =>
          proxy.getProjectDetail({
            projectKey,
            scope: typeof payload.scope === 'string' ? payload.scope : null,
            from: typeof payload.from === 'string' ? payload.from : undefined,
            to: typeof payload.to === 'string' ? payload.to : undefined,
            timeZone: typeof payload.timeZone === 'string' ? payload.timeZone : undefined,
          }),
        );
        if (proxied.hit) {
          return okAction(
            `Loaded ${proxied.data.conversations.length} conversation(s) for ${proxied.data.projectName}.`,
            proxied.data,
          );
        }
        if (!projectKey) throw new Error('projectKey is required');
        const [ledgerMod, ledger, profileDir] = await Promise.all([
          ctx.loadLedgerModule(),
          ctx.getLedger(),
          ctx.getProfileDir(),
        ]);
        const data = await ledgerMod.queryProjectConversationDetail({
          ledger,
          store: ctx.getStoreCache() ?? undefined,
          profileDir,
          projectKey,
          scope: typeof payload.scope === 'string' ? payload.scope : ctx.currentViewScope(),
          from: typeof payload.from === 'string' ? payload.from : undefined,
          to: typeof payload.to === 'string' ? payload.to : undefined,
          timeZone: typeof payload.timeZone === 'string' ? payload.timeZone : undefined,
        });
        return okAction(`Loaded ${data.conversations.length} conversation(s) for ${data.projectName}.`, data);
      }
      case 'get_preferences': {
        const proxied = await ctx.tryProxy((proxy) => proxy.getPreferences());
        if (proxied.hit) {
          return okAction('Loaded preferences.', proxied.data);
        }
        const prefs = await ctx.getPrefs();
        const data = await prefs.snapshot();
        return okAction('Loaded preferences.', data);
      }
      case 'set_preferences': {
        const proxied = await ctx.tryProxy((proxy) =>
          proxy.setPreferences(payload as PreferencesUpdateInput),
        );
        if (proxied.hit) {
          return okAction('Saved preferences.', proxied.data);
        }
        const prefs = await ctx.getPrefs();
        const saved = await prefs.set(payload as PreferencesUpdateInput);
        ctx.getStoreCache()?.setModelTimelineEnabled(saved.modelTimelineEnabled === true);
        return okAction('Saved preferences.', saved);
      }
      case 'get_host_state': {
        const proxied = await ctx.tryProxy((proxy) => proxy.getHostState());
        const data = proxied.hit ? proxied.data : await ctx.getHostState();
        return okAction('Loaded host state.', data);
      }
      default:
        throw new Error(`Unknown pulse_usage_action: ${action || '(empty)'}`);
    }
  } catch (error) {
    return errAction(error);
  }
}
