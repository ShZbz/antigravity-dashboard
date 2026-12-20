import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readHostPrivacy } from '../../../compat/host-theme.mjs';
import {
  compareAccountEntries,
  sortAccounts,
  sortUsageUserKeys,
} from '../../../src/shared/account-order.ts';
import {
  buildAccountIndexMap,
  buildProjectIndexMap,
  buildUsageAccountIndexMap,
  formatAccountPlaceholder,
  formatManualNote,
  formatManualProjectName,
  formatProjectDisplayName,
  formatSessionPlaceholder,
  formatSubagentPlaceholder,
  resolveHostPrivacy,
  sortProjectsForDisplay,
} from '../../../src/ui/shared/privacy.ts';

test('readHostPrivacy reads only hideAccountInfo, reacts to updates, and never modifies app_storage.json', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ag-privacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'app_storage.json');

  const baseData = {
    'agy.onboarding.lastLoginUsername': 'alice@example.com',
    hideAccountInfo: 'false',
    runInBackground: 'true',
  };
  await writeFile(file, JSON.stringify(baseData));
  assert.deepEqual(await readHostPrivacy({ file }), { hideAccountInfo: false });
  // Ensure unrelated keys are never leaked
  assert.deepEqual(Object.keys(await readHostPrivacy({ file })), ['hideAccountInfo']);

  // String 'true' (Antigravity's actual format in app_storage.json)
  const enabledData = { ...baseData, hideAccountInfo: 'true' };
  await writeFile(file, JSON.stringify(enabledData));
  assert.deepEqual(await readHostPrivacy({ file }), { hideAccountInfo: true });

  // Boolean true / false also supported
  await writeFile(file, JSON.stringify({ hideAccountInfo: true }));
  assert.deepEqual(await readHostPrivacy({ file }), { hideAccountInfo: true });
  await writeFile(file, JSON.stringify({ hideAccountInfo: false }));
  assert.deepEqual(await readHostPrivacy({ file }), { hideAccountInfo: false });

  // Missing key defaults to false
  await writeFile(file, JSON.stringify({ runInBackground: 'true' }));
  assert.deepEqual(await readHostPrivacy({ file }), { hideAccountInfo: false });

  // Verify read-only behavior
  const rawAfter = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(rawAfter, { runInBackground: 'true' });

  // Malformed JSON fails safe to false
  await writeFile(file, '{broken-json');
  assert.deepEqual(await readHostPrivacy({ file }), { hideAccountInfo: false });
});

test('readHostPrivacy handles missing, unreadable, BOM, and oversized files safely', async () => {
  assert.deepEqual(
    await readHostPrivacy({
      read: async () => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
    }),
    { hideAccountInfo: false },
  );
  assert.deepEqual(
    await readHostPrivacy({
      read: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    }),
    { hideAccountInfo: false },
  );
  assert.deepEqual(
    await readHostPrivacy({
      read: async () => `\uFEFF${JSON.stringify({ hideAccountInfo: 'true' })}`,
    }),
    { hideAccountInfo: true },
  );
  assert.deepEqual(
    await readHostPrivacy({
      read: async () => ' '.repeat(16 * 1024 * 1024 + 16),
    }),
    { hideAccountInfo: false },
  );
});

