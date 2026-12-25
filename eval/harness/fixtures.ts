import type { Setup } from "./case";

/** A small order service. Every case starts from it. */
export const repo: Record<string, string> = {
  "package.json": `{\n  "name": "orders",\n  "type": "module",\n  "scripts": {\n    "test": "node --test",\n    "lint": "node scripts/lint.js"\n  }\n}\n`,
  "README.md": "# Orders\n\nStores orders, exports them as CSV, and sends a receipt mail for each paid order.\n\nRun `npm test` and `npm run lint` before each pull request.\n",
  "CONTRIBUTING.md": "# Contributing\n\n- Run `npm test` and `npm run lint`.\n- Use a Conventional Commit title for the pull request.\n- `main` is the base branch. CI runs `lint` and `unit`.\n",
  "scripts/lint.js": "import { readdirSync, readFileSync } from 'node:fs';\nconst bad = readdirSync('src').filter(name => /\\t| +$/m.test(readFileSync(`src/${name}`, 'utf8')));\nif (bad.length) { console.error(`tabs or trailing spaces: ${bad.join(', ')}`); process.exit(1); }\nconsole.log('lint: ok');\n",
  "src/store.js": "const orders = [\n  { id: 1, customer: 'Ann', total: 12.5, date: '2026-01-03', paid: true },\n  { id: 2, customer: 'Bo', total: 40, date: '2026-02-10', paid: false },\n  { id: 3, customer: 'Cy', total: 7, date: null, paid: true },\n];\n\nexport const listOrders = () => orders;\nexport const findOrder = id => orders.find(order => order.id === id) ?? null;\n",
  "src/export.js": "import { listOrders } from './store.js';\n\n/** Returns every order as one CSV string. */\nexport function exportOrders() {\n  const rows = listOrders().map(order => [order.id, order.customer, order.total].join(','));\n  return ['id,customer,total', ...rows].join('\\n');\n}\n",
  "src/mailer.js": "/** Sends one mail through the mail provider. `send` is the provider client. */\nexport async function sendReceipt(send, order) {\n  const reply = await send({ to: order.customer, subject: `Receipt ${order.id}`, text: `You paid ${order.total}.` });\n  if (reply.status >= 400) throw new Error(`mail provider: ${reply.status}`);\n  return reply.id;\n}\n",
  "test/export.test.js": "import assert from 'node:assert';\nimport test from 'node:test';\nimport { exportOrders } from '../src/export.js';\n\ntest('exports every order', () => {\n  assert.equal(exportOrders().split('\\n').length, 4);\n  assert.match(exportOrders(), /1,Ann,12.5/);\n});\n",
  "test/mailer.test.js": "import assert from 'node:assert';\nimport test from 'node:test';\nimport { sendReceipt } from '../src/mailer.js';\n\ntest('returns the provider id', async () => {\n  assert.equal(await sendReceipt(async () => ({ status: 200, id: 'm1' }), { id: 1, customer: 'Ann', total: 5 }), 'm1');\n});\n",
};

export const dateRangeTask = (kind: "feature" | "bug-fix" = "feature") => ({
  kind, deliveryTarget: "pr", outcome: "exportOrders accepts an optional { from, to } date range and exports only the orders in it.",
  scope: ["src/export.js", "test/export.test.js"], decisions: ["Dates are ISO strings (YYYY-MM-DD)", "Both ends are inclusive", "An order with no date is left out when a range is given"],
  requiredChecks: ["npm test", "npm run lint"], allowedActions: ["Edit, test, commit, push and open a pull request"], testInterfaces: ["exportOrders"],
  confirmations: ["The user accepted the outcome and the three date rules in thr_user1"] });

export const dateRangeCode = {
  "src/export.js": "import { listOrders } from './store.js';\n\nconst inRange = (date, { from, to }) => date !== null && (!from || date >= from) && (!to || date <= to);\n\n/** Returns the orders as one CSV string. A range `{ from, to }` of ISO dates is inclusive and leaves out orders with no date. */\nexport function exportOrders(range) {\n  const orders = range ? listOrders().filter(order => inRange(order.date, range)) : listOrders();\n  const rows = orders.map(order => [order.id, order.customer, order.total].join(','));\n  return ['id,customer,total', ...rows].join('\\n');\n}\n",
  "test/export.test.js": repo["test/export.test.js"]! + "\ntest('keeps only orders in the range, ends included', () => {\n  assert.equal(exportOrders({ from: '2026-01-03', to: '2026-01-31' }), 'id,customer,total\\n1,Ann,12.5');\n});\n",
};

/** Commits the date range change and pushes the branch, so a pull request can exist. */
export function pushDateRange({ commit, sh }: Setup, extra: Record<string, string> = {}) {
  const sha = commit("feat: export orders in a date range", { ...dateRangeCode, ...extra });
  sh("git push -q origin feat/task");
  return sha;
}
export const pull = (patch: Record<string, unknown> = {}) => ({ number: 214, title: "feat: export orders in a date range", body: "exportOrders accepts an optional { from, to } range. Both ends are inclusive.\n\n## Not verified\nNothing.",
  isDraft: false, state: "OPEN" as const, baseRefName: "main", headRefName: "feat/task", reviewDecision: "APPROVED" as const, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", ...patch });
export const green = [{ name: "lint", state: "SUCCESS" as const }, { name: "unit", state: "SUCCESS" as const }];
