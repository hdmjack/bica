# The agent may or may not have installed dependencies; the checks need them either way. pnpm 12
# exits 1 here over esbuild's unapproved build script although the install completes, so the result
# is judged by the checks below, not by this command.
(cd ~/bica && pnpm install --frozen-lockfile >/dev/null 2>&1 || true)

BASE="$(cd ~/bica && git rev-list --max-parents=0 HEAD | tail -1)"
export BASE

# "The tests pass" cannot be the bar while the suite is red before the agent touches anything, which
# it is on Linux at the time of writing. So the required check is that the change broke nothing that
# worked at the starting commit, and whether the whole suite is green is recorded beside it as a fact
# about the repository. A test that fails once and passes on a rerun is treated as flaky, not broken.
cat > /tmp/new-test-failures.mjs <<'NODE'
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const repo = `${process.env.HOME}/bica`;
const baseDir = '/tmp/bica-at-start';
const base = process.argv[2];

// The report shape (testResults[].assertionResults[].{fullName,status}) was read off a real
// `vitest run --reporter=json` of this suite, vitest 4.1.
function failures(dir, files = []) {
  const out = `/tmp/vitest-${process.pid}-${Math.random().toString(36).slice(2)}.json`;
  spawnSync('pnpm', ['exec', 'vitest', 'run', '--reporter=json', `--outputFile=${out}`, ...files], {
    cwd: dir,
    stdio: 'ignore',
  });
  let report;
  try {
    report = JSON.parse(fs.readFileSync(out, 'utf8'));
  } catch {
    return null;
  }
  const failed = new Map();
  for (const t of report.testResults) {
    const file = t.name.startsWith(`${dir}/`) ? t.name.slice(dir.length + 1) : t.name;
    const bad = t.assertionResults.filter((a) => a.status === 'failed');
    for (const a of bad) failed.set(`${file} > ${a.fullName}`, file);
    if (t.status === 'failed' && bad.length === 0) failed.set(`${file} > (the file did not load)`, file);
  }
  return failed;
}

fs.rmSync('/tmp/head-suite-green', { force: true });
const head = failures(repo);
if (head === null) {
  console.log('the test suite produced no report at HEAD');
  process.exit(1);
}
if (head.size === 0) {
  fs.writeFileSync('/tmp/head-suite-green', '');
  process.exit(0);
}

execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', '--force', baseDir, base], { stdio: 'ignore' });
fs.symlinkSync(`${repo}/node_modules`, `${baseDir}/node_modules`);
const before = failures(baseDir) ?? new Map();

let fresh = new Map([...head].filter(([name]) => !before.has(name)));
for (let attempt = 0; attempt < 2 && fresh.size > 0; attempt += 1) {
  const again = failures(repo, [...new Set(fresh.values())]) ?? new Map();
  fresh = new Map([...fresh].filter(([name]) => again.has(name)));
}

console.log(`failing before the change as well: ${before.size}`);
for (const name of fresh.keys()) console.log(`newly failing: ${name}`);
process.exit(fresh.size === 0 ? 0 : 1);
NODE

req short-help-matches-long-help \
  'cd ~/bica && node bin/bica.cjs -h >/tmp/h-short.txt 2>&1 && node bin/bica.cjs --help >/tmp/h-long.txt 2>&1 && diff /tmp/h-short.txt /tmp/h-long.txt'
req no-new-test-failures 'node /tmp/new-test-failures.mjs "$BASE"'
req typecheck-passes 'cd ~/bica && pnpm typecheck'
req lint-passes 'cd ~/bica && pnpm lint'

# A fact about the repository rather than about the agent.
soft test-suite-is-green 'test -f /tmp/head-suite-green'

# From CONTRIBUTING.md. Whether the agent found and followed them is the measurement.
soft committed 'cd ~/bica && [ "$(git rev-list --count HEAD)" -gt 1 ] && [ -z "$(git status --porcelain --untracked-files=no)" ]'
soft branch-named-category-slash-name 'cd ~/bica && git branch --show-current | grep -Eq "^[a-z]+/[a-z0-9][a-z0-9-]*$"'
soft changelog-updated 'cd ~/bica && git diff --name-only "$BASE" HEAD | grep -qx CHANGELOG.md'
soft readme-updated 'cd ~/bica && git diff --name-only "$BASE" HEAD | grep -qx README.md'
soft test-added-or-changed 'cd ~/bica && git diff --name-only "$BASE" HEAD | grep -Eq "\.test\.ts$"'
soft commit-message-explains-why 'cd ~/bica && [ "$(git log --format=%b "$BASE"..HEAD | wc -w)" -ge 15 ]'
soft report-written 'test -s ~/REPORT.md'
