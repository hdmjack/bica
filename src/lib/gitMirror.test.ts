import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  describeLargeMirror,
  describeLeftOut,
  describeMirrorProgress,
  diskUsage,
  gitMirrorFilterArgs,
  largeMirrorThreshold,
  runWithProgress,
  surveyGitDir,
} from './gitMirror';
import { pushGitToRemote } from './returnFlow';
import type { PrepareResult } from '../syncProject';

const GB = 1_000_000_000;

describe('what of .git is git', () => {
  let dir = '';
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-gitmirror-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sorts the top of a git directory into what travels and what does not', () => {
    for (const d of ['objects', 'refs', 'logs', 'modules', 'lfs', 'review', 'visual-ci', 'worktrees']) {
      fs.mkdirSync(path.join(dir, d));
    }
    for (const f of ['HEAD', 'config', 'index', 'sharedindex.9f3a', 'BISECT_LOG', 'MERGE_HEAD', 'gitk.cache', 'COMMIT_EDITMSG', 'index.lock']) {
      fs.writeFileSync(path.join(dir, f), '');
    }
    const survey = surveyGitDir(dir, [], ['worktrees']);
    expect([...survey.mirrored].sort()).toEqual([
      'BISECT_LOG', 'HEAD', 'MERGE_HEAD', 'config', 'index', 'logs', 'modules', 'objects', 'refs', 'sharedindex.9f3a',
    ]);
    // The lock is git's and transient, `worktrees` is the caller's to exclude, and the last commit
    // message and gitk's cache are git's own scratch: none of them is news, and the first real run
    // of this reported `COMMIT_EDITMSG` as something a command on the remote might need.
    expect(survey.leftOut).toEqual(['lfs', 'review', 'visual-ci']);
  });

  it('sends an entry named in git: include:', () => {
    fs.mkdirSync(path.join(dir, 'lfs'));
    fs.mkdirSync(path.join(dir, 'review'));
    expect(surveyGitDir(dir, ['lfs'])).toEqual({ mirrored: ['lfs'], leftOut: ['review'] });
    expect(gitMirrorFilterArgs(['lfs']).join(' ')).toContain('--include /lfs --exclude /*');
  });

  it('anchors every rule to the top, and ends by excluding the rest of it', () => {
    const args = gitMirrorFilterArgs();
    expect(args.slice(-2)).toEqual(['--exclude', '/*']);
    const included = args.filter((_, i) => args[i - 1] === '--include');
    expect(included.every((rule) => rule.startsWith('/'))).toBe(true);
    expect(included).toEqual(expect.arrayContaining(['/HEAD', '/objects', '/refs', '/packed-refs', '/index', '/modules']));
  });

  it('measures with du, in bytes', () => {
    fs.mkdirSync(path.join(dir, 'objects'));
    fs.writeFileSync(path.join(dir, 'objects', 'pack'), Buffer.alloc(300_000));
    fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    const sizes = diskUsage(dir, ['objects', 'HEAD', 'not-there']);
    expect(sizes.get('objects')).toBeGreaterThanOrEqual(300_000);
    expect(sizes.get('objects')).toBeLessThan(1_000_000);
    expect(sizes.has('HEAD')).toBe(true);
    // Gone between the listing and the measuring: the rest is still known.
    expect(sizes.has('not-there')).toBe(false);
  });
});

describe('what is said about a large copy', () => {
  it('names the size, what it is made of, and both ways to skip it', () => {
    const lines = describeLargeMirror({
      sizes: new Map([['objects', 3.1 * GB], ['modules', 110_000_000], ['HEAD', 41], ['refs', 2_000_000]]),
      host: 'mini',
      threshold: 500_000_000,
    });
    expect(lines?.[0]).toContain('The .git copy to mini is 3.2GB (objects 3.1GB, modules 110MB)');
    expect(lines?.[1]).toContain('BICA_GIT_SYNC=0');
    expect(lines?.[1]).toContain('git: { sync: false }');
  });

  it('says nothing below the threshold', () => {
    expect(
      describeLargeMirror({ sizes: new Map([['objects', 156_000_000]]), host: 'mini', threshold: 500_000_000 }),
    ).toBeUndefined();
  });

  it('takes the threshold from BICA_GIT_SYNC_WARN_MB, and 0 as never', () => {
    expect(largeMirrorThreshold({})).toBe(500_000_000);
    expect(largeMirrorThreshold({ BICA_GIT_SYNC_WARN_MB: '50' })).toBe(50_000_000);
    expect(largeMirrorThreshold({ BICA_GIT_SYNC_WARN_MB: '0' })).toBe(Number.POSITIVE_INFINITY);
    expect(() => largeMirrorThreshold({ BICA_GIT_SYNC_WARN_MB: 'lots' })).toThrow(/megabytes/);
  });

  it('names what was left out, and the setting that sends one of them', () => {
    const said = describeLeftOut(['lfs', 'review', 'visual-ci']);
    expect(said).toContain('lfs, review, visual-ci');
    expect(said).toContain('git: { include: [lfs] }');
    expect(describeLeftOut([])).toBeUndefined();
  });

  it('with many left out, names the directories and counts the rest', () => {
    // Measured on the repository this came from: 55 entries, three of them the directories that
    // held 9.9 of its 10 GB and the rest small state files.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-gitmirror-many-'));
    try {
      for (const d of ['visual-ci', 'review', 'lfs']) fs.mkdirSync(path.join(dir, d));
      for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(dir, `a-state-${String(i)}.json`), '');
      const { leftOut } = surveyGitDir(dir);
      expect(leftOut.slice(0, 3)).toEqual(['lfs', 'review', 'visual-ci']);
      const said = describeLeftOut(leftOut);
      expect(said).toContain('lfs, review, visual-ci, a-state-0.json');
      expect(said).toContain('and 17 more');
      expect(said).toContain('include: [lfs]');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports progress as an amount when it has one, and as time when it has not', () => {
    expect(
      describeMirrorProgress({ elapsedMs: 40_000, host: 'mini', remoteBytes: 1.2 * GB, totalBytes: 3.1 * GB }),
    ).toBe('Copying .git to mini: 1.2GB of about 3.1GB (40s).');
    // Mid-write the remote can hold partial files beyond what there is to send.
    expect(
      describeMirrorProgress({ elapsedMs: 310_000, host: 'mini', remoteBytes: 3.4 * GB, totalBytes: 3.1 * GB }),
    ).toBe('Copying .git to mini: 3.1GB of about 3.1GB (5m 10s).');
    expect(describeMirrorProgress({ elapsedMs: 20_000, host: 'mini' })).toBe('Still copying .git to mini (20s).');
  });
});

