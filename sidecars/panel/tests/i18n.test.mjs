import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createPanelDashboardI18n } from '../../../src/ui/i18n/index.ts';

const create = createRequire(import.meta.url)('../../../compat/i18n.cjs');

test('English is the first-use default, regardless of browser/host language', () => {
  for (const initial of [undefined, null, '', 'zh', 'fr']) {
    const language = create(initial);
    assert.equal(language.language, 'en');
    assert.equal(language.t('cacheTitle'), 'Token usage');
  }
});

test('saved Chinese selection is restored and toggling translates text and countdowns immediately', () => {
  const language = create('zh-CN');
  const now = Date.parse('2026-10-06T08:00:00Z');
  assert.equal(language.t('cacheTitle'), 'Token 用量');
  assert.equal(language.countdown('2026-10-08T10:00:00Z', now), '2天 02:00:00');
  const saved = language.toggle();
  assert.equal(saved, 'en');
  assert.equal(create(saved).t('cacheTitle'), 'Token usage');
  assert.equal(language.countdown('2026-10-08T10:00:00Z', now), '2d 02:00:00');
  assert.equal(language.t('roundsSteps', { rounds: 2, steps: 6 }), '2 turns · 6 steps');
  assert.equal(language.t('contextUsed', { used: 42, remaining: 58 }), '42% used (58% left)');
  language.toggle();
  assert.equal(language.t('roundsSteps', { rounds: 2, steps: 6 }), '2轮 · 6步');
  assert.equal(language.t('contextUsed', { used: 42, remaining: 58 }), '42% 已用（剩余 58%）');
});

test('expired resets do not imply refilled quota in either language', () => {
  const language = create();
  const now = Date.parse('2026-10-06T08:00:00Z');
  assert.equal(language.countdown('2026-10-06T08:00:00Z', now), 'Waiting for refresh');
  language.toggle();
  assert.equal(language.countdown('2026-10-06T08:00:00Z', now), '等待刷新');
  assert.equal(language.countdown(null, now), '—');
});

test('English errors do not leak untranslated Chinese backend messages', () => {
  const language = create();
  assert.equal(language.errorMessage('请先打开 Antigravity'), 'Open Antigravity to connect.');
  assert.equal(
    language.errorMessage('Antigravity 接口 GetUserStatus 返回 401'),
    'Antigravity GetUserStatus returned HTTP 401.',
  );
  assert.equal(language.errorMessage('未知错误'), 'Statistics are temporarily unavailable.');
  language.toggle();
  assert.equal(language.errorMessage('请先打开 Antigravity'), '请先打开 Antigravity');
  assert.equal(language.errorMessage('Waiting to reconnect'), '等待控件重新连接');
});

test('shared compat/i18n.cjs exposes shared widget keys and omits panel-only timeline keys', () => {
  const en = create('en');
  const zh = create('zh-CN');
  for (const key of [
    'cacheTitle',
    'sessionAvgSpeed',
    'cacheHitRatio',
    'modelMixOther',
    'modelMixModelsCount',
    'reconnecting',
    'quotaNo5hTag',
  ]) {
    assert.notEqual(en.t(key), key, `Missing shared en translation for ${key}`);
    assert.notEqual(zh.t(key), key, `Missing shared zh-CN translation for ${key}`);
  }
  assert.equal(en.t('modelMixModelsCount', { count: 3 }), '3 models');
  assert.equal(zh.t('modelMixModelsCount', { count: 3 }), '3 个模型');
  // Panel-only keys stay out of compat/i18n.cjs to keep host-injected bundle lean
  assert.equal(en.t('timelineTitle'), 'timelineTitle');
  assert.equal(en.t('recordingAccountTitle'), 'recordingAccountTitle');
});

test('panel i18n bundle defines multi-model mix, opt-in timeline, and panel keys in both English and Chinese', () => {
  const en = createPanelDashboardI18n('en');
  const zh = createPanelDashboardI18n('zh-CN');
  const keys = [
    'modelMixTitle', 'modelMixMetricTotal', 'modelMixMetricOutput', 'modelMixMetricCalls',
    'modelMixScopeSession', 'modelMixScopeTask', 'modelRolePlan', 'modelRoleWorker', 'modelRoleSubagent', 'modelRoleModel',
    'modelCallsUnit', 'modelMixOther',
    'timelineTitle', 'timelinePrivacySummary', 'timelineEnable', 'timelineDisable', 'timelineClear',
    'timelineCleared', 'timelineEmpty', 'timelineTruncated', 'timelineSaveFailed', 'timelineClearFailed',
    'timelineLanePlan', 'timelineLaneWorker', 'timelineLaneToolsAgents',
    'timelineEventTurn', 'timelineEventPlan', 'timelineEventHandoff', 'timelineEventWorker',
    'timelineEventToolGroup', 'timelineEventSubagent', 'timelineEventModelSwitch', 'timelineEventError',
    'panelUnavailable', 'invalidData', 'recordingAccountTitle', 'debugLaunchTitle',
  ];
  for (const key of keys) {
    assert.notEqual(en.t(key), key, `Missing panel en translation for ${key}`);
    assert.notEqual(zh.t(key), key, `Missing panel zh-CN translation for ${key}`);
    assert.equal(en.t(key).includes('≥'), false);
    assert.equal(zh.t(key).includes('≥'), false);
  }
  assert.equal(en.t('modelCallsCount', { count: 8 }), '8 calls');
  assert.equal(zh.t('modelCallsCount', { count: 8 }), '8 次');
  assert.equal(en.t('modelMixModelsCount', { count: 3 }), '3 models');
  assert.equal(zh.t('modelMixModelsCount', { count: 3 }), '3 个模型');
  assert.equal(zh.errorMessage('The statistics panel cannot connect right now.'), '统计面板暂时无法连接');
  assert.equal(zh.errorMessage('Incompatible statistics data'), '统计数据格式不兼容');
});
