import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { rustRemoteShellPlugin as plugin } from './rustRemoteShellPlugin';

describe('rustRemoteShellPlugin', () => {
  let dir: string;

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not autoDiscover without rust spec files', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-rust-'));
    const ctx = { repoRoot: dir };
    expect(plugin.autoDiscover(ctx)).toBe(false);
    expect(plugin.explainAutoDiscover(ctx).applicable).toBe(false);
  });

  it.each(['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'])(
    'autoDiscovers when %s exists',
    (name) => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-rust-'));
      fs.writeFileSync(path.join(dir, name), '\n', 'utf8');
      expect(plugin.autoDiscover({ repoRoot: dir })).toBe(true);
    },
  );

  describe.each(['sh', 'dash', 'bash', 'zsh'])('the preamble under a real %s', (shell) => {
    const run = (home: string, body: string) =>
      spawnSync(shell, ['-s'], {
        input: `${plugin.remoteShellPreamble({ repoRoot: home })}${body}`,
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: home },
      });

    it('carries on when rustup has never been installed', () => {
      // `. "$HOME/.cargo/env" 2>/dev/null || true` ended the script here under sh and dash: `.` is
      // a special builtin, and a failing one exits a non-interactive POSIX shell whatever follows it.
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bica-rust-')));
      const r = run(dir, 'echo reached\n');
      expect(r.stdout).toBe('reached\n');
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    });

    it('reads cargo\'s env file when there is one, and puts cargo first on PATH', () => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bica-rust-')));
      fs.mkdirSync(path.join(dir, '.cargo'));
      fs.writeFileSync(path.join(dir, '.cargo', 'env'), 'BICA_FROM_CARGO_ENV=yes\n');
      const r = run(dir, 'echo "$BICA_FROM_CARGO_ENV"; echo "$PATH"\n');
      const [fromEnv, pathLine] = r.stdout.trim().split('\n');
      expect(fromEnv).toBe('yes');
      expect(pathLine.split(':')[0]).toBe(path.join(dir, '.cargo', 'bin'));
      expect(r.status).toBe(0);
    });
  });

  it('remoteShellPreamble puts cargo on PATH and sources cargo env', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-rust-'));
    const p = plugin.remoteShellPreamble({ repoRoot: dir });
    expect(p).toContain('.cargo/env');
    expect(p).toContain('$HOME/.cargo/bin:$PATH');
  });
});
