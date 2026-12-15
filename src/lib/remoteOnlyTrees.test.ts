import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildPinnedPushArgs } from './pinnedSync';
import {
  type MutagenConflict,
  buildRemoveTreesScript,
  describeConflict,
  parseSessionConflicts,
  partitionConflicts,
  readSessionConflicts,
  settleRemoteOnlyTrees,
} from './remoteOnlyTrees';

/** As Mutagen 0.18.1 listed it, for a workspace-only `tools/extra` holding `node_modules`. */
const LISTED = JSON.stringify([
  {
    name: 's',
    conflicts: [
      {
        root: 'tools/extra',
        alphaChanges: [{ path: 'tools/extra', old: null, new: null }],
        betaChanges: [
          { path: 'tools/extra/node_modules', old: null, new: { kind: 'untracked' } },
        ],
      },
    ],
  },
]);

/**
 * As Mutagen 0.18.1 listed it, for a workspace-only absolute symlink, `.vscode/extensions/link`: the
 * report against 0.10.25.
 */
const LISTED_ABSOLUTE_SYMLINK = JSON.stringify([
  {
    name: 's',
    conflicts: [
      {
        root: '.vscode/extensions',
        alphaChanges: [{ path: '.vscode/extensions', old: null, new: null }],
        betaChanges: [
          {
            path: '.vscode/extensions/link',
            old: null,
            new: { kind: 'problematic', problem: 'invalid symbolic link: target is absolute' },
          },
        ],
      },
    ],
  },
]);

function conflict(root: string, betaKinds: string[]): MutagenConflict {
  return {
    root,
    alphaChanges: [{ path: root, old: null, new: null }],
    betaChanges: betaKinds.map((kind) => ({ path: `${root}/x`, old: null, new: { kind } })),
  };
}

describe('parseSessionConflicts', () => {
  it('reads the conflicts Mutagen lists', () => {
    expect(parseSessionConflicts(LISTED)?.map((c) => c.root)).toEqual(['tools/extra']);
  });

  it('reads a session with no conflicts as none', () => {
    expect(parseSessionConflicts(JSON.stringify([{ name: 's' }]))).toEqual([]);
  });

  it('reads a listing it does not recognise as unknown, not as none', () => {
    expect(parseSessionConflicts('not json')).toBeNull();
    expect(parseSessionConflicts('[]')).toBeNull();
    expect(parseSessionConflicts(JSON.stringify([{ conflicts: 'x' }]))).toBeNull();
  });
});

describe('partitionConflicts', () => {
  it('removes a tree whose remote side is only ignored content', () => {
    expect(partitionConflicts([conflict('tools/extra', ['untracked'])])).toEqual({
      removable: ['tools/extra'],
      other: [],
    });
  });

  it('removes a tree whose remote side is content Mutagen cannot sync, such as an absolute symlink', () => {
    const conflicts = parseSessionConflicts(LISTED_ABSOLUTE_SYMLINK) ?? [];
    expect(partitionConflicts(conflicts)).toEqual({ removable: ['.vscode/extensions'], other: [] });
  });

  it('leaves anything else to be reported', () => {
    const { removable, other } = partitionConflicts([
      conflict('a', ['untracked', 'file']),
      conflict('b', []),
    ]);
    expect(removable).toEqual([]);
    expect(other.map((c) => c.root)).toEqual(['a', 'b']);
  });

  it('never removes a root that is empty or climbs out of the workspace', () => {
    for (const root of ['', '/etc', '../x', 'a/../../b', 'a//b', '.']) {
      expect(partitionConflicts([conflict(root, ['untracked'])]).removable).toEqual([]);
    }
  });
});

describe('describeConflict', () => {
  it('says what the remote holds and why, since the session is gone by the time anyone looks', () => {
    const [c] = parseSessionConflicts(LISTED_ABSOLUTE_SYMLINK) ?? [];
    expect(describeConflict(c!)).toBe(
      '.vscode/extensions: remote has .vscode/extensions/link (invalid symbolic link: target is absolute)',
    );
    expect(describeConflict(conflict('y', ['file']))).toBe('y: remote has y/x (file)');
  });
});

