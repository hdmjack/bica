/**
 * What of a `.git` directory is copied to the remote, how big that is, and how to say so.
 *
 * The copy used to be all of `.git`. That is the right amount when `.git` holds what git puts there,
 * and git is not the only thing that puts things there: `git lfs` keeps every large file it has
 * fetched under `.git/lfs`, and review and CI tools park their own caches beside it because `.git` is
 * the one directory guaranteed never to be committed. Measured in the repository this was reported
 * from, `.git` was 10 GB, of which git's objects were 156 MB: `visual-ci` 4.2 GB, `review` 3.9 GB,
 * `lfs` 1.8 GB. A new worktree's first run sat for forty minutes at 2.9 GB of 10 with one line on the
 * screen, copying caches that no command on the remote would ever open.
 *
 * So the copy is an allowlist: the entries git itself reads to answer questions about history, the
 * index and the state of an operation in progress. Anything else at the top of `.git` stays where it
 * is, and is removed from a remote that an earlier version filled with it.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';

/**
 * Top-level entries of a git directory that are git's own. Names, with `*` where git appends
 * something of its own to them.
 *
 * Wider than "what `--changed` needs" on purpose. The remote is meant to be the same repository at
 * the same commit, so that whatever a command asks git comes back as it would locally: a merge or a
 * rebase in progress, a bisect, a split index, a shallow boundary, the reflog. Each of these is small.
 */
export const GIT_MIRROR_ENTRIES: readonly string[] = [
  // What commit this is, and the configuration that says how to read the rest.
  'HEAD',
  'config',
  'config.worktree',
  'description',
  // History.
  'objects',
  'refs',
  'packed-refs',
  'reftable',
  'shallow',
  'info',
  'logs',
  // The index, including the shared half of a split one.
  'index',
  'sharedindex.*',
  // Submodules' repositories live inside the parent's; their pointers are put back after the copy.
  'modules',
  // Hooks are git's, and a remote `git` command runs them as a local one would.
  'hooks',
  // An operation in progress, which `git status` and the tools that read it report.
  'ORIG_HEAD',
  'FETCH_HEAD',
  'MERGE_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'MERGE_RR',
  'AUTO_MERGE',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'SQUASH_MSG',
  'BISECT_*',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
];

/**
 * Git's own, and of no use to a second machine: the message of the last commit as it was being
 * typed, the daemon and lock state of this machine, caches of tools that ship with git. Not copied,
 * and not reported as left out either, because that report is for things somebody might want.
 */
const GIT_LOCAL_ONLY_ENTRIES: readonly string[] = [
  'COMMIT_EDITMSG',
  'TAG_EDITMSG',
  'NOTES_EDITMSG',
  'EDIT_DESCRIPTION',
  'ADD_EDIT.patch',
  'addp-hunk-edit.diff',
  'branches',
  'rr-cache',
  'gitk.cache',
  'gc.log',
  'gc.pid',
  'fsmonitor--daemon',
  'fsmonitor--daemon.ipc',
  'lost-found',
  '.DS_Store',
];

/** A name `git: include:` may add: one entry at the top of `.git`, with nothing rsync would read as syntax. */
export const GIT_INCLUDE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * The rsync rules for the allowlist, to go after the transient excludes.
 *
 * Each entry is anchored with a leading `/`, so it names something at the top of the copy and not a
 * file of that name deeper in, and the closing `/*` excludes whatever else is at the top. Nothing
 * below the top is matched by either, so an included directory travels whole. Checked against both
 * rsyncs bica meets: openrsync (macOS, protocol 29) and GNU rsync 3.5 give the same result, including
 * deleting from the destination what an earlier, unfiltered copy left there.
 */
export function gitMirrorFilterArgs(extra: readonly string[] = []): string[] {
  return [
    ...[...GIT_MIRROR_ENTRIES, ...extra].flatMap((name) => ['--include', `/${name}`]),
    '--exclude',
    '/*',
  ];
}

function matchesEntry(name: string, pattern: string): boolean {
  if (!pattern.includes('*')) {
    return name === pattern;
  }
  const [before, after = ''] = pattern.split('*');
  return (
    name.length >= before.length + after.length && name.startsWith(before) && name.endsWith(after)
  );
}

