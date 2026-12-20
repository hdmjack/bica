// One row per run, oldest first.   node summary.mjs <results-dir>
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] ?? 'results';
const rows = [];
for (const name of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
  try {
    rows.push(JSON.parse(fs.readFileSync(path.join(root, name, 'metrics.json'), 'utf8')));
  } catch {
    // A run that was interrupted before scoring has no metrics.json.
  }
}
if (rows.length === 0) {
  console.log('No results yet. Start with:  ./run.sh list');
  process.exit(0);
}
const cols = [
  ['task', (m) => m.task],
  ['agent', (m) => m.agent],
  ['status', (m) => m.status],
  ['required', (m) => `${m.required.passed}/${m.required.total}`],
  ['conventions', (m) => `${m.conventions.passed}/${m.conventions.total}`],
  ['min', (m) => (m.agentSeconds === undefined ? '' : (m.agentSeconds / 60).toFixed(1))],
  ['report', (m) => (m.wroteReport ? 'yes' : '')],
  ['tree', (m) => `${m.tree?.commit ?? ''}${m.tree?.uncommittedFiles ? '+' : ''}`],
];
const table = [cols.map(([h]) => h), ...rows.map((m) => cols.map(([, f]) => String(f(m))))];
const widths = cols.map((_, i) => Math.max(...table.map((r) => r[i].length)));
for (const r of table) console.log(r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd());