describe('buildRemoveTreesScript', () => {
  it('removes inside the workspace only after entering it, with each root one word', () => {
    expect(buildRemoveTreesScript('~/code/repo', ['tools/extra', "it's here"])).toBe(
      `cd "$HOME/code/repo" || exit 1\nrm -rf -- 'tools/extra' 'it'\\''s here'\n`,
    );
  });
});

describe('settleRemoteOnlyTrees', () => {
  it('removes, flushes and reports clean when the conflicts are gone', () => {
    const lists = [[conflict('x', ['untracked'])], []];
    const removed: string[][] = [];
    const out = settleRemoteOnlyTrees({
      readConflicts: () => lists.shift() ?? [],
      removeTrees: (r) => (removed.push([...r]), true),
      flush: () => true,
    });
    expect(out).toEqual({ kind: 'clean', removed: ['x'] });
    expect(removed).toEqual([['x']]);
  });

  it('refuses, naming the paths, when a conflict is not one it can settle', () => {
    const out = settleRemoteOnlyTrees({
      readConflicts: () => [conflict('y', ['file'])],
      removeTrees: () => {
        throw new Error('must not remove');
      },
      flush: () => true,
    });
    expect(out).toMatchObject({ kind: 'unsettled', remaining: ['y: remote has y/x (file)'] });
  });

  it('refuses when the removal fails', () => {
    const out = settleRemoteOnlyTrees({
      readConflicts: () => [conflict('x', ['untracked'])],
      removeTrees: () => false,
      flush: () => true,
    });
    expect(out).toMatchObject({
      kind: 'unsettled',
      remaining: ['x: remote has x/x (untracked)'],
      removeFailed: true,
    });
  });

  it('proceeds as before when Mutagen cannot list conflicts', () => {
    const out = settleRemoteOnlyTrees({
      readConflicts: () => null,
      removeTrees: () => false,
      flush: () => true,
    });
    expect(out).toEqual({ kind: 'clean', removed: [] });
  });
});

/**
 * The report against 0.10.22, end to end: tree A with `x/package.json` is synced, an install puts
 * `x/node_modules` there, then tree B, without `x`, is synced to the same workspace. `x` must be gone.
 */
function twoTrees(): { dir: string; a: string; b: string; workspace: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica remote-only '));
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const workspace = path.join(dir, 'workspace');
  for (const tree of [a, b]) {
    fs.mkdirSync(path.join(tree, 'tools', 'keep'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'tools', 'keep', 'package.json'), '{}');
  }
  fs.mkdirSync(path.join(a, 'x'));
  fs.writeFileSync(path.join(a, 'x', 'package.json'), '{"name":"x"}');
  fs.mkdirSync(workspace);
  return { dir, a, b, workspace };
}

