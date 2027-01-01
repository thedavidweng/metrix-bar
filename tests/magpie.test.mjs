import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const dashboardBytes = await readFile(new URL('../magpie/magpie.bar', import.meta.url));
const bar = dashboardBytes.toString('utf8');
const script = bar.match(/<script\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/script>/)[1]
  .replace('export default {', 'globalThis.dashboard = {');

function worker({
  appLanguage = 'system', systemLanguage = 'en-US', left = false, windowName = '5 hour', platform = 'darwin',
  state: suppliedState, quotas: suppliedQuotas, metrix = {}, fetchImpl,
} = {}) {
  const state = suppliedState || { settings: { lang: appLanguage, quotaLeft: left, trayUsages: ['provider|person@example.test'] }, agents: [] };
  const quotas = suppliedQuotas || [{ provider: 'provider', name: 'Provider', user: 'person@example.test', alias: 'A+B', windows: [
    { name: windowName, used: 40, resetsAt: '2030-01-01T12:00:00Z' },
    { name: '7 day', used: 90, resetsAt: '2030-01-07T12:00:00Z' },
  ] }];
  const store = new Map();
  const schedules = [];
  const notifications = [];
  const context = vm.createContext({
    URL, navigator: { language: systemLanguage },
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    Notification: class { constructor(title, options) { notifications.push({ title, ...options }); } },
    $metrix: {
      platform, secret: () => 'test-key', invalidate() {}, schedule: ms => schedules.push(ms),
      caniuse: async cap => cap === 'notification',
      ...metrix,
    },
    fetch: async url => {
      if (fetchImpl) return fetchImpl(url);
      const body = url.includes('/usage/quotas') ? quotas : url.includes('/usage?period=today') ? { calls: 12, input: 1000, output: 500, cost: 1.5 } : state;
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    },
  });
  vm.runInContext(script, context);
  return { dashboard: context.dashboard, context, state, quotas, notifications, schedules, store };
}

const inputs = { source: 'remote', host: 'http://magpie.test', hideAccounts: 'on' };

for (const [language, section] of [['en', 'AGENTS'], ['zh', 'Agent'], ['zh-TW', 'Agent'], ['ja', 'エージェント'], ['ko', '에이전트'], ['de', 'AGENTEN']]) {
  test(`renders ${language} and preserves quota values`, async () => {
    const { dashboard } = worker();
    const env = { inputs: { ...inputs, lang: language } };
    await dashboard.scheduled(env);
    const view = dashboard.render(env);
    assert.match(JSON.stringify(view.panel), new RegExp(section));
    assert.equal(view.tray.title, '40% · 90%');
    assert.ok(view.widget.small && view.widget.medium && view.widget.large);
  });
}

test('follows magpie language and resolves system language tags', async () => {
  for (const [appLanguage, systemLanguage, expected] of [['zh-TW', 'en-US', 'zh-TW'], ['ja', 'en-US', 'ja'], ['system', 'zh-Hant-HK', 'zh-TW'], ['system', 'ko-KR', 'ko']]) {
    const { dashboard, context } = worker({ appLanguage, systemLanguage });
    await dashboard.scheduled({ inputs });
    dashboard.render({ inputs });
    assert.equal(vm.runInContext('lang', context), expected, `${appLanguage} / ${systemLanguage}`);
  }
});

test('widget uses remaining quota and never includes account names', async () => {
  const { dashboard } = worker({ left: true, windowName: 'person@example.test' });
  const env = { inputs: { ...inputs, hideAccounts: 'off' } };
  await dashboard.scheduled(env);
  const widget = JSON.stringify(dashboard.render(env).widget);
  assert.match(widget, /60% left/);
  assert.doesNotMatch(widget, /person@example\.test|A\+B|test-key/);
});

test('account names with regular-expression characters and word boundaries are masked', async () => {
  const { dashboard, context } = worker();
  await dashboard.scheduled({ inputs });
  assert.equal(vm.runInContext('hideIn("A+B", "provider")', context), '•••');
  assert.equal(vm.runInContext('hideIn("AXXB", "provider")', context), 'AXXB');
  assert.equal(vm.runInContext('hideIn("preA+Bpost", "provider")', context), 'preA+Bpost');
});

