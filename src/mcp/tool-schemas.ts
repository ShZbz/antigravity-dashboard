// MCP tool definitions and public constants for Antigrative Dashboard.
import type { McpToolDefinition } from './protocol.ts';

export const USAGE_APP_RESOURCE_URI = 'ui://antigravity-pulse/usage.html';
export const USAGE_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const INITIAL_PAYLOAD_MAX_BYTES = 768 * 1024;
export const DEFAULT_IDLE_DISPOSE_MS = 90_000;

export type UsageActionName =
  | 'get_snapshot'
  | 'get_accounts'
  | 'switch_account'
  | 'get_recording_account'
  | 'set_recording_account'
  | 'add_account'
  | 'reassign_conversation'
  | 'add_manual_usage'
  | 'delete_manual_usage'
  | 'get_project_overview'
  | 'get_project_detail'
  | 'get_preferences'
  | 'set_preferences'
  | 'get_host_state';

export const PULSE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'open_usage_dashboard',
    title: 'Token Usage',
    description:
      'Open the interactive full-page Token Usage dashboard showing token activity heatmaps, daily/weekly/monthly charts, model/user/project breakdowns, and account management.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          description: "Optional account scope hash or 'all' (defaults to current view scope).",
        },
        force: {
          type: 'boolean',
          description: 'Force a fresh reload from disk before returning.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: USAGE_APP_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'global', title: 'Token Usage' }],
      },
    },
  },
  {
    name: 'query_usage_stats',
    title: 'Query Usage Stats',
    description:
      'Read-only query of recorded token usage totals and breakdown by period (today, week, month, custom) and dimension (model, user, project).',
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: ['today', 'week', 'month', 'custom'],
          description: "Aggregation period (default: 'month').",
        },
        from: {
          type: 'string',
          description: 'Optional start date YYYY-MM-DD (used with custom period or to override start).',
        },
        to: {
          type: 'string',
          description: 'Optional end date YYYY-MM-DD (used with custom period or to override end).',
        },
        dimension: {
          type: 'string',
          enum: ['model', 'user', 'project'],
          description: "Breakdown dimension (default: 'model').",
        },
        scope: {
          type: 'string',
          description: "Optional account scope hash or 'all' (default: current view scope).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_quota_and_session',
    title: 'Quota & Active Session',
    description:
      'Read-only query of current 5h/weekly model quotas, reset countdowns, and active session throughput (TPS), cache hit rate, and context window usage.',
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Optional conversation UUID to inspect (defaults to latest active session).',
        },
        force: {
          type: 'boolean',
          description: 'Force refresh against the local Antigravity server when available.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'pulse_usage_action',
    title: 'Pulse Usage Action',
    description:
      'Internal app-only multiplexed endpoint for the Token Usage MCP App UI (snapshots, accounts, manual entries, project drilldowns, and preferences).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'get_snapshot',
            'get_accounts',
            'switch_account',
            'get_recording_account',
            'set_recording_account',
            'add_account',
            'reassign_conversation',
            'add_manual_usage',
            'delete_manual_usage',
            'get_project_overview',
            'get_project_detail',
            'get_preferences',
            'set_preferences',
            'get_host_state',
          ],
          description: 'UI action identifier.',
        },
        payload: {
          type: 'object',
          description: 'Optional action-specific parameters.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];