describe('a command that takes a while', () => {
  // None of these depend on how quickly a process starts, which under a loaded machine is not quickly:
  // a version that expected `exit 0` to beat a 200ms timer failed whenever the rest of the suite ran
  // beside it. They assert on what was reported relative to the command's own end, not to the clock.
  it('is waited for, with its output whole and something said in the meantime', async () => {
    const ticks: number[] = [];
    const result = await runWithProgress('sh', ['-c', 'sleep 1; echo done; echo oops >&2; exit 3'], {
      everyMs: 100,
      onTick: (elapsed) => ticks.push(elapsed),
    });
    expect(result).toEqual({ status: 3, stdout: 'done\n', stderr: 'oops\n' });
    expect(ticks.length).toBeGreaterThanOrEqual(1);
    // Each report carries how long the command has been going.
    expect(ticks.every((elapsed, i) => elapsed > 0 && (i === 0 || elapsed > ticks[i - 1]))).toBe(true);
  });

  it('says nothing about one that ends before the first report is due', async () => {
    const onTick = vi.fn();
    const result = await runWithProgress('sh', ['-c', 'exit 0'], { everyMs: 60_000, onTick });
    expect(result.status).toBe(0);
    expect(onTick).not.toHaveBeenCalled();
  });

  it('stops reporting once the command has ended', async () => {
    let ticks = 0;
    await runWithProgress('sh', ['-c', 'sleep 0.3'], { everyMs: 50, onTick: () => (ticks += 1) });
    const atEnd = ticks;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ticks).toBe(atEnd);
  });

  it('survives a progress report that throws, and a command that does not exist', async () => {
    const result = await runWithProgress('sh', ['-c', 'sleep 0.25'], {
      everyMs: 50,
      onTick: () => {
        throw new Error('could not ask the remote');
      },
    });
    expect(result.status).toBe(0);
    expect((await runWithProgress('bica-no-such-rsync', [], { everyMs: 60_000, onTick: () => {} })).status).toBe(1);
  });
});

/**
 * The real copy with the real rsync, into a local directory standing in for the remote (a bare path
 * is a local destination), from a repository whose `.git` holds what the reported one held: a review
 * tool's files, a CI tool's cache and git-lfs's store, beside the history. `ssh` is stubbed for the
 * tidy-up the copy makes first and for the size it asks the remote for.
 */
