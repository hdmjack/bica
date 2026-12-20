import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { miseInstallPathLines } from './miseInstallPaths';

/**
 * Run through real shells, because the fault was a difference between them and no reading of the
 * script shows it. The message the old lines produced under zsh 5.9, with nothing installed by mise:
 *
 *     zsh:1: no matches found: /home/dev/.local/share/mise/installs/pnpm/<star>/
 *
 * and the script stopped there with status 1.
 */
describe('putting mise installs on PATH', () => {
  let home: string;
  const script = `${miseInstallPathLines().join('\n')}\n`;
  const run = (shell: string, body: string) =>
    spawnSync(shell, ['-c', `${script}${body}`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home },
    });

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bica-mise-paths-')));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  describe.each(['sh', 'bash', 'zsh'])('under %s', (shell) => {
    it('carries on to the command on a machine that has never had mise', () => {
      const r = run(shell, 'echo reached\n');
      expect(r.stderr).toBe('');
      expect(r.stdout).toBe('reached\n');
      expect(r.status).toBe(0);
    });

    it('carries on when mise is there and has installed neither tool', () => {
      fs.mkdirSync(path.join(home, '.local/share/mise/installs/pnpm'), { recursive: true });
      fs.mkdirSync(path.join(home, '.local/share/mise/installs/node'), { recursive: true });
      const r = run(shell, 'echo reached\n');
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    });

    it('adds what mise did install, and nothing that is not a directory', () => {
      const pnpm = path.join(home, '.local/share/mise/installs/pnpm/10.0.0');
      const node = path.join(home, '.local/share/mise/installs/node/22.1.0/bin');
      fs.mkdirSync(pnpm, { recursive: true });
      fs.mkdirSync(node, { recursive: true });
      const notADirectory = path.join(home, '.local/share/mise/installs/pnpm/latest');
      fs.writeFileSync(notADirectory, 'not a directory');
      const r = run(shell, 'printf "%s\\n" "$PATH"\n');
      const entries = r.stdout.trim().split(':');
      expect(entries).toContain(pnpm);
      expect(entries).toContain(node);
      expect(entries).not.toContain(notADirectory);
      expect(r.status).toBe(0);
    });

    it('leaves the shell as it found it for the command that follows', () => {
      // The helper is gone, and a glob of the user's that matches nothing behaves as that shell
      // always has: an error under zsh, the pattern itself elsewhere. Had the fix simply switched
      // zsh's option on, `ls *.log` with no logs would list the whole directory instead.
      const r = run(shell, 'type _bica_mise_paths >/dev/null 2>&1 && echo leaked; echo /nonexistent-bica/*.log\n');
      expect(r.stdout).not.toContain('leaked');
      if (shell === 'zsh') {
        expect(r.stderr).toContain('no matches found');
      } else {
        expect(r.stdout).toBe('/nonexistent-bica/*.log\n');
      }
    });
  });
});
