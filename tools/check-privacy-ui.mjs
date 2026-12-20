// End-to-end Playwright verification of host privacy mode sync (hideAccountInfo)
// across Usage Dashboard (inline-widget + usage-ui) and Sidebar Panel (panel-webview).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindWindowFactory, invokeCjsFactory } from '../compat/runtime-ui.mjs';
import { panelAppSource, panelPageSource } from '../sidecars/panel/panel-source.mjs';
import { isDirectEntry, launchTestBrowser } from './ui-runner.mjs';

const createTheme = createRequire(import.meta.url)('../compat/theme.cjs');
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

const SENSITIVE_TOKENS = [
  'alice.secret@example.com',
  'Alice Private',
  '2407000000@example.com',
  'kunal.secret@example.com',
  'Kunal Private',
  '.antigravity-vertex',
  'secret-crm-app',
  'secret-remote-cluster',
  'Confidential Q4 merger roadmap',
  'prod bastion secret key',
];

function assertNoSensitiveLeak(text, contextLabel) {
  for (const secret of SENSITIVE_TOKENS) {
    assert.equal(
      text.includes(secret),
      false,
      `[${contextLabel}] leaked sensitive string "${secret}" in: ${text.slice(0, 400)}`,
    );
  }
}

export async function runCheck() {
  const [i18nSrc, themeSrc, inlineSrc, usageSrc] = await Promise.all([
    readFile(join(repo, 'compat/i18n.cjs'), 'utf8'),
    readFile(join(repo, 'compat/theme.cjs'), 'utf8'),
    readFile(join(repo, 'compat/inline-widget.cjs'), 'utf8'),
    readFile(join(repo, 'compat/usage-ui.cjs'), 'utf8'),
  ]);

  const accPrimary = createHash('sha256').update('alice.secret@example.com').digest('hex');
  const accDigit = createHash('sha256').update('2407000000@example.com').digest('hex');
  const accAlpha = createHash('sha256').update('kunal.secret@example.com').digest('hex');
  const accVertex = createHash('sha256').update('vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data').digest('hex');

  // Deliberately pass accounts out of canonical order to verify deterministic UI sorting.
  const accountsFixture = [
    { id: 'all', name: '全部账号 (汇总)', email: '全部账号 (汇总)', active: true },
    { id: accDigit, name: 'Numeric User', email: '2407000000@example.com', primary: false, active: false },
    {
      id: accVertex,
      name: 'vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data',
      email: 'vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data',
      primary: false,
      active: false,
    },
    { id: accPrimary, name: 'Alice Private', email: 'alice.secret@example.com', primary: true, active: false },
    { id: accAlpha, name: 'Kunal Private', email: 'kunal.secret@example.com', primary: false, active: false },
  ];

  const usageFixture = {
    accountKey: 'all',
    viewScope: 'all',
    activeAccount: accPrimary,
    recordingAccount: accPrimary,
    timeZone: 'Asia/Shanghai',
    today: '2026-10-11',
    todayHours: new Array(24).fill(0),
    models: ['Gemini 3.8 Pro'],
    users: [accDigit, accVertex, accPrimary, accAlpha, 'legacy'],
    userMeta: {
      [accDigit]: { name: 'Numeric User', email: '2407000000@example.com', isLegacy: false },
      [accVertex]: {
        name: 'vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data',
        email: 'vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data',
        isLegacy: false,
      },
      [accPrimary]: { name: 'Alice Private', email: 'alice.secret@example.com', isLegacy: false },
      [accAlpha]: { name: 'Kunal Private', email: 'kunal.secret@example.com', isLegacy: false },
    },
    usersSummary: {
      [accPrimary]: { name: 'Alice Private', userKey: accPrimary, isLegacy: false, uncached: 3000, cacheRead: 1500, cacheWrite: 0, output: 500, total: 5000, requests: 4 },
      [accDigit]: { name: 'Numeric User', userKey: accDigit, isLegacy: false, uncached: 1600, cacheRead: 800, cacheWrite: 0, output: 300, total: 2700, requests: 2 },
      [accAlpha]: { name: 'Kunal Private', userKey: accAlpha, isLegacy: false, uncached: 900, cacheRead: 400, cacheWrite: 0, output: 200, total: 1500, requests: 1 },
      [accVertex]: { name: 'vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data', userKey: accVertex, isLegacy: false, uncached: 1200, cacheRead: 600, cacheWrite: 0, output: 200, total: 2000, requests: 2 },
      legacy: { name: 'legacy', userKey: 'legacy', isLegacy: true, uncached: 300, cacheRead: 100, cacheWrite: 0, output: 100, total: 500, requests: 1 },
    },
    accounts: accountsFixture,
    days: [
      {
        date: '2026-10-11',
        models: { 'Gemini 3.8 Pro': { uncached: 7000, cacheRead: 3400, cacheWrite: 0, output: 1300, total: 11700, requests: 10 } },
        users: {
          [accPrimary]: { name: 'Alice Private', userKey: accPrimary, isLegacy: false, uncached: 3000, cacheRead: 1500, cacheWrite: 0, output: 500, total: 5000, requests: 4 },
          [accDigit]: { name: 'Numeric User', userKey: accDigit, isLegacy: false, uncached: 1600, cacheRead: 800, cacheWrite: 0, output: 300, total: 2700, requests: 2 },
          [accAlpha]: { name: 'Kunal Private', userKey: accAlpha, isLegacy: false, uncached: 900, cacheRead: 400, cacheWrite: 0, output: 200, total: 1500, requests: 1 },
          [accVertex]: { name: 'vertex:C:\\Users\\Alice\\.antigravity-vertex\\user-data', userKey: accVertex, isLegacy: false, uncached: 1200, cacheRead: 600, cacheWrite: 0, output: 200, total: 2000, requests: 2 },
          legacy: { name: 'legacy', userKey: 'legacy', isLegacy: true, uncached: 300, cacheRead: 100, cacheWrite: 0, output: 100, total: 500, requests: 1 },
        },
        hours: new Array(24).fill(0),
        legacyTokens: 500,
      },
    ],
    legacyTokens: 500,
    todayTokens: 11700,
    weekTokens: 11700,
    monthTokens: 11700,
    totalTokens: 11700,
    unknownTokens: 0,
    unknownRequests: 0,
    partialRequests: 0,
    unreadableFiles: 0,
    manualEntries: [
      {
        id: 'man-1',
        hash: 'h1',
        account: accPrimary,
        timestamp: Date.parse('2026-10-11T10:00:00Z'),
        source: 'remote-manual',
        model: 'Gemini 3.8 Pro',
        tokens: { prompt: 1000, candidates: 200, total: 1200 },
        projectName: 'secret-remote-cluster',
        note: 'prod bastion secret key',
      },
    ],
    requests: 7,
    firstDate: '2026-10-11',
    updatedAt: '2026-10-11T12:00:00Z',
    source: 'local',
    syncing: false,
  };

  const projectOverviewFixture = {
    accountKey: 'all',
    from: '2026-10-11',
    to: '2026-10-11',
    totalTokens: 7500,
    requests: 7,
    updatedAt: '2026-10-11T12:00:00Z',
    projects: [
      { projectKey: 'ws:secret-crm-app', name: 'secret-crm-app', kind: 'project', conversationCount: 2, uncached: 3000, cacheRead: 1500, cacheWrite: 0, output: 500, total: 5000, requests: 4 },
      // Deliberately give conversations more tokens than secret-remote-cluster to verify legend/picker moves it to the end.
      { projectKey: 'conversations', name: 'conversations', kind: 'conversations', conversationCount: 2, uncached: 1400, cacheRead: 600, cacheWrite: 0, output: 400, total: 2400, requests: 2 },
      { projectKey: 'remote:secret-remote-cluster', name: 'secret-remote-cluster', kind: 'remote', conversationCount: 1, uncached: 1000, cacheRead: 0, cacheWrite: 0, output: 200, total: 1200, requests: 1 },
      { projectKey: 'cli', name: 'cli', kind: 'cli', conversationCount: 1, uncached: 500, cacheRead: 200, cacheWrite: 0, output: 100, total: 800, requests: 1 },
    ],
    days: [
      {
        date: '2026-10-11',
        projects: {
          'ws:secret-crm-app': { uncached: 3000, cacheRead: 1500, cacheWrite: 0, output: 500, total: 5000, requests: 4 },
          conversations: { uncached: 1400, cacheRead: 600, cacheWrite: 0, output: 400, total: 2400, requests: 2 },
          'remote:secret-remote-cluster': { uncached: 1000, cacheRead: 0, cacheWrite: 0, output: 200, total: 1200, requests: 1 },
          cli: { uncached: 500, cacheRead: 200, cacheWrite: 0, output: 100, total: 800, requests: 1 },
        },
      },
    ],
  };

  const projectDetailFixture = {
    accountKey: 'all',
    projectKey: 'ws:secret-crm-app',
    projectName: 'secret-crm-app',
    kind: 'project',
    from: '2026-10-11',
    to: '2026-10-11',
    totalTokens: 5000,
    requests: 4,
    updatedAt: '2026-10-11T12:00:00Z',
    conversations: [
      {
        id: '11111111-1111-1111-1111-111111111111',
        title: 'Confidential Q4 merger roadmap',
        uncached: 2000,
        cacheRead: 1000,
        cacheWrite: 0,
        output: 300,
        total: 3300,
        requests: 3,
        share: 3300 / 5000,
        lastActiveAt: '2026-10-11T10:00:00Z',
        isSubagent: false,
        isRemote: false,
        rootId: '11111111-1111-1111-1111-111111111111',
        rootTitle: 'Confidential Q4 merger roadmap',
      },
      {
        id: '22222222-2222-2222-2222-222222222222',
        title: 'Confidential Q4 merger roadmap · researcher',
        uncached: 1000,
        cacheRead: 500,
        cacheWrite: 0,
        output: 200,
        total: 1700,
        requests: 1,
        share: 1700 / 5000,
        lastActiveAt: '2026-10-11T11:00:00Z',
        isSubagent: true,
        isRemote: false,
        parentId: '11111111-1111-1111-1111-111111111111',
        rootId: '11111111-1111-1111-1111-111111111111',
        rootTitle: 'Confidential Q4 merger roadmap',
        agentName: 'researcher',
      },
    ],
  };

  let hideFlag = false;
  let sidebarLang = 'zh-CN';

  const usageHtml = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#17181a;color:#ddd;font:13px sans-serif;padding:50px}.rounded-composer{max-width:900px;margin:260px auto 0;background:#27282a;padding:12px;border-radius:18px}.editor{height:45px}.actions{display:flex;align-items:center;gap:5px}.left{display:flex;flex:1;min-width:0}.right{display:flex;gap:5px}button{background:transparent;border:0;color:inherit;height:28px}</style></head><body><div class="rounded-composer"><div class="editor" contenteditable="true" role="combobox" aria-label="Message input"></div><div class="actions"><div class="left"><button aria-label="Add context">＋</button><button data-testid="model-selector-trigger">Gemini 3.8 Pro</button></div><div class="right"><button aria-label="Send message">➜</button></div></div></div><script>
history.replaceState({}, '', '/c/11111111-1111-1111-1111-111111111111');
window.__hideFlag = false;
window.__prefs = { language: 'zh-CN', languageGuideDismissed: true, usageGuideDismissed: true, revision: 1 };
window.__usage = ${JSON.stringify(usageFixture)};
window.agPulseHost = {
  getMetrics: async () => ({ connection: 'live', serverTime: new Date().toISOString(), usage: window.__usage, preferences: window.__prefs, privacy: { hideAccountInfo: window.__hideFlag }, groups: [], speed: null }),
  getPreferences: async () => window.__prefs,
  setPreferences: async (x) => (window.__prefs = { ...window.__prefs, ...x, revision: window.__prefs.revision + 1 }),
  getAccounts: async () => window.__usage.accounts,
  switchAccount: async (input) => { const next = input?.account || input?.id || 'all'; window.__usage = { ...window.__usage, accountKey: next, viewScope: next }; return { success: true, active: next, activeAccount: next }; },
  getProjectUsage: async () => (${JSON.stringify(projectOverviewFixture)}),
  getProjectDetail: async () => (${JSON.stringify(projectDetailFixture)}),
  reassignConversation: async () => ({ success: true, reassigned: 1 }),
  clearTimeline: async () => ({ cleared: true }),
  updatePlugin: async () => ({ state: 'current', host: 'app', currentVersion: '0.12.10' }),
  report: () => {},
};
${bindWindowFactory('__agPulseI18nFactory', i18nSrc, 'i18n')}${bindWindowFactory('__agPulseThemeFactory', themeSrc, 'theme')}${bindWindowFactory('__agPulseUsageFactory', usageSrc, 'usage-ui')}${invokeCjsFactory(inlineSrc, 'inline-widget')}
</script></body></html>`;

  const panelHtml = panelPageSource();
  const panelCode = panelAppSource();
  const panelStyles = await readFile(join(repo, 'sidecars/panel/styles.css'), 'utf8');

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/usage-test') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(usageHtml);
      return;
    }
    if (url.pathname === '/panel-test') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(panelHtml);
      return;
    }
    if (url.pathname === '/app.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.end(panelCode);
      return;
    }
    if (url.pathname === '/styles.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(panelStyles);
      return;
    }
    if (url.pathname === '/theme.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(createTheme().css(':root'));
      return;
    }
    if (url.pathname === '/logo.svg') {
      res.setHeader('Content-Type', 'image/svg+xml');
      res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>');
      return;
    }
    if (url.pathname === '/api/metrics') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          connection: 'live',
          serverTime: new Date().toISOString(),
          quotaUpdatedAt: new Date().toISOString(),
          preferences: { language: sidebarLang, revision: 1, modelTimelineEnabled: false, debugLaunchEnabled: false },
          privacy: { hideAccountInfo: hideFlag },
          integration: { state: 'mounted', mode: 'runtime', message: 'ok', windows: 1 },
          usage: usageFixture,
          groups: [],
          speed: null,
        }),
      );
      return;
    }
    if (url.pathname === '/api/preferences') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ language: sidebarLang, revision: 1, modelTimelineEnabled: false, debugLaunchEnabled: false }));
      return;
    }
    if (url.pathname === '/api/debug-launch') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ enabled: false, configured: false, activePortPresent: true, platform: 'win32' }));
      return;
    }
    if (url.pathname === '/api/usage/recording-account') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          active: accPrimary,
          selected: null,
          localMode: false,
          accounts: accountsFixture,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const browser = await launchTestBrowser();
  const errors = [];

  try {
    // --- 1. Usage Dashboard (inline-widget + usage-ui) ---
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('pageerror', (e) => errors.push(`usage: ${e.message}`));
    await page.goto(`${baseUrl}/usage-test`);
    await page.locator('[data-card=cache]').waitFor({ state: 'visible' });
    await page.locator('[data-card=cache]').click();
    await page.locator('#open-usage').click();
    await page.locator('#usage-dashboard').waitFor({ state: 'visible' });

    const collectUsageShadowText = () =>
      page.evaluate(() => {
        const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
        const attrs = [];
        for (const el of sr.querySelectorAll('[title], [aria-label]')) {
          if (el.getAttribute('title')) attrs.push(el.getAttribute('title'));
          if (el.getAttribute('aria-label')) attrs.push(el.getAttribute('aria-label'));
        }
        const options = [...sr.querySelectorAll('option')].map((o) => o.textContent || '');
        return `${sr.textContent || ''}\n${attrs.join('\n')}\n${options.join('\n')}`;
      });

    // Initially hideAccountInfo = false: verify enlarged Spotlight focus-tag & canonical account order
    const focusTagMetrics = await page.evaluate(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      const tag = sr.querySelector('.focus-tag');
      const pane = sr.getElementById('spotlight-pane');
      const cs = tag ? getComputedStyle(tag) : null;
      return {
        fontSize: cs ? Number.parseFloat(cs.fontSize) : 0,
        fontWeight: cs ? Number.parseInt(cs.fontWeight, 10) : 0,
        withinPane: Boolean(tag && pane && tag.getBoundingClientRect().bottom <= pane.getBoundingClientRect().bottom),
      };
    });
    assert.ok(focusTagMetrics.fontSize >= 13, `Expected enlarged .focus-tag >= 13px, got ${focusTagMetrics.fontSize}`);
    assert.ok(focusTagMetrics.fontWeight >= 600, `Expected bold .focus-tag >= 600, got ${focusTagMetrics.fontWeight}`);
    assert.equal(focusTagMetrics.withinPane, true, '.focus-tag fits inside #spotlight-pane');

    const unmaskedAccountTitles = await page.evaluate(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return [...sr.querySelectorAll('#account-menu .account-option-title')].map((el) => (el.textContent || '').trim());
    });
    assert.deepEqual(
      unmaskedAccountTitles,
      ['全部账号 (汇总)', 'alice.secret@example.com', '2407000000@example.com', 'kunal.secret@example.com', 'Vertex · antigravity-vertex'],
      'Unmasked account switcher must sort: All -> Primary -> Normal (0-9, A-Z) -> Vertex',
    );

    const beforeSwitch = await collectUsageShadowText();
    assert.ok(beforeSwitch.includes('alice.secret@example.com'), 'Unmasked mode shows real email');

    // Switch to Details -> verify Token toggle vs Y-axis top tick has clean spacing & zero clipping at 100% and 150% font scale
    await page.locator('#details-tab').click();
    const checkChartAxisHeadroom = async (scaleLabel) => {
      const geom = await page.evaluate(() => {
        const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
        const trigger = sr.getElementById('chart-metric-trigger');
        const wrap = sr.querySelector('.chart-wrap');
        const ticks = [...sr.querySelectorAll('#axis span')];
        const topTick = ticks.at(-1);
        if (!trigger || !wrap || !topTick) return null;
        const tr = trigger.getBoundingClientRect();
        const wr = wrap.getBoundingClientRect();
        const ar = topTick.getBoundingClientRect();
        return { gap: ar.top - tr.bottom, clipSlack: ar.top - wr.top, topText: topTick.textContent };
      });
      assert.ok(geom, `[${scaleLabel}] chart geometry should exist`);
      assert.ok(geom.clipSlack >= 0, `[${scaleLabel}] top Y-axis tick "${geom.topText}" must not clip above .chart-wrap (slack=${geom.clipSlack})`);
      assert.ok(geom.gap >= 8, `[${scaleLabel}] Token toggle and top Y-axis tick must have >=8px gap (got ${geom.gap})`);
    };
    await checkChartAxisHeadroom('100%');
    await page.evaluate(() => {
      const dialog = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard');
      const sr = dialog.firstElementChild.shadowRoot;
      dialog.style.setProperty('--pulse-usage-font-scale', '1.5');
      sr.querySelector('.page')?.style.setProperty('--pulse-usage-font-scale', '1.5');
    });
    await checkChartAxisHeadroom('150%');
    await page.evaluate(() => {
      const dialog = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard');
      const sr = dialog.firstElementChild.shadowRoot;
      dialog.style.setProperty('--pulse-usage-font-scale', '1');
      sr.querySelector('.page')?.style.setProperty('--pulse-usage-font-scale', '1');
    });

    // Switch to Project Stats and open project detail + expand subagents + open reassign bar
    await page.locator('#dim-trigger').click();
    await page.locator('#dim-menu [data-value="project"]').click();
    await page.locator('tr.project-row[data-project-key="ws:secret-crm-app"]').waitFor({ state: 'visible' });

    const unmaskedProjectLegend = await page.evaluate(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return [...sr.querySelectorAll('#legend button[data-legend-key]')].map((el) => (el.textContent || '').trim());
    });
    assert.deepEqual(
      unmaskedProjectLegend,
      ['secret-crm-app', 'secret-remote-cluster', 'cli', 'conversations'],
      'Unmasked project legend moves cli then conversations to the end',
    );
    const unmaskedTableOrder = await page.evaluate(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return [...sr.querySelectorAll('#table-body tr.project-row')].map((el) => el.dataset.projectKey);
    });
    assert.deepEqual(
      unmaskedTableOrder,
      ['ws:secret-crm-app', 'conversations', 'remote:secret-remote-cluster', 'cli'],
      'Breakdown table keeps token-descending leaderboard order',
    );
    await page.locator('tr.project-row[data-project-key="ws:secret-crm-app"]').click();
    await page.locator('#proj-toggle-subagents').waitFor({ state: 'visible' });
    await page.locator('#proj-toggle-subagents').click();
    await page.locator('.proj-reassign-btn').first().click();

    const unmaskedProjectText = await collectUsageShadowText();
    assert.ok(unmaskedProjectText.includes('secret-crm-app'));
    assert.ok(unmaskedProjectText.includes('Confidential Q4 merger roadmap'));
    assert.ok(unmaskedProjectText.includes('prod bastion secret key'));

    // Flip hideAccountInfo = true and wait for automatic polling sync
    await page.evaluate(() => {
      window.__hideFlag = true;
    });
    await page.waitForFunction(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return (sr.textContent || '').includes('项目 1') && (sr.textContent || '').includes('会话 1');
    }, null, { timeout: 6000 });

    const maskedProjectText = await collectUsageShadowText();
    assertNoSensitiveLeak(maskedProjectText, 'usage-project-masked-zh');
    assert.ok(maskedProjectText.includes('项目 1'), 'Real workspace masked to 项目 1');
    assert.ok(maskedProjectText.includes('项目 2'), 'Remote project masked to 项目 2');
    assert.ok(maskedProjectText.includes('cli'), 'Synthetic cli bucket preserved');
    assert.ok(maskedProjectText.includes('conversations'), 'Synthetic conversations bucket preserved');
    assert.ok(maskedProjectText.includes('会话 1'), 'Main session title masked to 会话 1');
    assert.ok(maskedProjectText.includes('子代理 1'), 'Subagent title masked to 子代理 1');
    assert.ok(maskedProjectText.includes('已隐藏'), 'Manual note masked to 已隐藏');
    assert.ok(maskedProjectText.includes('账号 1'), 'Primary account masked to 账号 1');
    assert.ok(maskedProjectText.includes('账号 2'), 'Vertex account masked to 账号 2');
    assert.ok(maskedProjectText.includes('全部账号 (汇总)'), 'All Accounts bucket preserved');

    // Verify masked project legend and picker keep 项目 1..n contiguous with cli then conversations at the end
    const maskedProjectLegend = await page.evaluate(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return [...sr.querySelectorAll('#legend button[data-legend-key]')].map((el) => (el.textContent || '').trim());
    });
    assert.deepEqual(
      maskedProjectLegend,
      ['项目 1', '项目 2', 'cli', 'conversations'],
      'Masked project legend must order 项目 1..n then cli then conversations',
    );
    const maskedProjectPicker = await page.evaluate(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return [...sr.querySelectorAll('#project-detail-menu .picker-option > span:first-child')].map((el) => (el.textContent || '').trim());
    });
    assert.deepEqual(
      maskedProjectPicker,
      ['项目 1', '项目 2', 'cli', 'conversations'],
      'Masked project detail picker must match 项目 1..n -> cli -> conversations',
    );

    // Verify account switcher options and avatar monograms follow 账号 1..4 order
    const maskedAccountMenu = await page.evaluate(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return {
        titles: [...sr.querySelectorAll('#account-menu .account-option-title')].map((el) => (el.textContent || '').trim()),
        monograms: [...sr.querySelectorAll('#account-menu .account-avatar.is-account')].map((el) => (el.textContent || '').trim()),
      };
    });
    assert.deepEqual(maskedAccountMenu.titles, ['全部账号 (汇总)', '账号 1', '账号 2', '账号 3', '账号 4']);
    assert.deepEqual(maskedAccountMenu.monograms, ['1', '2', '3', '4'], 'Account monograms must use ordered numeric placeholders');

    // Verify hover tooltip on Project Stats stacked bar & Project Detail bar never leaks raw names
    await page.locator('#plot .bar-column[data-from="2026-10-11"]').hover();
    await page.locator('#tip').waitFor({ state: 'visible' });
    const barTipText = await page.locator('#tip').textContent();
    assertNoSensitiveLeak(barTipText || '', 'usage-project-bar-tooltip');
    assert.ok((barTipText || '').includes('项目 1'), 'Stacked bar tooltip shows 项目 1');

    await page.locator('.proj-bar-row').first().hover();
    await page.locator('#tip').waitFor({ state: 'visible' });
    const convTipText = await page.locator('#tip').textContent();
    assertNoSensitiveLeak(convTipText || '', 'usage-project-conv-tooltip');
    assert.ok((convTipText || '').includes('会话 1'), 'Conversation bar tooltip shows 会话 1');

    // Also inspect By User dimension while masked + hover tooltip
    await page.locator('#dim-trigger').click();
    await page.locator('#dim-menu [data-value="user"]').click();
    await page.locator('#table-body tr').first().waitFor({ state: 'visible' });
    await page.locator('#plot .bar-column[data-from="2026-10-11"]').hover();
    await page.locator('#tip').waitFor({ state: 'visible' });
    const userTipText = await page.locator('#tip').textContent();
    assertNoSensitiveLeak(userTipText || '', 'usage-user-bar-tooltip');
    assert.ok((userTipText || '').includes('账号 1'), 'User bar tooltip shows 账号 1');
    const maskedUserLegend = await page.evaluate(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return [...sr.querySelectorAll('#legend button[data-legend-key]')].map((el) => (el.textContent || '').trim());
    });
    assert.deepEqual(
      maskedUserLegend,
      ['账号 1', '账号 2', '账号 3', '账号 4', '早期历史未区分用量'],
      'Masked By-User legend must strictly follow 账号 1..4 -> legacy order',
    );
    const maskedUserText = await collectUsageShadowText();
    assertNoSensitiveLeak(maskedUserText, 'usage-user-masked-zh');
    assert.ok(maskedUserText.includes('账号 1'));
    assert.ok(maskedUserText.includes('账号 4'));
    assert.ok(maskedUserText.includes('早期历史未区分用量'), 'Legacy unassigned preserved');

    // Switch to English while still masked -> verify English placeholders
    await page.locator('#usage-dashboard #settings-trigger').click();
    await page.locator('#locale').click();
    await page.waitForFunction(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return (sr.textContent || '').includes('Account 1') && (sr.textContent || '').includes('Hidden');
    }, null, { timeout: 4000 });
    const maskedEnText = await collectUsageShadowText();
    assertNoSensitiveLeak(maskedEnText, 'usage-masked-en');
    assert.ok(maskedEnText.includes('Account 1'));
    assert.ok(maskedEnText.includes('Account 2'));
    assert.ok(maskedEnText.includes('Hidden'));
    // Switch back to Chinese before opening manual modal
    await page.locator('#locale').click();
    await page.locator('#usage-dashboard #settings-trigger').click();

    // Open Manual Remote Usage modal while masked -> verify account dropdown redacted
    await page.locator('#usage-dashboard #settings-trigger').click();
    await page.locator('#add-manual').click();
    await page.locator('#manual-account').waitFor({ state: 'visible' });
    const maskedManualText = await collectUsageShadowText();
    assertNoSensitiveLeak(maskedManualText, 'usage-manual-modal-masked-zh');
    await page.locator('#manual-cancel').click();

    // Flip back to hideAccountInfo = false and verify restoration
    await page.evaluate(() => {
      window.__hideFlag = false;
    });
    await page.waitForFunction(() => {
      const sr = document.getElementById('ag-pulse-status-bar').shadowRoot.getElementById('usage-dashboard').firstElementChild.shadowRoot;
      return (sr.textContent || '').includes('alice.secret@example.com');
    }, null, { timeout: 6000 });
    await page.close();

    // --- 2. Sidebar Panel Settings Popover (recording-account) ---
    hideFlag = false;
    sidebarLang = 'zh-CN';
    const panelPage = await browser.newPage({ viewport: { width: 420, height: 760 } });
    panelPage.on('pageerror', (e) => errors.push(`panel: ${e.message}`));
    await panelPage.goto(`${baseUrl}/panel-test`);
    await panelPage.locator('#settings-button').waitFor({ state: 'visible' });
    await panelPage.locator('#settings-button').click();
    await panelPage.locator('#recording-account-select').waitFor({ state: 'visible' });
    await panelPage.waitForFunction(() => (document.getElementById('recording-account-status')?.textContent || '').includes('alice.secret@example.com'));

    // Toggle hideAccountInfo ON -> next poll updates sidebar recording account dropdown & status
    hideFlag = true;
    await panelPage.waitForFunction(() => (document.getElementById('recording-account-status')?.textContent || '').includes('账号 1'), null, { timeout: 6000 });
    const maskedPanelText = await panelPage.evaluate(() => {
      const sel = document.getElementById('recording-account-select');
      const status = document.getElementById('recording-account-status');
      return `${sel?.title || ''}\n${[...(sel?.options || [])].map((o) => o.textContent).join('\n')}\n${status?.textContent || ''}`;
    });
    const maskedPanelOptions = await panelPage.evaluate(() => {
      const sel = document.getElementById('recording-account-select');
      return [...(sel?.options || [])].map((o) => (o.textContent || '').trim());
    });
    assert.deepEqual(
      maskedPanelOptions.slice(1),
      ['账号 1 (主)', '账号 2', '账号 3', '账号 4'],
      'Sidebar recording-account dropdown must match canonical 账号 1..4 order',
    );
    assertNoSensitiveLeak(maskedPanelText, 'panel-recording-account-masked-zh');
    assert.ok(maskedPanelText.includes('账号 1 (主)'));
    assert.ok(maskedPanelText.includes('账号 4'));

    // Toggle hideAccountInfo OFF -> restores real email
    hideFlag = false;
    await panelPage.waitForFunction(() => (document.getElementById('recording-account-status')?.textContent || '').includes('alice.secret@example.com'), null, { timeout: 6000 });
    await panelPage.close();

    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
    console.log('Privacy UI check passed (Usage Dashboard + Sidebar Panel).');
  } finally {
    await browser.close();
    server.close();
  }
}

if (isDirectEntry(import.meta.url)) {
  runCheck().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