export interface GitDirSurvey {
  /** Top-level entries that will be copied. */
  mirrored: string[];
  /** Top-level entries that will not, other than git's own lock and temporary files. */
  leftOut: string[];
}

/**
 * Sort what is at the top of a git directory into what travels and what does not.
 *
 * `alwaysOut` is for entries a caller excludes by a rule of its own -- another worktree's state, the
 * pointer files of this one -- which are neither copied nor worth reporting as left out.
 */
export function surveyGitDir(
  gitDir: string,
  extra: readonly string[] = [],
  alwaysOut: readonly string[] = [],
): GitDirSurvey {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(gitDir, { withFileTypes: true });
  } catch {
    return { mirrored: [], leftOut: [] };
  }
  const allowed = [...GIT_MIRROR_ENTRIES, ...extra];
  const survey: GitDirSurvey = { mirrored: [], leftOut: [] };
  // Directories first among what is left out. The report names the first few, and a directory is
  // where a cache worth knowing about lives: one repository had fifty loose state files there, which
  // in plain alphabetical order pushed `lfs`, `review` and `visual-ci` off the end of the sentence.
  const names = [
    ...entries.filter((e) => e.isDirectory()).map((e) => e.name).sort(),
    ...entries.filter((e) => !e.isDirectory()).map((e) => e.name).sort(),
  ];
  for (const name of names) {
    if (alwaysOut.includes(name) || /\.lock$|^tmp_(pack|idx|obj)_/.test(name)) {
      continue;
    }
    if (allowed.some((p) => matchesEntry(name, p))) {
      survey.mirrored.push(name);
    } else if (!GIT_LOCAL_ONLY_ENTRIES.includes(name)) {
      survey.leftOut.push(name);
    }
  }
  return survey;
}

export type DiskUsage = (dir: string, names: readonly string[]) => Map<string, number>;

/**
 * Bytes on disk for each named entry of `dir`, by `du -sk`.
 *
 * Asked of `du`, not walked here: a repository's objects are a handful of packs or a hundred thousand
 * loose files, and `du` is the program that is fast at both. Only ever given the entries that will
 * be copied. Sizing what is left out would mean walking the multi-gigabyte caches this exists to avoid.
 */
export const diskUsage: DiskUsage = (dir, names) => {
  const sizes = new Map<string, number>();
  if (names.length === 0) {
    return sizes;
  }
  const result = spawnSync('du', ['-sk', '--', ...names], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  // A non-zero exit still carries the lines for everything it could read: a file git removed
  // between the listing and the measuring is not a reason to know nothing.
  for (const line of (result.stdout ?? '').split('\n')) {
    const tab = line.indexOf('\t');
    const kilobytes = Number(line.slice(0, tab));
    if (tab > 0 && Number.isFinite(kilobytes)) {
      sizes.set(line.slice(tab + 1), kilobytes * 1024);
    }
  }
  return sizes;
};

export function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) {
    return `${(bytes / 1_000_000_000).toFixed(1)}GB`;
  }
  if (bytes >= 1_000_000) {
    return `${String(Math.round(bytes / 1_000_000))}MB`;
  }
  return `${String(Math.round(bytes / 1_000))}kB`;
}

/** Above this, the first copy is long enough to deserve a sentence before it starts. */
export const DEFAULT_LARGE_MIRROR_BYTES = 500_000_000;

const ENV_WARN_MB = 'BICA_GIT_SYNC_WARN_MB';

/** The size above which the copy is announced; `BICA_GIT_SYNC_WARN_MB=0` never announces it. */
export function largeMirrorThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[ENV_WARN_MB]?.trim();
  if (raw === undefined || raw === '') {
    return DEFAULT_LARGE_MIRROR_BYTES;
  }
  const megabytes = Number(raw);
  if (!Number.isFinite(megabytes) || megabytes < 0) {
    throw new Error(`${ENV_WARN_MB} must be a number of megabytes, or 0 to turn the notice off.`);
  }
  return megabytes === 0 ? Number.POSITIVE_INFINITY : megabytes * 1_000_000;
}

