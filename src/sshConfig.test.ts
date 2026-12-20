import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  collectBuildHostCandidates,
  isGitForge,
  parseSshDestination,
  resolveUnambiguousSshHostFromUserConfig,
} from './sshConfig';
import type { SshDestination } from './sshConfig';

/**
 * The first lines of `ssh -G -F <config> <alias>` from OpenSSH_10.5p1 (macOS), for a config holding
 *
 *     Host forge-work          Host build-box           Host plain
 *       HostName github.com      HostName 10.0.0.7
 *       User git                 User dev
 *
 * Captured, not written from memory: the keywords are lower case and the alias is echoed as `host`,
 * neither of which the config file's own spelling would suggest. `plain` shows what ssh fills in
 * when the block says nothing, with the local user's name replaced.
 */
const SSH_G = {
  'forge-work': 'host forge-work\nuser git\nhostname github.com\nport 22\naddressfamily any\nbatchmode no\n',
  'build-box': 'host build-box\nuser dev\nhostname 10.0.0.7\nport 22\naddressfamily any\nbatchmode no\n',
  plain: 'host plain\nuser someone\nhostname plain\nport 22\naddressfamily any\nbatchmode no\n',
};

describe('what ssh says an alias is', () => {
  it('reads the user and the host name', () => {
    expect(parseSshDestination(SSH_G['forge-work'])).toEqual({ user: 'git', hostname: 'github.com' });
    expect(parseSshDestination(SSH_G['build-box'])).toEqual({ user: 'dev', hostname: '10.0.0.7' });
  });

  it('is not fooled by keywords that merely start the same way', () => {
    // `hostname` must not be read from `hostkeyalias`, nor `user` from `userknownhostsfile`.
    const out = 'userknownhostsfile ~/.ssh/known_hosts\nhostkeyalias x\nuser dev\nhostname box\n';
    expect(parseSshDestination(out)).toEqual({ user: 'dev', hostname: 'box' });
  });

  it('answers nothing for output that has neither', () => {
    expect(parseSshDestination('')).toEqual({ user: undefined, hostname: undefined });
  });
});

describe('telling a Git server from a machine to run on', () => {
  it('knows a login as git, whatever the server', () => {
    expect(isGitForge('gitea', { user: 'git', hostname: 'git.example.internal' })).toBe(true);
  });

  it('knows the public forges by name, with or without an alias in front', () => {
    expect(isGitForge('github.com', { user: 'someone', hostname: 'github.com' })).toBe(true);
    expect(isGitForge('work', { user: 'someone', hostname: 'ssh.dev.azure.com' })).toBe(true);
    expect(isGitForge('gitlab.com', undefined)).toBe(true);
  });

  it('leaves a build machine alone, and one whose name only resembles a forge', () => {
    expect(isGitForge('mini', { user: 'haakon', hostname: 'mini.local' })).toBe(false);
    expect(isGitForge('notgithub.com.internal', { user: 'dev', hostname: '10.0.0.3' })).toBe(false);
  });

  it('keeps an alias ssh could not describe', () => {
    expect(isGitForge('mystery', undefined)).toBe(false);
  });
});

describe('choosing a host from ~/.ssh/config', () => {
  let dir: string;
  const describeAlias = (alias: string): SshDestination | undefined =>
    alias in SSH_G ? parseSshDestination(SSH_G[alias as keyof typeof SSH_G]) : undefined;
  const configWith = (...aliases: string[]): string => {
    const file = path.join(dir, 'config');
    fs.writeFileSync(file, `Host *\n  ServerAliveInterval 30\n\n${aliases.map((a) => `Host ${a}\n`).join('\n')}`);
    return file;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-sshconfig-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not offer the Git entries', () => {
    // The report this came from: with two GitHub entries and two machines in the file, a checkout
    // with no host was told to `export BICA_SSH_HOST=github-personal`, the first name in the alphabet.
    const config = configWith('forge-work', 'build-box', 'plain');
    expect(collectBuildHostCandidates(config, describeAlias)).toEqual(['build-box', 'plain']);
  });

  it('picks the machine when it is the only one, however many Git entries sit beside it', () => {
    const config = configWith('forge-work', 'build-box');
    expect(resolveUnambiguousSshHostFromUserConfig(config, describeAlias)).toBe('build-box');
  });

  it('picks nothing when there are two machines, or none', () => {
    expect(resolveUnambiguousSshHostFromUserConfig(configWith('build-box', 'plain'), describeAlias)).toBeNull();
    expect(resolveUnambiguousSshHostFromUserConfig(configWith('forge-work'), describeAlias)).toBeNull();
  });
});
