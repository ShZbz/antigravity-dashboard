export interface SqliteSubagentSpec {
  typeName?: string;
  role?: string;
  inherit?: boolean;
  model?: string;
  modelTier?: string;
}

export interface SqliteConversationMeta {
  createdAt?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  nestingDepth?: number;
  subagentSpec?: SqliteSubagentSpec;
  stepCount?: number;
}

export interface SqliteConversationSummaryRow {
  conversationId: string;
  title: string;
  preview: string;
  lastModifiedTime: number;
  workspaceUris: string;
  projectId: string;
  parentConversationId: string;
  source: string;
  agentName: string;
}

export interface SqliteContextBreakdownPayload {
  estimatedTokensUsed?: number;
  maxContextTokens?: number;
  createdAt?: string;
  breakdown?: unknown;
}

export type SnapshotStatusKind = 'running' | 'settled' | 'unknown';
export type SnapshotTransition = 'unchanged' | 'modified' | 'newly_settled' | 'newly_discovered';

export interface SessionDescriptorInput {
  cascadeId: string;
  mtimeMs: number;
  sizeBytes: number;
  stepCount: number;
  lastUserInputStepIndex: number;
  status: string;
  prevFingerprint?: string | null;
  prevSettled?: boolean | null;
}

export interface SessionDiffItem {
  cascadeId: string;
  fingerprint: string;
  statusKind: SnapshotStatusKind;
  transition: SnapshotTransition;
  needsPoll: boolean;
  preferSqlite: boolean;
}

export interface SnapshotDiffOutput {
  dirtyIds: string[];
  newlySettledIds: string[];
  runningIds: string[];
  items: SessionDiffItem[];
}

export interface LedgerTzTransition {
  atMs: number;
  offsetSecs: number;
}

export interface LedgerSummaryQuery {
  directory: string;
  scope: string;
  nowMs: number;
  today: string;
  timeZone: string;
  source: string;
  knownAccounts: Record<string, unknown>;
  fallbackScope?: string | null;
  fixedOffsetSecs?: number | null;
  tzMinMs?: number | null;
  tzMaxMs?: number | null;
  tzTransitions?: LedgerTzTransition[] | null;
  dirtyRelPaths?: string[];
}

export interface LedgerProjectModelCounts {
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  requests: number;
}

export interface LedgerProjectDayBucket {
  date: string;
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  requests: number;
  maxAt: number;
  models?: Record<string, LedgerProjectModelCounts>;
}

export interface LedgerProjectUnknownBucket {
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  requests: number;
  models?: Record<string, LedgerProjectModelCounts>;
}

export interface LedgerProjectFileSummary {
  fileHash: string;
  docId: string;
  source: string;
  projectName: string;
  note: string;
  days: LedgerProjectDayBucket[];
  unknown?: LedgerProjectUnknownBucket;
}

export interface LedgerProjectSummariesResult {
  scope: string;
  timeZone: string;
  files: LedgerProjectFileSummary[];
  dedupVersion?: number;
}

export interface LedgerSharedProjectQuery {
  directory: string;
  scope: string;
  timeZone: string;
  fixedOffsetSecs?: number | null;
  tzMinMs?: number | null;
  tzMaxMs?: number | null;
  tzTransitions?: LedgerTzTransition[] | null;
  zeroAtDate: string;
  knownAccounts: Record<string, unknown>;
  fallbackScope?: string | null;
  targetHashes?: string[] | null;
  dirtyRelPaths?: string[];
  includeAll?: boolean;
}

export interface ReleaseNativeCachesResult {
  released: boolean;
  mode: 'soft' | 'full';
  ledgerCleared: boolean;
  projectCleared: boolean;
  sharedCacheClosed?: boolean;
}

export interface SanitizerPatternInput {
  pattern: string;
  flags?: string;
  label: string;
}

export interface AuditOpenSourcePrivacyOptions {
  rootDir: string;
  files?: readonly string[];
  excludedDirs: readonly string[];
  excludedRelFiles: readonly string[];
  excludedSuffixes: readonly string[];
  textExtensions: readonly string[];
  patterns: readonly SanitizerPatternInput[];
}

export interface AuditOpenSourcePrivacyResult {
  checked: number;
  findings: string[];
}

export interface SyncAndAuditOpenSourceOptions {
  sourceDir: string;
  destDir: string;
  excludedDirs: readonly string[];
  excludedRelFiles: readonly string[];
  excludedSuffixes: readonly string[];
  textExtensions: readonly string[];
  patterns: readonly SanitizerPatternInput[];
}

export interface SyncAndAuditOpenSourceResult {
  exported: number;
  checked: number;
  findings: string[];
}

export interface PulseAccelAddon {
  extractSqliteUsageRecordsJson(dbPath: string, conversationId: string): string | null;
  readSqliteTrajectoryJson(
    dbPath: string,
    conversationId: string,
    modelTimelineEnabled: boolean,
    maxOutputBytes?: number,
  ): string | null;
  readSqliteConversationMetaJson(dbPath: string, conversationId: string): string | null;
  readSqliteConversationSummariesJson?: (dbPath: string) => string | null;
  readSqliteContextBreakdownJson?: (dbPath: string) => string | null;
  diffSessionSnapshotsJson?: (inputsJson: string) => string | null;
  queryUsageLedgerSummaryJson?: (queryJson: string) => string | null;
  readLedgerSharedProjectSummariesJson?: (queryJson: string) => string | null;
  releaseNativeCachesJson?: (mode: string) => string | null;
  auditOpenSourcePrivacyJson?: (optionsJson: string) => string | null;
  syncAndAuditOpenSourceJson?: (optionsJson: string) => string | null;
  rotateLogTailJson?: (logPath: string, maxBytes: number, keepLines: number) => string | null;
  coalesceSwimlanesJson?: (inputJson: string) => string | null;
  discoverWin32ProcessesJson?: () => string | null;
  scanTranscriptFileJson?: (inputJson: string) => string | null;
}