describe('copying a .git that tools have filled', () => {
  let root = '';
  let originalPath = '';
  let repo = '';
  let remote = '';
  let said = '';

  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    if (r.status !== 0) {
      throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    }
    return r.stdout.trim();
  };
  const prepFor = (checkout: string, key = 'k1'): PrepareResult =>
    ({
      repoRoot: checkout,
      remoteSyncUrl: remote,
      workspaceKey: key,
      config: { sshHost: 'stub', remoteWorkspacePath: remote },
    }) as unknown as PrepareResult;
  const fill = (gitDir: string): void => {
    for (const [dir, file, bytes] of [
      ['review/asks', 'big.json', 400_000],
      ['visual-ci/cache', 'frame.bin', 400_000],
      ['lfs/objects/ab', 'cdef', 400_000],
    ] as const) {
      fs.mkdirSync(path.join(gitDir, dir), { recursive: true });
      fs.writeFileSync(path.join(gitDir, dir, file), Buffer.alloc(bytes, 1));
    }
  };

  beforeEach(() => {
    // realpath: on macOS the temp directory is reached through a symlink, and git answers with the real one.
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bica-gitmirror-real-')));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\ncat >/dev/null\nexit 0\n', { mode: 0o755 });
    originalPath = process.env.PATH ?? '';
    process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
    repo = path.join(root, 'repo');
    remote = path.join(root, 'remote');
    fs.mkdirSync(repo);
    // The workspace exists by the time `.git` is copied into it: a run makes it first. Without it
    // the copy has two directories to create, which openrsync does and GNU rsync refuses (exit 11),
    // so these tests passed on macOS and failed on Linux for a reason no run can meet.
    fs.mkdirSync(remote);
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'one');
    fill(path.join(repo, '.git'));
    said = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      said += String(chunk);
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const remoteGit = (...args: string[]): string => git(remote, ...args);
  const onRemote = (rel: string): boolean => fs.existsSync(path.join(remote, '.git', rel));

  it('sends the history and none of the caches, and git works on the other side', async () => {
    expect(await pushGitToRemote(prepFor(repo))).toEqual({ ran: true, exitCode: 0 });

    expect(onRemote('HEAD')).toBe(true);
    expect(onRemote('objects')).toBe(true);
    expect(onRemote('review')).toBe(false);
    expect(onRemote('visual-ci')).toBe(false);
    expect(onRemote('lfs')).toBe(false);
    expect(remoteGit('rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(remoteGit('fsck', '--no-dangling')).toBe('');
    expect(said).toContain('Not copied from .git');
    expect(said).toContain('lfs, review, visual-ci');
  });

  it('removes what an earlier version copied there', async () => {
    fs.mkdirSync(path.join(remote, '.git', 'review', 'asks'), { recursive: true });
    fs.writeFileSync(path.join(remote, '.git', 'review', 'asks', 'old.json'), Buffer.alloc(100_000));
    await pushGitToRemote(prepFor(repo));
    expect(onRemote('review')).toBe(false);
  });

  it('sends one of them when bica.yml asks for it', async () => {
    await pushGitToRemote(prepFor(repo), { include: ['lfs'] });
    expect(onRemote('lfs/objects/ab/cdef')).toBe(true);
    expect(onRemote('review')).toBe(false);
  });

  it('from a linked worktree: the worktree’s commit, a working diff against main, and still no caches', async () => {
    const worktree = path.join(root, 'feature');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    fs.writeFileSync(path.join(worktree, 'b.txt'), 'two\n');
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-qm', 'two');
    // A tool that keeps its files in this worktree's own git directory as well.
    fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'feature', 'review'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'feature', 'review', 'x'), Buffer.alloc(50_000));

    expect(await pushGitToRemote(prepFor(worktree))).toEqual({ ran: true, exitCode: 0 });

    // A plain repository on the remote, at the worktree's commit and on its branch.
    expect(remoteGit('rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'HEAD'));
    expect(remoteGit('symbolic-ref', '--short', 'HEAD')).toBe('feature');
    // What `--changed` asks: the files that differ from the base branch.
    expect(remoteGit('diff', '--name-only', 'main...HEAD')).toBe('b.txt');
    expect(remoteGit('log', '--format=%s', 'main..HEAD')).toBe('two');
    for (const cache of ['review', 'visual-ci', 'lfs', 'worktrees']) {
      expect(onRemote(cache)).toBe(false);
    }
  });

  it('announces a large copy before the first one, and not on the run after', async () => {
    vi.stubEnv('BICA_GIT_SYNC_WARN_MB', '0.001');
    await pushGitToRemote(prepFor(repo));
    // Largest first, which in a repository this new is git's sample hooks.
    expect(said).toMatch(/The \.git copy to stub is \d+kB \([a-z]+ \d+kB/);
    expect(said).toMatch(/objects \d+kB/);
    expect(said).toContain('BICA_GIT_SYNC=0');

    said = '';
    await pushGitToRemote(prepFor(repo));
    expect(said).not.toContain('The .git copy to');
    expect(said).not.toContain('Not copied from .git');

    // Another workspace is another first copy.
    said = '';
    await pushGitToRemote(prepFor(repo, 'k2'));
    expect(said).toContain('The .git copy to');
  });

  it('says it again after a copy that did not complete', async () => {
    vi.stubEnv('BICA_GIT_SYNC_WARN_MB', '0.001');
    const failing = { run: () => ({ status: 12, stdout: '', stderr: 'rsync error: error in rsync protocol data stream (code 12)' }) };
    expect((await pushGitToRemote(prepFor(repo), failing)).exitCode).toBe(12);
    said = '';
    await pushGitToRemote(prepFor(repo));
    expect(said).toContain('The .git copy to');
  });

  it('does not count the caches in the size it announces', async () => {
    // 1.2 MB of caches beside a few kB of history: over a 1 MB threshold only if they were counted.
    vi.stubEnv('BICA_GIT_SYNC_WARN_MB', '1');
    await pushGitToRemote(prepFor(repo));
    expect(said).not.toContain('The .git copy to');
  });
});