// Widget trees have a smaller, read-only component and property set than panels.
test('widget trees use the portable read-only component subset', async () => {
  const allowed = {
    Column: ['gap', 'alignItems'], Row: ['gap', 'alignItems'], Grid: ['columns', 'gap'],
    Text: ['fontSize', 'fontWeight', 'color', 'maxLines'], Icon: ['svg', 'size'],
    Chart: ['type', 'width', 'height', 'innerRadius', 'data'], Spacer: [],
  };
  for (const platform of ['darwin', 'windows', 'linux']) {
    const { dashboard } = worker({ platform });
    const env = { inputs };
    await dashboard.scheduled(env);
    const check = node => {
      if (typeof node === 'string') return;
      assert.ok(Object.hasOwn(allowed, node.type), node.type);
      for (const prop of Object.keys(node.props)) assert.ok(allowed[node.type].includes(prop), `${node.type}.${prop}`);
      for (const child of node.children) check(child);
    };
    Object.values(dashboard.render(env).widget).forEach(check);
  }
});

test('model menus group multiple providers into submenus', async () => {
  const state = { settings: { lang: 'en' }, agents: [{ id: 'codex', name: 'Codex', wired: true, fields: [{ key: 'model', value: 'a', options: [
    { value: 'a', label: 'A', group: 'OpenAI' }, { value: 'b', label: 'B', group: 'OpenAI' }, { value: 'c', label: 'C', group: 'Anthropic' },
  ] }] } ] };
  const { dashboard } = worker({ state });
  const env = { inputs: { ...inputs, lang: 'en' } };
  await dashboard.scheduled(env);
  const item = dashboard.render(env).tray.menu.find(x => x.label?.startsWith('Codex'));
  assert.deepEqual(Array.from(item.items, x => x.label), ['OpenAI  2', 'Anthropic  1']);
  assert.equal(item.items[0].items.length, 2);
});

test('quota alerts notify once per cycle and notify after reset', () => {
  const { context, notifications } = worker();
  vm.runInContext(`
    inputs = { notifyAlerts: true };
    state = { settings: { quotaLeft: false }, agents: [] };
    quotas = [{ provider: 'provider', name: 'Provider', user: 'person@example.test', windows: [{ name: '5 hour', used: 95, resetsAt: '2030-01-01T12:00:00Z' }] }];
    canNotify = true;
    checkQuotaAlerts(1);
    checkQuotaAlerts(1);
    quotas[0].windows[0].used = 4;
    checkQuotaAlerts(2);
    quotas[0].windows[0].used = 92;
    quotas[0].windows[0].resetsAt = '2031-01-01T12:00:00Z';
    checkQuotaAlerts(3);
  `, context);
  assert.deepEqual(notifications.map(n => n.tag.split(':')[0]), ['magpie-low', 'magpie-reset', 'magpie-low']);
  assert.deepEqual(notifications.map(n => n.body), ['Quota nearly used up: 95% used', 'Quota reset', 'Quota nearly used up: 92% used']);
});

test('resetClock and widgetDate format all locales', async () => {
  const at = new Date();
  at.setDate(at.getDate() + 30);
  at.setHours(12, 34, 0, 0);
  const month = at.getMonth() + 1, day = at.getDate();
  const englishMonth = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month - 1];
  const expected = {
    en: `${englishMonth} ${day}`,
    zh: `${month}月${day}日`, 'zh-TW': `${month}月${day}日`, ja: `${month}月${day}日`,
    ko: `${month}월 ${day}일`, de: `${day}.${month}.`,
  };
  for (const lang of Object.keys(expected)) {
    const { dashboard, context } = worker();
    await dashboard.scheduled({ inputs: { ...inputs, lang } });
    const values = vm.runInContext(`(() => { const d = new Date(${at.getTime()}); return [resetClock(d), widgetDate(d)]; })()`, context);
    assert.deepEqual(Array.from(values), [expected[lang], `${expected[lang]} 12:34`], lang);
  }
});

