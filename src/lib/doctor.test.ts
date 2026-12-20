import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { rustRemoteShellPlugin } from '../plugins/rustRemoteShellPlugin';
import { formatReport, hasProblem, runChecks } from './doctor';
import type { CheckResult, DoctorProbes } from './doctor';

/** A machine where everything is in order, which each test then breaks in one way. */
function healthy(over: Partial<DoctorProbes> = {}): DoctorProbes {
  return {
    localCommand: () => ({ ok: true, stdout: 'v1.2.3\n', stderr: '' }),
    remoteScript: (script) => {
      if (script.includes('echo BICA_OK')) {
        return { status: 0, stdout: 'BICA_OK\n', stderr: '' };
      }
      if (script.includes('command -v zsh')) {
        return { status: 0, stdout: 'BICA_OK\n', stderr: '' };
      }
      if (script.includes('for t in')) {
        return {
          status: 0,
          stdout: 'HAVE node\nHAVE pnpm\nHAVE rsync\nHAVE git\n',
          stderr: '',
        };
      }
      if (script.includes('ssh -V')) {
        return { status: 0, stdout: 'OpenSSH_9.6p1\n', stderr: '' };
      }
      if (script.includes('uptime')) {
        return { status: 0, stdout: 'LOAD 1.20\nCORES 10\n', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
    nodeVersion: 'v22.17.0',
    platform: 'darwin',
    config: { ok: true, sshHost: 'mini', remoteWorkspacePath: '~/code/me/repo' },
    bicaIsGitignored: true,
    syncIgnorePaths: ['node_modules', '.git', 'dist', '*.tsbuildinfo'],
    loginShell: 'zsh',
    toolingPreamble: 'export PATH="/shims:$PATH"\n',
    ...over,
  };
}

const find = (results: CheckResult[], name: string): CheckResult => {
  const hit = results.find((r) => r.name.startsWith(name));
  if (hit === undefined) {
    throw new Error(`no check named ${name} in ${results.map((r) => r.name).join(', ')}`);
  }
  return hit;
};

describe('what the doctor reports', () => {
  it('passes a machine that is set up', () => {
    const results = runChecks(healthy());
    expect(hasProblem(results)).toBe(false);
    expect(results.every((r) => r.status === 'ok')).toBe(true);
  });

  it('fails an old Node, naming the version it needs', () => {
    const results = runChecks(healthy({ nodeVersion: 'v20.11.0' }));
    expect(find(results, 'Node').status).toBe('problem');
    expect(find(results, 'Node').detail).toContain('22');
  });

  it('fails a missing local tool with the command to install it', () => {
    const results = runChecks(
      healthy({
        localCommand: (command) =>
          command === 'mutagen'
            ? { ok: false, stdout: '', stderr: 'not found' }
            : { ok: true, stdout: 'ok\n', stderr: '' },
      }),
    );
    const mutagen = find(results, 'Mutagen');
    expect(mutagen.status).toBe('problem');
    expect(mutagen.fix).toContain('brew install');
  });

  it('reports one problem, not six, when ssh does not work', () => {
    // A newcomer whose key is not set up should see the cause, not every consequence of it.
    const results = runChecks(
      healthy({
        remoteScript: () => ({
          status: 255,
          stdout: '',
          stderr: 'ssh: Could not resolve hostname mini\n',
        }),
      }),
    );
    expect(results.filter((r) => r.status === 'problem')).toHaveLength(1);
    const ssh = find(results, 'ssh mini');
    expect(ssh.detail).toContain('Could not resolve hostname');
    expect(find(results, 'Remote tooling').status).toBe('skipped');
  });

  it('checks remote tooling with the PATH a run uses, not a bare login shell', () => {
    // Without bica's preamble a version manager's shims are absent, and the check would report node
    // and pnpm missing on a remote where every run finds them.
    let sawPreamble = false;
    runChecks(
      healthy({
        remoteScript: (script) => {
          if (script.includes('for t in')) {
            sawPreamble = script.includes('export PATH="/shims:$PATH"');
            return { status: 0, stdout: 'HAVE node\n', stderr: '' };
          }
          return { status: 0, stdout: 'BICA_OK\n', stderr: '' };
        },
      }),
    );
    expect(sawPreamble).toBe(true);
  });

  it('does not call a check that said nothing a pass', () => {
    // What happened on a new Linux machine with no Rust, in a Rust project: the script stopped
    // before its loop, printed nothing, and the doctor reported "cargo, rustup are on PATH" and
    // "Ready". No MISS lines is not the same as every tool present.
    const results = runChecks(
      healthy({
        toolchain: ['cargo', 'rustup'],
        remoteScript: (script) =>
          script.includes('for t in')
            ? { status: 2, stdout: '', stderr: '' }
            : { status: 0, stdout: 'BICA_OK\n', stderr: '' },
      }),
    );
    const declared = find(results, 'Declared toolchain');
    expect(declared.status).toBe('problem');
    expect(declared.detail).toContain('could not be checked on mini');
    expect(declared.detail).toContain('cargo, rustup');
    expect(declared.detail).toContain('exited 2');
    expect(declared.detail).not.toContain('are on PATH');
    const tooling = find(results, 'Remote tooling');
    expect(tooling.status).toBe('warning');
    expect(tooling.detail).toContain('node, pnpm, rsync, git');
    expect(hasProblem(results)).toBe(true);
  });

  it('counts a tool as present only when the reply names it', () => {
    const results = runChecks(
      healthy({
        toolchain: ['cargo', 'rustup', 'ninja'],
        remoteScript: (script) =>
          script.includes('for t in cargo')
            ? { status: 0, stdout: 'HAVE cargo\nMISS ninja\n', stderr: 'sh: 3: something broke\n' }
            : script.includes('for t in')
              ? { status: 0, stdout: 'HAVE node\nHAVE pnpm\nHAVE rsync\nHAVE git\n', stderr: '' }
              : { status: 0, stdout: 'BICA_OK\n', stderr: '' },
      }),
    );
    const declared = find(results, 'Declared toolchain');
    expect(declared.status).toBe('problem');
    // rustup is the one nobody answered for; ninja was answered, and cargo is there.
    expect(declared.detail).toContain('stopped before it answered for rustup');
    expect(declared.detail).toContain('something broke');
    expect(find(results, 'Remote tooling').status).toBe('ok');
  });

  describe.each(['sh', 'dash', 'bash', 'zsh'])('asked through a real %s', (shell) => {
    // The whole path, as the PC ran it: the Rust plugin's PATH setup in front of the question, a
    // home directory rustup has never touched, and a shell that is not bash. Under sh and dash the
    // old setup line ended the script there and the reply was empty.
    it('says a tool is missing on a machine with no Rust, and does not go quiet', () => {
      const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bica-doctor-home-')));
      try {
        const results = runChecks(
          healthy({
            toolchain: ['bica-no-such-tool'],
            toolingPreamble: rustRemoteShellPlugin.remoteShellPreamble({ repoRoot: home }),
            remoteScript: (script) => {
              if (!script.includes('for t in')) {
                return { status: 0, stdout: 'BICA_OK\n', stderr: '' };
              }
              const r = spawnSync(shell, ['-s'], {
                input: script,
                encoding: 'utf8',
                env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home },
              });
              return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
            },
          }),
        );
        const declared = find(results, 'Declared toolchain');
        expect(declared.detail).toBe('mini has no bica-no-such-tool');
        expect(declared.status).toBe('problem');
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });

  it('warns rather than fails when a tool the remote may not need is absent', () => {
    const results = runChecks(
      healthy({
        remoteScript: (script) =>
          script.includes('for t in')
            ? { status: 0, stdout: 'HAVE node\nMISS pnpm\nHAVE rsync\nHAVE git\n', stderr: '' }
            : { status: 0, stdout: 'BICA_OK\n', stderr: '' },
      }),
    );
    const tooling = find(results, 'Remote tooling');
    expect(tooling.status).toBe('warning');
    expect(tooling.detail).toContain('pnpm');
    expect(hasProblem(results)).toBe(false);
  });

  it('fails a remote without the login shell bica uses, and says which to set', () => {
    const results = runChecks(
      healthy({
        remoteScript: (script) =>
          script.includes('command -v zsh')
            ? { status: 1, stdout: '', stderr: '' }
            : script.includes('echo BICA_OK')
              ? { status: 0, stdout: 'BICA_OK\n', stderr: '' }
              : { status: 0, stdout: '', stderr: '' },
      }),
    );
    const shell = find(results, 'Remote zsh');
    expect(shell.status).toBe('problem');
    expect(shell.fix).toContain('BICA_LOGIN_SHELL');
  });

  it('warns when the remote is labouring, and points at what to look for', () => {
    // The question "why is my machine loud" in another form: three servers from earlier runs once
    // span at full tilt for a week before anybody noticed.
    const results = runChecks(
      healthy({
        remoteScript: (script) =>
          script.includes('uptime')
            ? { status: 0, stdout: 'LOAD 31.4\nCORES 10\n', stderr: '' }
            : script.includes('for t in')
              ? { status: 0, stdout: 'HAVE node\n', stderr: '' }
              : { status: 0, stdout: 'BICA_OK\n', stderr: '' },
      }),
    );
    const load = find(results, 'Remote load');
    expect(load.status).toBe('warning');
    expect(load.detail).toContain('31.4');
    expect(load.fix).toContain('earlier run');
    // Busy is not broken: nothing here stops a run.
    expect(hasProblem(results)).toBe(false);
  });

  it('warns about an OpenSSH too old for tunnels, without failing the rest', () => {
    const results = runChecks(
      healthy({
        remoteScript: (script) =>
          script.includes('ssh -V')
            ? { status: 0, stdout: 'OpenSSH_6.6p1\n', stderr: '' }
            : script.includes('for t in')
              ? { status: 0, stdout: 'HAVE node\n', stderr: '' }
              : { status: 0, stdout: 'BICA_OK\n', stderr: '' },
      }),
    );
    const openssh = find(results, 'Remote OpenSSH');
    expect(openssh.status).toBe('warning');
    expect(openssh.fix).toContain('6.7');
    expect(hasProblem(results)).toBe(false);
  });

  it('tells someone with no config to run init, and skips what it cannot know', () => {
    const results = runChecks(
      healthy({ config: { ok: false, reason: 'no bica.yml here' } }),
    );
    expect(find(results, 'Configuration').fix).toContain('bica init');
    expect(find(results, 'Remote').status).toBe('skipped');
  });

  it('warns when .bica is committable', () => {
    const results = runChecks(healthy({ bicaIsGitignored: false }));
    expect(find(results, 'Local settings').status).toBe('warning');
  });
});

describe('the report', () => {
  const plain = {
    ok: (s: string) => s,
    bad: (s: string) => s,
    warn: (s: string) => s,
    dim: (s: string) => s,
  };

  it('lists every check, including what it skipped', () => {
    const report = formatReport(
      [
        { name: 'A', status: 'ok', detail: 'fine' },
        { name: 'B', status: 'skipped', detail: 'not reached' },
      ],
      plain,
    );
    expect(report).toContain('A: fine');
    expect(report).toContain('B: not reached');
  });

  it('gathers the fixes under one heading rather than scattering them', () => {
    const report = formatReport(
      [
        { name: 'A', status: 'problem', detail: 'broken', fix: 'do this' },
        { name: 'B', status: 'ok', detail: 'fine' },
      ],
      plain,
    );
    expect(report).toContain('What to do:');
    expect(report).toContain('do this');
    expect(report).toContain('1 thing to fix');
  });

  it('says ready when nothing is wrong, and counts what is merely worth knowing', () => {
    expect(formatReport([{ name: 'A', status: 'ok', detail: 'fine' }], plain)).toContain(
      'Ready.',
    );
    const withWarning = formatReport(
      [{ name: 'A', status: 'warning', detail: 'hmm', fix: 'maybe' }],
      plain,
    );
    expect(withWarning).toContain('Ready.');
    expect(withWarning).toContain('1 thing worth knowing');
  });
});

describe('config that would mislead the remote compiler', () => {
  it('warns when build output is withheld but the record describing it is sent', () => {
    // The failure this prevents: several dozen type errors in a consumer package, existing neither
    // locally nor in CI, because the remote was told a package was already built and typechecked
    // against whatever dist the last branch left there.
    const results = runChecks(
      healthy({ syncIgnorePaths: ['node_modules', '.git', 'dist'] }),
    );
    const check = find(results, 'Sync ignores');
    expect(check.status).toBe('warning');
    expect(check.fix).toContain('*.tsbuildinfo');
    // Runs still work; they just answer about a state that exists nowhere. Not a blocker.
    expect(hasProblem(results)).toBe(false);
  });

  it('is satisfied when both halves are kept off the remote', () => {
    expect(find(runChecks(healthy()), 'Sync ignores').status).toBe('ok');
  });

  it('suggests writing down a record bica ignored on the config\'s behalf', () => {
    // The default makes runs right; bica.yml should still say so, for a teammate on an older bica.
    const results = runChecks(
      healthy({
        syncIgnorePaths: ['node_modules', '.git', 'dist', '*.tsbuildinfo'],
        defaultedIgnores: ['*.tsbuildinfo'],
      }),
    );
    const check = find(results, 'Sync ignores');
    expect(check.status).toBe('warning');
    expect(check.detail).toContain('bica is ignoring "*.tsbuildinfo"');
    expect(check.fix).toContain('Add "*.tsbuildinfo" to sync.ignore.paths in bica.yml');
    expect(hasProblem(results)).toBe(false);
  });

  it('says nothing about ignoring the record alone, which is merely slower', () => {
    // The remote rebuilds what it cannot prove is current: correct, and not worth a warning.
    const results = runChecks(
      healthy({ syncIgnorePaths: ['node_modules', '*.tsbuildinfo'] }),
    );
    expect(find(results, 'Sync ignores').status).toBe('ok');
  });
});
