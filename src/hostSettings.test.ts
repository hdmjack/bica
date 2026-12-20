import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addHost, HOST_NAME_ENV, listHosts, resolveHostSettings } from './hostSettings';
import { describeHosts } from './hostsCommand';
import { readLocalBicaSettings, writeLocalBicaSettings } from './localBicaSettings';
import { loadRemoteEnvConfig } from './syncProject';

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  }
}

function writeLocal(root: string, yaml: string): void {
  fs.mkdirSync(path.join(root, '.bica'), { recursive: true });
  fs.writeFileSync(path.join(root, '.bica', 'local.yml'), yaml);
}

describe('which machine a checkout runs on', () => {
  let base: string;
  let main: string;
  let worktree: string;
  const ownDefaultPath = (root: string): string =>
    `~/code/${os.userInfo().username}/${path.basename(root)}`;

  beforeEach(() => {
    // realpath: on macOS the temp directory is reached through a symlink, and git answers with the real one.
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bica-hosts-')));
    main = path.join(base, 'main');
    worktree = path.join(base, 'feature');
    fs.mkdirSync(main);
    git(main, 'init', '-q');
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    git(main, 'worktree', 'add', '-q', '--detach', worktree);
    vi.stubEnv('BICA_SSH_HOST', '');
    vi.stubEnv('BICA_REMOTE_PATH', '');
    vi.stubEnv(HOST_NAME_ENV, '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(base, { recursive: true, force: true });
  });

  describe('a linked worktree with no settings of its own', () => {
    beforeEach(() => {
      writeLocal(main, 'sshHost: mini\nremotePath: ~/code/game\nbuildDir: ~/build/game\nmaxRuns: 2\n');
    });

    it('runs on the main checkout’s machine', () => {
      // The case this exists for: 30 of one repository's 52 worktrees had no local.yml, and each
      // fell back to guessing a host from ~/.ssh/config.
      expect(loadRemoteEnvConfig(worktree).sshHost).toBe('mini');
    });

    it('keeps a remote path of its own, and does not take the build directory either', () => {
      // Taking `~/code/game` would put the worktree in the main checkout's workspace, where each
      // run replaces the other's tree. That is what `bica init --from-main` is for, when asked.
      const config = loadRemoteEnvConfig(worktree);
      expect(config.remoteWorkspacePath).toBe(ownDefaultPath(worktree));
      expect(resolveHostSettings(worktree).buildDir).toBeUndefined();
    });

    it('takes the run limit, which is about the machine', () => {
      expect(resolveHostSettings(worktree).maxRuns).toBe('2');
    });

    it('says where the host came from', () => {
      expect(loadRemoteEnvConfig(worktree).hostOrigin).toContain(main);
      expect(loadRemoteEnvConfig(main).hostOrigin).toBeUndefined();
    });

    it('prefers its own settings once it has them', () => {
      writeLocal(worktree, 'sshHost: pc\n');
      const config = loadRemoteEnvConfig(worktree);
      expect(config.sshHost).toBe('pc');
      expect(config.hostOrigin).toBeUndefined();
    });

    it('with a path of its own and no host, still takes the machine', () => {
      writeLocal(worktree, 'remotePath: ~/code/usg-feature\n');
      expect(loadRemoteEnvConfig(worktree)).toMatchObject({
        sshHost: 'mini',
        remoteWorkspacePath: '~/code/usg-feature',
      });
    });
  });

  describe('named hosts', () => {
    beforeEach(() => {
      writeLocal(
        main,
        [
          'sshHost: mini',
          'remotePath: ~/code/game',
          'maxRuns: 2',
          'hosts:',
          '  pc:',
          '  gpu:',
          '    sshHost: dev@10.0.0.9',
          '    remotePath: /srv/game',
          '    maxRuns: off',
          '  laptop: haakon@laptop.local',
          '',
        ].join('\n'),
      );
    });

    it('uses the default host when none is named', () => {
      expect(loadRemoteEnvConfig(main)).toEqual({ sshHost: 'mini', remoteWorkspacePath: '~/code/game' });
    });

    it('an entry with nothing under it is ssh <name>, at the default host’s path', () => {
      vi.stubEnv(HOST_NAME_ENV, 'pc');
      expect(loadRemoteEnvConfig(main)).toMatchObject({ sshHost: 'pc', remoteWorkspacePath: '~/code/game' });
      expect(resolveHostSettings(main).maxRuns).toBe('2');
    });

    it('an entry’s own settings win', () => {
      vi.stubEnv(HOST_NAME_ENV, 'gpu');
      expect(loadRemoteEnvConfig(main)).toMatchObject({
        sshHost: 'dev@10.0.0.9',
        remoteWorkspacePath: '/srv/game',
        hostOrigin: '--host gpu',
      });
      expect(resolveHostSettings(main).maxRuns).toBe('off');
    });

    it('a bare string is the ssh destination', () => {
      expect(resolveHostSettings(main, 'laptop').sshHost).toBe('haakon@laptop.local');
    });

    it('a named host beats BICA_SSH_HOST, which beats the default', () => {
      vi.stubEnv('BICA_SSH_HOST', 'exported-for-the-shell');
      expect(loadRemoteEnvConfig(main)).toMatchObject({
        sshHost: 'exported-for-the-shell',
        hostOrigin: 'from BICA_SSH_HOST',
      });
      vi.stubEnv(HOST_NAME_ENV, 'pc');
      expect(loadRemoteEnvConfig(main).sshHost).toBe('pc');
    });

    it('refuses a name nothing defines, and lists the ones that exist', () => {
      // Falling back to the default would be a command that worked, on the wrong machine.
      vi.stubEnv(HOST_NAME_ENV, 'pcc');
      expect(() => loadRemoteEnvConfig(main)).toThrow(/No host named "pcc".*gpu, laptop, mini, pc/s);
      expect(() => loadRemoteEnvConfig(main)).toThrow(/bica hosts add pcc/);
    });

    it('the default host answers to its ssh name', () => {
      expect(resolveHostSettings(main, 'mini')).toMatchObject({ name: 'mini', sshHost: 'mini' });
    });

    it('naming the default host with --host is the default host, not a loop', () => {
      // Found by running it: asking for "the default" passed `undefined` to a parameter whose
      // default is the selected name, which was the default host's own, for ever.
      vi.stubEnv(HOST_NAME_ENV, 'mini');
      expect(loadRemoteEnvConfig(main)).toMatchObject({
        sshHost: 'mini',
        remoteWorkspacePath: '~/code/game',
        hostOrigin: '--host mini',
      });
    });

    it('lists the same hosts whichever one is selected', () => {
      const unselected = listHosts(main);
      vi.stubEnv(HOST_NAME_ENV, 'gpu');
      expect(listHosts(main)).toEqual(unselected);
      expect(listHosts(main)[0]).toMatchObject({ name: 'mini', isDefault: true });
    });

    it('a worktree gets the main checkout’s named machines, each at its own path', () => {
      vi.stubEnv(HOST_NAME_ENV, 'gpu');
      const config = loadRemoteEnvConfig(worktree);
      expect(config.sshHost).toBe('dev@10.0.0.9');
      // Not /srv/game: that is the main checkout's workspace on that machine.
      expect(config.remoteWorkspacePath).toBe(ownDefaultPath(worktree));
      expect(config.hostOrigin).toContain(main);
      // The limit is the machine's, so it does come across.
      expect(resolveHostSettings(worktree).maxRuns).toBe('off');
    });

    it('drops a name that could not be typed after --host', () => {
      writeLocal(main, 'sshHost: mini\nhosts:\n  "-oProxyCommand=x":\n  "two words":\n  ok-1:\n');
      expect(Object.keys(readLocalBicaSettings(main).hosts ?? {})).toEqual(['ok-1']);
    });

    it('lists the default first, then the rest by name', () => {
      expect(listHosts(main).map((h) => [h.name, h.isDefault])).toEqual([
        ['mini', true],
        ['gpu', false],
        ['laptop', false],
        ['pc', false],
      ]);
      expect(describeHosts(worktree)).toContain(`mini:${ownDefaultPath(worktree)}`);
      expect(describeHosts(worktree)).toContain(`from the main checkout at ${main}`);
    });
  });

  describe('bica hosts add', () => {
    it('makes the first host the default', () => {
      expect(addHost(main, 'mini', {})).toBe('default');
      expect(readLocalBicaSettings(main)).toMatchObject({ sshHost: 'mini' });
      expect(loadRemoteEnvConfig(main).sshHost).toBe('mini');
    });

    it('adds later ones under hosts:, and writes no more than was said', () => {
      addHost(main, 'mini', {});
      expect(addHost(main, 'pc', {})).toBe('named');
      expect(addHost(main, 'gpu', { sshHost: 'dev@10.0.0.9', remotePath: '/srv/game' })).toBe('named');
      expect(readLocalBicaSettings(main).hosts).toEqual({
        pc: {},
        gpu: { sshHost: 'dev@10.0.0.9', remotePath: '/srv/game' },
      });
    });

    it('in a worktree, adds to the worktree and goes on inheriting the default', () => {
      writeLocal(main, 'sshHost: mini\n');
      expect(addHost(worktree, 'pc', {})).toBe('named');
      expect(loadRemoteEnvConfig(worktree).sshHost).toBe('mini');
      expect(resolveHostSettings(worktree, 'pc').inheritedFrom).toBeUndefined();
      expect(readLocalBicaSettings(main).hosts).toBeUndefined();
    });

    it('refuses a name ssh would read as an option', () => {
      expect(() => addHost(main, '-oProxyCommand=x', {})).toThrow(/cannot be a host name/);
    });

    it('saving one setting does not delete the other machines', () => {
      // `writeLocalBicaSettings` rewrites the whole file, and is called to save a host chosen at a
      // prompt. Before it wrote `hosts:` back, that choice erased every named machine.
      writeLocal(main, 'sshHost: mini\nhosts:\n  pc:\n    remotePath: ~/x\n');
      writeLocalBicaSettings(main, { ...readLocalBicaSettings(main), sshHost: 'other' });
      expect(readLocalBicaSettings(main)).toMatchObject({
        sshHost: 'other',
        hosts: { pc: { remotePath: '~/x' } },
      });
    });
  });
});