test('shared privacy helpers assign deterministic stable indices across accounts, projects, sessions, and notes', () => {
  assert.equal(resolveHostPrivacy(undefined), false);
  assert.equal(resolveHostPrivacy({ hideAccountInfo: false }), false);
  assert.equal(resolveHostPrivacy({ hideAccountInfo: true }), true);

  const accounts = [
    { id: 'all', name: '全部账号 (汇总)', active: true },
    { id: 'bbbb2222', name: 'vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data', email: 'vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data', primary: false, active: false },
    { id: 'zzzz9999', name: 'Alice', email: 'alice@example.com', primary: true, active: false },
    { id: 'aaaa1111', name: 'Bob', email: 'bob@example.com', primary: false, active: false },
  ];

  // Primary account always gets #1; non-primary accounts sorted deterministically by ID
  const idxMap = buildAccountIndexMap(accounts, ['legacy', 'aaaa1111']);
  assert.equal(idxMap.get('zzzz9999'), 1);
  assert.equal(idxMap.get('aaaa1111'), 2);
  assert.equal(idxMap.get('bbbb2222'), 3);
  assert.equal(idxMap.has('all'), false);
  assert.equal(idxMap.has('legacy'), false);

  // Usage snapshot index map matches sidebar account index map identically
  const usageMap = buildUsageAccountIndexMap({ accounts, users: ['legacy', 'bbbb2222', 'zzzz9999', 'aaaa1111'] });
  assert.deepEqual([...usageMap.entries()], [...idxMap.entries()]);

  assert.equal(formatAccountPlaceholder(1, 'zh-CN'), '账号 1');
  assert.equal(formatAccountPlaceholder(2, 'en'), 'Account 2');
  assert.equal(formatAccountPlaceholder(undefined, 'zh-CN'), '已隐藏账号');
  assert.equal(formatAccountPlaceholder(undefined, 'en'), 'Hidden account');

  const projects = [
    { projectKey: 'ws:secret-app', name: 'secret-app', kind: 'project' },
    { projectKey: 'cli', name: 'cli', kind: 'cli' },
    { projectKey: 'conversations', name: 'conversations', kind: 'conversations' },
    { projectKey: 'remote:gpu-cluster', name: 'GPU-Cluster', kind: 'remote' },
  ];
  const manuals = [
    { projectName: 'GPU-Cluster', note: 'ssh secret' },
    { projectName: 'manual-only-proj', note: '   ' },
  ];
  const projMap = buildProjectIndexMap(projects, manuals);

  // Synthetic buckets stay unmasked
  assert.equal(
    formatProjectDisplayName({ projectKey: 'cli', name: 'cli', kind: 'cli', hideAccountInfo: true, projectIndexMap: projMap, lang: 'zh-CN' }),
    'cli',
  );
  assert.equal(
    formatProjectDisplayName({ projectKey: 'conversations', name: 'conversations', kind: 'conversations', hideAccountInfo: true, projectIndexMap: projMap, lang: 'zh-CN' }),
    'conversations',
  );
  // Real projects get stable indices
  assert.equal(
    formatProjectDisplayName({ projectKey: 'ws:secret-app', name: 'secret-app', kind: 'project', hideAccountInfo: true, projectIndexMap: projMap, lang: 'zh-CN' }),
    '项目 1',
  );
  assert.equal(
    formatProjectDisplayName({ projectKey: 'remote:gpu-cluster', name: 'GPU-Cluster', kind: 'remote', hideAccountInfo: true, projectIndexMap: projMap, lang: 'en' }),
    'Project 2',
  );
  // Manual entry matching remote project gets the exact same Project #2 index; manual-only gets #3
  assert.equal(formatManualProjectName('GPU-Cluster', true, projMap, 'zh-CN'), '项目 2');
  assert.equal(formatManualProjectName('manual-only-proj', true, projMap, 'zh-CN'), '项目 3');
  assert.equal(formatManualProjectName('', true, projMap, 'zh-CN'), '—');

  // Notes
  assert.equal(formatManualNote('ssh secret', true, 'zh-CN'), '已隐藏');
  assert.equal(formatManualNote('ssh secret', true, 'en'), 'Hidden');
  assert.equal(formatManualNote('   ', true, 'zh-CN'), '—');
  assert.equal(formatManualNote('ssh secret', false, 'zh-CN'), 'ssh secret');

  // Sessions & subagents
  assert.equal(formatSessionPlaceholder(1, 'zh-CN'), '会话 1');
  assert.equal(formatSessionPlaceholder(1, 'en'), 'Session 1');
  assert.equal(formatSubagentPlaceholder(2, 'zh-CN'), '子代理 2');
  assert.equal(formatSubagentPlaceholder(2, 'en'), 'Subagent 2');
});

