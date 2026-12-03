import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { copyConfigFrom, copyFromMainHint } from '../setupWizard';
import { loadRemoteEnvConfig } from '../syncProject';
import { mainCheckoutOf } from './mainCheckout';

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  }
}

describe('a linked worktree and its main checkout', () => {
  let base: string;
  let main: string;
  let worktree: string;

  beforeEach(() => {
    // realpath: on macOS the temp directory is reached through a symlink, and git answers with the real one.
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bica-main-')));
    main = path.join(base, 'main');
    worktree = path.join(base, '9927');
    fs.mkdirSync(main);
    git(main, 'init', '-q');
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    git(main, 'worktree', 'add', '-q', '--detach', worktree);
    fs.writeFileSync(path.join(main, 'bica.yml'), 'sync:\n  mode: one-way-replica\n');
    fs.mkdirSync(path.join(main, '.bica'));
    fs.writeFileSync(path.join(main, '.bica', 'local.yml'), 'sshHost: mini\nremotePath: ~/code/x\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('finds the main checkout from the worktree, and nothing from the main checkout itself', () => {
    expect(mainCheckoutOf(worktree)).toBe(main);
    expect(mainCheckoutOf(main)).toBeUndefined();
  });

  it('says where the config can be copied from, naming the missing file', () => {
    const hint = copyFromMainHint(worktree);
    expect(hint).toContain(main);
    expect(hint).toContain('bica init --from-main');
    expect(copyFromMainHint(main)).toBe('');
  });

  it('says nothing when the main checkout has no config either', () => {
    fs.rmSync(path.join(main, 'bica.yml'));
    expect(copyFromMainHint(worktree)).toBe('');
  });

  it('copies both files, and never over one that is already there', () => {
    fs.mkdirSync(path.join(worktree, '.bica'));
    fs.writeFileSync(path.join(worktree, '.bica', 'local.yml'), 'sshHost: other\n');

    const done = copyConfigFrom(main, worktree);

    expect(done.copied).toEqual(['bica.yml']);
    expect(done.kept).toEqual([path.join('.bica', 'local.yml')]);
    expect(fs.readFileSync(path.join(worktree, 'bica.yml'), 'utf8')).toContain('one-way-replica');
    expect(fs.readFileSync(path.join(worktree, '.bica', 'local.yml'), 'utf8')).toBe('sshHost: other\n');
  });

  it('reports a file the source does not have', () => {
    fs.rmSync(path.join(main, '.bica'), { recursive: true });
    const done = copyConfigFrom(main, worktree);
    expect(done.copied).toEqual(['bica.yml']);
    expect(done.absent).toEqual([path.join('.bica', 'local.yml')]);
  });

  it('points the missing-host error at the main checkout that has one', () => {
    vi.stubEnv('BICA_SSH_HOST', '');
    expect(() => loadRemoteEnvConfig(worktree)).toThrow(/bica init --from-main/);
    expect(() => loadRemoteEnvConfig(main)).not.toThrow();
  });
});