/**
 * What to say before a large first copy: how much, which entries it is made of, and how to skip it.
 * Undefined below the threshold. The largest entries are named, because "3.2GB" on its own leaves
 * the reader to go and find out whether that is history or something that should not be there.
 */
export function describeLargeMirror(options: {
  sizes: ReadonlyMap<string, number>;
  host: string;
  threshold: number;
}): string[] | undefined {
  const total = [...options.sizes.values()].reduce((a, b) => a + b, 0);
  if (total < options.threshold) {
    return undefined;
  }
  const largest = [...options.sizes.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .filter(([, bytes]) => bytes >= total / 50)
    .map(([name, bytes]) => `${name} ${formatBytes(bytes)}`);
  return [
    `The .git copy to ${options.host} is ${formatBytes(total)} (${largest.join(', ')}). ` +
      'The first copy sends all of it; later runs send only what changed.',
    'To skip it: BICA_GIT_SYNC=0 for one run, or `git: { sync: false }` in bica.yml. Commands that ' +
      'read history on the remote (`--changed`, `git diff main...`) then have none to read.',
  ];
}

/** What to say, once, about entries of `.git` that are not git's and so are not copied. */
export function describeLeftOut(leftOut: readonly string[]): string | undefined {
  if (leftOut.length === 0) {
    return undefined;
  }
  const shown = leftOut.slice(0, 6).join(', ');
  const more = leftOut.length > 6 ? `, and ${String(leftOut.length - 6)} more` : '';
  // `lfs` as the example when it is there: it is the one a command is most likely to want.
  const example = leftOut.includes('lfs') ? 'lfs' : leftOut[0];
  return (
    `Not copied from .git, as git's history does not need them: ${shown}${more}. ` +
    `If a command on the remote does, \`git: { include: [${example}] }\` in bica.yml sends one.`
  );
}

export interface RsyncOutcome {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a command to the end, calling `onTick` every `everyMs` while it is still going.
 *
 * The copy was a `spawnSync`, which says nothing until it returns: forty minutes of a stalled-looking
 * terminal was a copy making steady progress. Run this way the process is still waited for and its
 * output still captured whole, but something can be said in the meantime. Nothing is said about a
 * copy that finishes before the first tick, which is every copy after the first.
 */
export function runWithProgress(
  command: string,
  args: readonly string[],
  options: { everyMs: number; onTick: (elapsedMs: number) => void },
): Promise<RsyncOutcome> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setInterval(() => {
      try {
        options.onTick(Date.now() - started);
      } catch {
        // Progress is a courtesy; a failure to report it must not become a failure of the copy.
      }
    }, options.everyMs);
    const finish = (status: number): void => {
      clearInterval(timer);
      resolve({ status, stdout, stderr });
    };
    child.on('error', (error) => {
      stderr += String(error);
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });
  });
}

/**
 * One progress line. With both sizes known it says how far along the copy is; with neither it still
 * says that the copy is alive and for how long, which is the question a silent terminal raises.
 */
export function describeMirrorProgress(options: {
  elapsedMs: number;
  host: string;
  remoteBytes?: number;
  totalBytes?: number;
}): string {
  const seconds = Math.round(options.elapsedMs / 1000);
  // Minutes and seconds past the first minute: rounded to whole minutes, three reports in a row
  // read "2 min" and the one thing a progress line must not do is look as if it has stopped.
  const took =
    seconds < 60
      ? `${String(seconds)}s`
      : `${String(Math.floor(seconds / 60))}m ${String(seconds % 60).padStart(2, '0')}s`;
  const { remoteBytes, totalBytes } = options;
  if (remoteBytes !== undefined && totalBytes !== undefined && totalBytes > 0) {
    // "About", and capped: the remote is measured mid-write and holds rsync's partial files, so it
    // can briefly read as more than there is to send.
    const there = Math.min(remoteBytes, totalBytes);
    return `Copying .git to ${options.host}: ${formatBytes(there)} of about ${formatBytes(totalBytes)} (${took}).`;
  }
  return `Still copying .git to ${options.host} (${took}).`;
}