test('api reports structured errors and distinguishes authentication failures', async () => {
  for (const [status, body, expected] of [[422, { error: { message: 'bad input' } }, 'bad input'], [401, {}, 'HTTP 401'], [403, {}, 'HTTP 403']]) {
    const { context } = worker({ fetchImpl: async () => ({ ok: false, status, text: async () => JSON.stringify(body) }) });
    vm.runInContext('connect("http://magpie.test", "test-key")', context);
    await assert.rejects(() => vm.runInContext('api("state")', context), new RegExp(expected));
  }
});

test('tray menu includes wired agent model submenus and respects outputs/notch', async () => {
  const state = { settings: { lang: 'en' }, agents: [{
    id: 'codex', name: 'Codex', wired: true,
    fields: [{ key: 'model', value: 'gpt-5', options: [{ value: 'gpt-5', label: 'GPT-5' }, { value: 'o3', label: 'o3' }] }],
  }] };
  const quotas = [{ provider: 'provider', name: 'Provider', user: 'person@example.test', windows: [
    { name: '5 hour', used: 40, resetsAt: new Date(Date.now() + 120000).toISOString() },
  ] }];
  const { dashboard, schedules } = worker({ state, quotas, metrix: {
    caniuse: async cap => cap === 'render.notch',
    outputs: () => ({ tray: true, panel: false, notch: 'compact', widget: { known: true, families: ['small'] } }),
  } });
  const env = { inputs: { ...inputs, lang: 'en' } };
  await dashboard.scheduled(env);
  const view = dashboard.render(env);
  assert.ok(view.tray.menu.some(item => item.label?.startsWith('Codex') && item.items?.length === 2));
  assert.equal(view.panel, undefined);
  assert.deepEqual(Object.keys(view.widget), ['small']);
  assert.ok(view.notch?.compact && view.notch?.expanded);
  assert.equal(schedules.at(-1), 30000);
});

test('allowances follow usageOrder and support context-menu reordering', async () => {
  const state = { settings: { lang: 'en', usageOrder: ['codex', 'openrouter'] }, agents: [] };
  const quotas = [
    { provider: 'openrouter', name: 'OpenRouter', balance: '$10.00', windows: [] },
    { provider: 'codex', name: 'Codex', user: 'a@b.test', windows: [{ name: '5 hour', used: 20 }] },
  ];
  const { dashboard, context } = worker({ state, quotas });
  const env = { inputs: { ...inputs, lang: 'en' } };
  await dashboard.scheduled(env);
  assert.deepEqual(Array.from(vm.runInContext('orderedQuotasList(quotas).map(q => q.provider)', context)), ['codex', 'openrouter']);
  assert.match(JSON.stringify(dashboard.render(env).panel), /Pin to top/);
});

test('supports agents-only, usage-only, filters, and notchSections', async () => {
  const state = { settings: { lang: 'en' }, agents: [
    { id: 'codex', name: 'Codex', wired: true, fields: [] },
    { id: 'claude', name: 'Claude', wired: false, cliMissing: true, fields: [] },
  ] };
  const quotas = [{ provider: 'codex', name: 'Codex', windows: [{ name: '5 hour', used: 25 }] }];
  const { dashboard } = worker({ state, quotas, metrix: {
    caniuse: async cap => cap === 'render.notch',
    outputs: () => ({ tray: true, panel: true, notch: 'expanded', widget: { known: true, families: [] } }),
  } });
  const usageEnv = { inputs: { ...inputs, lang: 'en', showAgents: false, showAllowances: false, showUsage: true, tray: 'usage', notchSections: 'usage' } };
  await dashboard.scheduled(usageEnv);
  const usageView = dashboard.render(usageEnv);
  assert.equal(usageView.tray.title, '$1.50');
  assert.match(JSON.stringify(usageView.panel), /USAGE TODAY/);
  assert.doesNotMatch(JSON.stringify(usageView.panel), /ALLOWANCES|AGENTS/);
  assert.match(JSON.stringify(usageView.notch.expanded), /USAGE TODAY/);
  const agentsEnv = { inputs: { ...inputs, lang: 'en', showAgents: true, showAllowances: false, showUsage: false, agentFilter: 'wired', notchSections: 'agents' } };
  const agentsView = dashboard.render(agentsEnv);
  assert.match(JSON.stringify(agentsView.panel), /Codex/);
  assert.doesNotMatch(JSON.stringify(agentsView.panel), /Claude/);
  assert.match(JSON.stringify(agentsView.notch.expanded), /Codex/);
});