function install(workspace: string): void {
  for (const pkg of ['x', path.join('tools', 'keep')]) {
    fs.mkdirSync(path.join(workspace, pkg, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(workspace, pkg, 'node_modules', 'dep', 'index.js'), '');
  }
}

const hasMutagen = spawnSync('mutagen', ['version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!hasMutagen)('a live sync over a workspace another tree filled', () => {
  function mutagen(...args: string[]): void {
    const r = spawnSync('mutagen', args, { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  }
  function session(name: string, from: string, workspace: string): void {
    mutagen('sync', 'create', '--name', name, '--sync-mode', 'one-way-replica', '--ignore', 'node_modules', from, workspace);
    mutagen('sync', 'flush', name);
  }

  it('removes a directory the tree no longer has, ignored content and all', () => {
    const { dir, a, b, workspace } = twoTrees();
    const name = `bica-test-remote-only-${String(process.pid)}-${String(Date.now())}`;
    try {
      session(`${name}-a`, a, workspace);
      mutagen('sync', 'terminate', `${name}-a`);
      install(workspace);

      session(`${name}-b`, b, workspace);
      // What 0.10.22 left: Mutagen will not delete ignored content, so `x` survived whole.
      expect(fs.existsSync(path.join(workspace, 'x', 'package.json'))).toBe(true);

      const out = settleRemoteOnlyTrees({
        readConflicts: () => readSessionConflicts(`${name}-b`),
        removeTrees: (roots) => {
          for (const r of roots) {
            fs.rmSync(path.join(workspace, r), { recursive: true, force: true });
          }
          return true;
        },
        flush: () => spawnSync('mutagen', ['sync', 'flush', `${name}-b`]).status === 0,
      });
      expect(out).toEqual({ kind: 'clean', removed: ['x'] });
      expect(fs.existsSync(path.join(workspace, 'x'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'tools', 'keep', 'node_modules', 'dep'))).toBe(true);
    } finally {
      for (const s of ['a', 'b']) {
        spawnSync('mutagen', ['sync', 'terminate', `${name}-${s}`], { stdio: 'ignore' });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasMutagen)('a live sync over a workspace holding an absolute symlink', () => {
  it('removes the symlink the tree does not have, and the run can go ahead', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica remote-only symlink '));
    const tree = path.join(dir, 'tree');
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(path.join(tree, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(tree, '.vscode', 'settings.json'), '{}');
    fs.mkdirSync(path.join(workspace, '.vscode', 'extensions'), { recursive: true });
    fs.symlinkSync(dir, path.join(workspace, '.vscode', 'extensions', 'link'));
    const name = `bica-test-remote-symlink-${String(process.pid)}-${String(Date.now())}`;
    const mutagen = (...args: string[]) => spawnSync('mutagen', args, { encoding: 'utf8' });
    try {
      const created = mutagen(
        'sync', 'create', '--name', name, '--sync-mode', 'one-way-replica', '--ignore', 'node_modules', tree, workspace,
      );
      expect(created.status, created.stderr).toBe(0);
      expect(mutagen('sync', 'flush', name).status).toBe(0);
      // What 0.10.25 refused over: Mutagen lists the link as problematic and leaves it.
      expect(fs.lstatSync(path.join(workspace, '.vscode', 'extensions', 'link')).isSymbolicLink()).toBe(true);

      const out = settleRemoteOnlyTrees({
        readConflicts: () => readSessionConflicts(name),
        removeTrees: (roots) => {
          for (const r of roots) {
            fs.rmSync(path.join(workspace, r), { recursive: true, force: true });
          }
          return true;
        },
        flush: () => mutagen('sync', 'flush', name).status === 0,
      });
      expect(out).toEqual({ kind: 'clean', removed: ['.vscode/extensions'] });
      expect(fs.existsSync(path.join(workspace, '.vscode', 'extensions'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, '.vscode', 'settings.json'))).toBe(true);
    } finally {
      mutagen('sync', 'terminate', name);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const hasRsync = spawnSync('rsync', ['--version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!hasRsync)('a pinned push over a workspace another tree filled', () => {
  function push(from: string, workspace: string): void {
    const r = spawnSync(
      'rsync',
      buildPinnedPushArgs({
        source: `${from}/`,
        dest: `${workspace}/`,
        syncIgnorePaths: ['node_modules'],
        returnFlowPaths: [],
      }),
      { encoding: 'utf8' },
    );
    expect(r.status, r.stderr).toBe(0);
  }

  it('removes a directory the tree no longer has, and keeps node_modules where the tree has the directory', () => {
    const { dir, a, b, workspace } = twoTrees();
    try {
      push(a, workspace);
      install(workspace);
      push(b, workspace);
      expect(fs.existsSync(path.join(workspace, 'x'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'tools', 'keep', 'node_modules', 'dep'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
