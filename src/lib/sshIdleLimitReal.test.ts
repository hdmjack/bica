import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { sshIdleLimitOptions } from './sshShare';

/**
 * The idle limit against the ssh that is installed, rather than against the string bica passes it.
 *
 * Reported against 0.10.20: a run printed its `exit codes:` line and then waited for more than an hour
 * on a session the remote sshd never closed, holding the lease. The limit was there to end exactly
 * that, and `sshShare.test.ts` checked that it was passed. But OpenSSH 10.5 gives a command's session
 * the channel type `session:command`, so `ChannelTimeout=session=…`, which 10.2 applied, matched
 * nothing. ssh accepted the option and said nothing. Only a real ssh shows that.
 *
 * Where it runs:
 * - Against `BICA_TEST_SSH_HOST`, when set: a host reachable without a prompt, through the user's own
 *   ssh configuration. This is how macOS is covered.
 * - Otherwise against a throwaway sshd that ssh starts itself through `ProxyCommand`, serving this user
 *   from keys made for the test. Linux's sshd serves an unprivileged user; macOS's will not (it cannot
 *   open an audit session), so there the tests are skipped unless a host is named.
 * - Nowhere when the installed ssh predates `ChannelTimeout` (9.5), since bica then passes no limit.
 *
 * Each test uses a control socket of its own in a temporary folder, never bica's, so a connection
 * opened here with a three-second limit is never one a real run joins.
 */

const LIMIT_SECONDS = 3;
const POSIX = process.platform !== 'win32';

interface Target {
  /** ssh options and the destination, ready to have a command appended. */
  args: string[];
  describe: string;
}

const scratch: string[] = [];

/** Remove a folder this file made, once its tests are done. */
function remember(dir: string): string {
  scratch.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of scratch) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function findSshd(): string | null {
  for (const candidate of ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/opt/homebrew/sbin/sshd']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** A throwaway sshd reached over stdin and stdout, or null when this machine cannot run one. */
function throwawaySshd(): Target | null {
  const sshd = findSshd();
  if (sshd === null) {
    return null;
  }
  const dir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'bica-sshd-')));
  for (const name of ['host', 'user']) {
    const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(dir, name)], {
      stdio: 'ignore',
      timeout: 10_000,
    });
    if (made.status !== 0) {
      return null;
    }
  }
  fs.copyFileSync(path.join(dir, 'user.pub'), path.join(dir, 'authorized_keys'));
  const config = path.join(dir, 'sshd_config');
  fs.writeFileSync(
    config,
    [
      `HostKey ${path.join(dir, 'host')}`,
      `AuthorizedKeysFile ${path.join(dir, 'authorized_keys')}`,
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'UsePAM no',
      // The temporary folder's owner and modes are the system's, not ones sshd would accept.
      'StrictModes no',
      'PidFile none',
      '',
    ].join('\n'),
  );
  const target: Target = {
    args: [
      // None of the user's own configuration, which may multiplex or name keys of its own.
      '-F',
      '/dev/null',
      '-o',
      `ProxyCommand=${sshd} -i -f ${config}`,
      '-o',
      `IdentityFile=${path.join(dir, 'user')}`,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
      '-o',
      'LogLevel=ERROR',
      '-o',
      'BatchMode=yes',
      'bica-throwaway-sshd',
    ],
    describe: `a throwaway ${sshd}`,
  };
  const probe = spawnSync('ssh', ['-T', ...target.args, 'echo', 'ok'], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  return probe.status === 0 && probe.stdout.trim() === 'ok' ? target : null;
}

function findTarget(): Target | null {
  if (!POSIX) {
    return null;
  }
  const host = process.env.BICA_TEST_SSH_HOST?.trim();
  if (host !== undefined && host !== '') {
    return { args: ['-o', 'BatchMode=yes', host], describe: host };
  }
  return throwawaySshd();
}

const target = findTarget();
const limit = POSIX ? sshIdleLimitOptions({ BICA_SSH_IDLE_SECONDS: String(LIMIT_SECONDS) }) : [];
const runs = target !== null && limit.length > 0;

/** Run a remote command under the limit, with options of the caller's, and time it. */
function timed(
  remote: string,
  extra: string[] = [],
): { status: number | null; seconds: number } {
  const started = Date.now();
  const result = spawnSync('ssh', [...limit, ...extra, '-T', ...target!.args, remote], {
    stdio: 'ignore',
    // Well past the limit, so a limit that does not work fails the test rather than hanging it.
    timeout: 30_000,
  });
  return { status: result.status, seconds: (Date.now() - started) / 1000 };
}

function sharedOptions(): string[] {
  // Under `/tmp`, as bica's own are: a socket path must stay under about 104 bytes, and macOS's
  // per-user temporary folder is half of that before `%C` adds 40.
  const dir = remember(fs.mkdtempSync('/tmp/bica-mux-'));
  return [
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPath=${dir}/%C`,
    '-o',
    'ControlPersist=5',
  ];
}

describe.runIf(runs)(`the idle limit, against ${target?.describe ?? 'nothing'}`, () => {
  it('ends a remote command that has gone silent', () => {
    const { status, seconds } = timed('sleep 20');
    expect(status).toBe(255);
    expect(seconds).toBeLessThan(LIMIT_SECONDS + 8);
  }, 40_000);

  it('ends one that closed its output and never reported an exit, which is how the hang looked', () => {
    // The remote half had exited and its sshd never collected it, so ssh had the end of the output
    // and no exit status, and waited for the status.
    const { status, seconds } = timed('exec >&- 2>&- </dev/null; sleep 20');
    expect(status).toBe(255);
    expect(seconds).toBeLessThan(LIMIT_SECONDS + 8);
  }, 40_000);

  it('ends it for a client that joined a shared connection, as the short calls of a run do', () => {
    // Opened by a call that finished, as a run's first probe does, and then joined: the hung call
    // was one of these.
    const shared = sharedOptions();
    expect(timed('true', shared).status).toBe(0);
    const joined = timed('exec >&- 2>&- </dev/null; sleep 20', shared);
    expect(joined.status).toBe(255);
    expect(joined.seconds).toBeLessThan(LIMIT_SECONDS + 8);
    spawnSync('ssh', [...shared, '-O', 'exit', ...target!.args], { stdio: 'ignore', timeout: 10_000 });
  }, 60_000);

  it('leaves a command alone that speaks often enough', () => {
    const { status } = timed('for i in 1 2 3; do echo tick; sleep 1; done');
    expect(status).toBe(0);
  }, 40_000);
});
