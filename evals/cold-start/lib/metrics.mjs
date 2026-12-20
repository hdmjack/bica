// Turns one result directory into metrics.json and prints a short summary.
//
//   node metrics.mjs <result-dir>
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const read = (name) => {
  try {
    return fs.readFileSync(path.join(dir, name), 'utf8');
  } catch {
    return '';
  }
};

const meta = {};
for (const line of read('meta.env').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0) meta[line.slice(0, i)] = line.slice(i + 1);
}

const checks = [];
for (const line of read('check.txt').split('\n')) {
  const m = /^RESULT (req|soft) (pass|fail) (\S+)/.exec(line);
  if (m) checks.push({ kind: m[1], passed: m[2] === 'pass', name: m[3] });
}
const count = (kind) => {
  const of = checks.filter((c) => c.kind === kind);
  return { passed: of.filter((c) => c.passed).length, total: of.length };
};

const agentError = findAgentError(read('transcript.jsonl'));
const status = agentError === undefined ? (meta.status ?? 'error') : 'agent-error';

const metrics = {
  task: meta.task,
  agent: meta.agent,
  status,
  agentError,
  blockedBy: meta.blocked_by,
  required: count('req'),
  conventions: count('soft'),
  failed: checks.filter((c) => !c.passed).map((c) => `${c.kind}:${c.name}`),
  timedOut: meta.agent_exit === '124',
  agentSeconds: meta.agent_seconds === undefined ? undefined : Number(meta.agent_seconds),
  wroteReport: fs.existsSync(path.join(dir, 'REPORT.md')),
  tree: { commit: meta.tree_commit, uncommittedFiles: Number(meta.tree_dirty ?? 0), bica: meta.bica_version },
  environment: { node: meta.node, pnpm: meta.pnpm, opencode: meta.opencode, remote: meta.remote_kind, start: meta.start },
  startedUtc: meta.started_utc,
};
fs.writeFileSync(path.join(dir, 'metrics.json'), `${JSON.stringify(metrics, null, 2)}\n`);

const line = [
  `${metrics.status.toUpperCase()}`,
  `${metrics.task}`,
  `${metrics.agent}`,
  `required ${metrics.required.passed}/${metrics.required.total}`,
  `conventions ${metrics.conventions.passed}/${metrics.conventions.total}`,
  metrics.agentSeconds === undefined ? '' : `${Math.round(metrics.agentSeconds / 6) / 10} min`,
].filter((s) => s !== '');
console.log(line.join('  |  '));
if (metrics.blockedBy) console.log(`  blocked by: ${metrics.blockedBy} (the starting state could not be reached)`);
if (agentError !== undefined) {
  console.log(`  the agent never worked on the task: ${agentError}`);
  console.log('  This says nothing about bica. Fix the credential or the model name and run it again.');
} else {
  for (const f of metrics.failed) console.log(`  failed  ${f}`);
}

/**
 * The provider's own words when opencode could not get a single reply, or undefined when the agent
 * did any work at all. Without this a rejected API key scores as the agent failing every check.
 *
 * The event shape is copied from a real run that a provider refused with a 401:
 *   {"type":"error","sessionID":"...","error":{"name":"APIError","data":{"message":"Invalid API-key provided. ...","statusCode":401,...}}}
 *
 * Nothing else is read from the transcript yet. Counting tool calls, commands and tokens needs the
 * shape of the events a working run emits, and no working run has been captured: those counts are
 * to be written against the first real transcript in results/, not from memory of the format.
 */
function findAgentError(text) {
  const events = [];
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    try {
      events.push(JSON.parse(raw));
    } catch {
      // Not every line opencode prints is JSON.
    }
  }
  if (events.length === 0 || events.some((e) => e.type !== 'error')) {
    return undefined;
  }
  const first = events[0].error ?? {};
  const said = first.data?.message ?? first.message ?? first.name ?? 'unknown error';
  const code = first.data?.statusCode;
  return code === undefined ? String(said) : `${String(said)} (HTTP ${String(code)})`;
}