test('supports hiding individual quota cards, windows, and agents', async () => {
  const state = { settings: { lang: 'en' }, agents: [{ id: 'codex', name: 'Codex', wired: true, fields: [] }] };
  const quotas = [
    { provider: 'factory', name: 'Factory', user: 'a@b.test', windows: [{ name: '5 hour', used: 10 }, { name: '7 day', used: 20 }] },
    { provider: 'codex', name: 'Codex', user: 'c@d.test', windows: [{ name: '5 hour', used: 30 }] },
  ];
  const { dashboard, context } = worker({ state, quotas });
  const env = { inputs: { ...inputs, lang: 'en' } };
  await dashboard.scheduled(env);
  vm.runInContext('toggleSetItem("magpie:hiddenCards", hiddenCards, "codex|c@d.test")', context);
  vm.runInContext('toggleSetItem("magpie:hiddenWindows", hiddenWindows, "factory|a@b.test||5 hour")', context);
  vm.runInContext('toggleSetItem("magpie:hiddenAgents", hiddenAgents, "codex")', context);
  const panelJson = JSON.stringify(dashboard.render(env).panel);
  assert.match(panelJson, /Hide from overview/);
  assert.match(panelJson, /Show 5 hour/);
  assert.match(panelJson, /2 hidden/);
  assert.match(panelJson, /1 hidden/);
  assert.doesNotMatch(panelJson, /c@d\.test/);
});

test('registry and both direct-install guides match exact dashboard bytes', async () => {
  const digest = createHash('sha256').update(dashboardBytes).digest('hex');
  const registry = JSON.parse(await readFile(new URL('../index.json', import.meta.url), 'utf8'));
  const entry = registry.dashboards.find(dashboard => dashboard.id === 'magpie');
  assert.equal(entry?.sha256, digest, 'index.json: rebuild registry from magpie.bar');
  for (const guide of ['README.md', 'README.zh-CN.md']) {
    const text = await readFile(new URL(`../magpie/${guide}`, import.meta.url), 'utf8');
    const directLinks = text.match(/metrixbar:\/\/install\?[^\s<>`"')]+/g) ?? [];
    assert.equal(directLinks.length, 1, `${guide}: expected exactly one direct-install URI`);
    const install = new URL(directLinks[0]);
    assert.deepEqual(install.searchParams.getAll('url'), ['https://raw.githubusercontent.com/thedavidweng/metrix-bar/main/magpie/magpie.bar']);
    assert.deepEqual(install.searchParams.getAll('sha256'), [digest]);
  }
});

test('optional panel shortcut follows settings and releases on stop', async () => {
  const calls = [];
  const { dashboard } = worker({ metrix: {
    registerShortcut: key => calls.push(['register', key]),
    unregisterShortcut: key => calls.push(['release', key]),
    panel: { open: () => calls.push(['open']) },
  } });
  const schedule = panelShortcut => dashboard.scheduled({ inputs: { ...inputs, panelShortcut } });
  await schedule('');
  await schedule('Ctrl+K');
  await schedule('Ctrl+K');
  await dashboard.event('shortcut', { accelerator: 'Ctrl+K' });
  await schedule('Ctrl+L');
  await dashboard.event('lifecycle', { type: 'stop' });
  assert.deepEqual(calls, [
    ['register', 'Ctrl+K'], ['open'], ['release', 'Ctrl+K'],
    ['register', 'Ctrl+L'], ['release', 'Ctrl+L'],
  ]);
});
