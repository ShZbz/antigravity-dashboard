import type {
  HostPrivacyConfig,
  LanguageCode,
  PreferencesSnapshot,
  ProjectConversationDetail,
  ProjectUsageOverview,
  RuntimeBridgeApi,
  ThemeStyle,
  UsageBucketCounts,
  UsageDayBucket,
  UsageSummarySnapshot,
  UsageUserBucket,
} from '../../contracts/index.ts';
import type { CostCurrency, ModelPriceRate } from '../../shared/pricing.ts';

export type UsageTab = 'overview' | 'details';
export type UsageHeatMode = 'day' | 'week';
export type UsagePeriod = 'day' | 'week' | 'month' | 'custom';
export type UsageDimension = 'model' | 'user' | 'project';
export type ModelViewMode = 'simple' | 'detailed';
export type HourlyMode = 'combined' | 'today';
export type OverviewRange = '30d' | 'month' | 'all';
export type UsageMetricMode = 'tokens' | 'cost';
export type OverviewModelSort = 'cost' | 'tokens';
export type OverviewFocusKey = 'today' | 'week' | 'month' | 'total' | 'cache';

export interface OverviewLockedRange {
  from: string;
  to: string;
  label: string;
  kind: 'day' | 'week' | 'bucket';
}

export interface UsageDashboardLanguage {
  readonly language: LanguageCode;
}

export type UsageDisplayMode = 'modal' | 'fullpage';

export interface UsageDashboardOptions {
  root: ShadowRoot;
  language: UsageDashboardLanguage;
  setMarkup: (element: Element | ShadowRoot, markup: string) => void;
  displayMode?: UsageDisplayMode;
  hostLabel?: string;
  guideDismissed?: boolean;
  initialPreferences?: Partial<PreferencesSnapshot> | null;
  initialPrivacy?: HostPrivacyConfig | null;
  bridge?: Partial<RuntimeBridgeApi> | null;
  onDismissGuide: () => Promise<void>;
  onLanguage: (next: LanguageCode) => Promise<void>;
  onRefresh: () => Promise<void>;
  onAccountSwitched?: (usage: UsageSummarySnapshot) => void;
  onPreferencesSaved?: (prefs: PreferencesSnapshot) => void;
}

export interface UsageDashboardHandle {
  readonly isOpen: boolean;
  open(data: UsageSummarySnapshot | null | undefined, trigger: Element | null): void;
  update(data: UsageSummarySnapshot | null | undefined): void;
  showWaiting?(message?: string): void;
  restoreModal(): void;
  close(): void;
  syncGuideDismissed(): void;
  syncPreferences?(prefs: PreferencesSnapshot): void;
  syncPrivacy?(privacy?: HostPrivacyConfig | null): void;
  dispose(): void;
}

export interface UsageTotalsResult {
  from: string;
  to: string;
  models: Record<string, UsageBucketCounts>;
  modelVariants: Record<string, Record<string, UsageBucketCounts>>;
  users: Record<string, UsageUserBucket>;
  userModels?: Record<string, Record<string, UsageBucketCounts>>;
  projects?: Record<string, UsageBucketCounts>;
  projectModels?: Record<string, Record<string, UsageBucketCounts>>;
  legacyTokens: number;
  total: number;
  requests: number;
  requestsKnown?: boolean;
}

export interface UsageWindow extends Window {
  __agPulseUsageGuidePreview?: boolean;
  agPulseBridge?: RuntimeBridgeApi;
  agPulseHost?: RuntimeBridgeApi;
}

export interface UsageModalState {
  value: UsageSummarySnapshot | null;
  tab: UsageTab;
  heatMode: UsageHeatMode;
  period: UsagePeriod;
  year: string | null;
  anchor: string | null;
  selected: UsageTotalsResult | null;
  disabledModels: Set<string>;
  disabledUsers: Set<string>;
  disabledProjects: Set<string>;
  dimension: UsageDimension;
  projectOverview: ProjectUsageOverview | null;
  projectOverviewKey: string;
  projectLoading: boolean;
  projectError: string | null;
  selectedProjectKey: string | null;
  projectDetail: ProjectConversationDetail | null;
  projectDetailKey: string;
  projectDetailLoading: boolean;
  projectDetailError: string | null;
  activeConvId: string | null;
  modelViewMode: ModelViewMode;
  expandedModelGroups: Set<string>;
  hourlyMode: HourlyMode;
  lastKey: string;
  busy: boolean;
  opener: HTMLElement | null;
  showAllModels: boolean;
  selectedBar: UsageTotalsResult | null;
  hourlyExpanded: boolean;
  customStart: string;
  customEnd: string;
  disposed: boolean;
  accountKey: string | null;
  currentBuckets: UsageTotalsResult[];
  guideDismissed: boolean;
  guideSaving: boolean;
  guideError: boolean;
  guideSignature: string | null;
  lastManualSig: string;
  lastAccQueryKey: string;
  overviewRange: OverviewRange;
  overviewFocus: OverviewFocusKey;
  lastReturnedFocus: OverviewFocusKey | null;
  trendMetric: UsageMetricMode;
  overviewModelSort: OverviewModelSort;
  overviewLockedRange: OverviewLockedRange | null;
  heatMetric: UsageMetricMode;
  heatEndMonday: string | null;
  heatExpanded: boolean;
  chartMetric: UsageMetricMode;
  refreshError: string | null;
  costCurrency: CostCurrency;
  costExchangeRate: number;
  customModelPrices: Record<string, ModelPriceRate>;
  themeStyle: ThemeStyle;
  hideAccountInfo: boolean;
}

export interface UsageDomContext {
  root: ShadowRoot;
  dialog: HTMLDialogElement;
  view: ShadowRoot;
  page: HTMLElement;
  intro: HTMLElement;
  options: UsageDashboardOptions;
  state: UsageModalState;
  $: <T extends HTMLElement = HTMLElement>(id: string) => T | null;
  text: (id: string, value: string) => void;
  zh: () => boolean;
  w: (cn: string, en: string) => string;
  full: (n: number | null | undefined) => string;
  compactNum: (n: number | null | undefined) => string;
  formatMoney: (usd: number, opts?: { compact?: boolean; approx?: boolean; unpriced?: boolean }) => string;
  syncOverviewLink?: (source: 'trend' | 'models' | 'heatmap') => void;
}