test('canonical account ordering places primary first, normal accounts alphabetically (0-9 then A-Z), Vertex last, and legacy after Vertex', () => {
  // Deliberately pick adversarial IDs whose hash order contradicts canonical display order
  const accounts = [
    { id: '1111vertex', name: 'vertex:C:\\Users\\Demo\\AppData\\Roaming\\Antigravity', email: 'vertex:C:\\Users\\Demo\\AppData\\Roaming\\Antigravity', primary: false, active: false },
    { id: '2222kunal', name: 'Kunal Demo', email: 'kunal.demo@example.com', primary: false, active: false },
    { id: '9999num', name: 'Numeric Demo', email: '2407000000@example.com', primary: false, active: false },
    { id: 'ffffmain', name: 'Primary Demo', email: 'primary.demo@example.com', primary: true, active: false },
    { id: 'all', name: '全部账号 (汇总)', email: '全部账号 (汇总)', active: true },
  ];

  const sorted = sortAccounts(accounts);
  assert.deepEqual(
    sorted.map((a) => a.id),
    ['all', 'ffffmain', '9999num', '2222kunal', '1111vertex'],
  );

  const idxMap = buildAccountIndexMap(accounts, ['legacy']);
  assert.equal(idxMap.get('ffffmain'), 1);
  assert.equal(idxMap.get('9999num'), 2);
  assert.equal(idxMap.get('2222kunal'), 3);
  assert.equal(idxMap.get('1111vertex'), 4);

  const userMeta = Object.fromEntries(
    accounts
      .filter((a) => a.id !== 'all')
      .map((a) => [a.id, { name: a.name, email: a.email, isLegacy: false }]),
  );
  const usageUsers = sortUsageUserKeys(['legacy', '1111vertex', '2222kunal', '9999num', 'ffffmain'], {
    accounts,
    userMeta,
  });
  assert.deepEqual(usageUsers, ['ffffmain', '9999num', '2222kunal', '1111vertex', 'legacy']);

  const usageIdxMap = buildUsageAccountIndexMap({ accounts, users: usageUsers, userMeta });
  assert.deepEqual([...usageIdxMap.entries()], [...idxMap.entries()]);
  assert.ok(compareAccountEntries(accounts[2], accounts[1]) < 0, 'Digits sort before letters (2407... < kunal...)');
});

test('sortProjectsForDisplay keeps real projects ordered as 项目 1..n and moves cli then conversations to the end', () => {
  const projects = [
    { projectKey: 'ws:alpha', name: 'alpha', kind: 'project', total: 5000 },
    { projectKey: 'ws:beta', name: 'beta', kind: 'project', total: 4000 },
    { projectKey: 'conversations', name: 'conversations', kind: 'conversations', total: 3500 },
    { projectKey: 'ws:gamma', name: 'gamma', kind: 'project', total: 3000 },
    { projectKey: 'cli', name: 'cli', kind: 'cli', total: 2000 },
    { projectKey: 'remote:gpu', name: 'gpu', kind: 'remote', total: 1000 },
  ];

  const ordered = sortProjectsForDisplay(projects);
  assert.deepEqual(
    ordered.map((p) => p.projectKey),
    ['ws:alpha', 'ws:beta', 'ws:gamma', 'remote:gpu', 'cli', 'conversations'],
  );

  const projMap = buildProjectIndexMap(projects, []);
  const maskedLabels = ordered.map((p) =>
    formatProjectDisplayName({
      projectKey: p.projectKey,
      name: p.name,
      kind: p.kind,
      hideAccountInfo: true,
      projectIndexMap: projMap,
      lang: 'zh-CN',
    }),
  );
  assert.deepEqual(maskedLabels, ['项目 1', '项目 2', '项目 3', '项目 4', 'cli', 'conversations']);
});
