import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const bytes = await readFile(new URL('../magpie/magpie.bar', import.meta.url));
const script = bytes.toString('utf8').match(/<script\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/script>/)[1]
  .replace('export default {', 'globalThis.dashboard = {');
const agents = Array.from({ length: 10 }, (_, i) => ({
  id: `agent-${i}`, name: `Agent ${i}`, wired: true,
  fields: [{ key: 'model', value: `model-${i}-0`, options: Array.from({ length: 30 }, (_, j) => ({
    value: `model-${i}-${j}`, label: `Model ${j}`, group: `Provider ${j % 3}`, note: `account-${i}@example.test`,
  })) }],
}));
const quotas = Array.from({ length: 8 }, (_, i) => ({
  provider: `provider-${i}`, name: `Provider ${i}`, user: `account-${i}@example.test`, alias: `Account ${i}`,
  windows: Array.from({ length: 3 }, (_, j) => ({ name: `${j + 1} hour`, used: (i * 13 + j * 17) % 91, resetsAt: '2030-01-01T12:00:00Z' })),
}));
const state = { settings: { lang: 'en', redactPersonal: true, trayUsages: quotas.map(q => `${q.provider}|${q.user}`) }, agents };
const context = vm.createContext({
  URL, navigator: { language: 'en-US' },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  Notification: class {},
  $metrix: {
    platform: 'darwin', secret: () => 'benchmark-key', invalidate() {}, caniuse: async () => true,
    outputs: () => ({ tray: true, panel: true, notch: 'expanded', widget: { known: false } }),
  },
  fetch: async url => ({
    ok: true, status: 200,
    text: async () => JSON.stringify(url.includes('/usage/quotas') ? quotas : url.includes('/usage?period=today')
      ? { calls: 1200, input: 900000, output: 220000, cost: 18.75 } : state),
  }),
});
vm.runInContext(script, context);
const env = { inputs: {
  source: 'remote', host: 'http://magpie.test', hideAccounts: 'on', lang: 'en',
  showAgents: true, showAllowances: true, showUsage: true, notchSections: 'all', tray: 'usage',
} };
await context.dashboard.scheduled(env);
for (let i = 0; i < 50; i++) context.dashboard.render(env);
const start = performance.now();
for (let i = 0; i < 500; i++) context.dashboard.render(env);
const renderMs = performance.now() - start;
const hideIn = vm.runInContext('hideIn', context);
const hideStart = performance.now();
let maskedChars = 0;
for (let i = 0; i < 10000; i++) maskedChars += hideIn(`account-${i % 8}@example.test · Account ${i % 8}`, `provider-${i % 8}`).length;
const hideMs = performance.now() - hideStart;
console.log(JSON.stringify({ warmup: 50, renders: 500, renderMs: Number(renderMs.toFixed(2)), hideCalls: 10000, hideMs: Number(hideMs.toFixed(2)), maskedChars }, null, 2));
