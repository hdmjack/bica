import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';

import {
  BICA_SPEC_FILE,
  canonicalRemoteWorkspacePath,
  loadRemoteEnvConfig,
  BICA_WORKSPACE_SPEC_FILE,
  DEFAULT_RETURN_FLOW_PATHS,
  findBicaSpecPath,
  normalizeToSyncSpecYaml,
  resolveSyncSpecPath,
} from './syncProject';
import { claimFileName } from './lib/remoteClaim';

describe('normalizeToSyncSpecYaml', () => {
  const repoRoot = '/tmp/web-app';

  it('reads generated.inputs, and keeps them in the sync because the remote needs them', () => {
    const doc = YAML.parse(`
sync:
  ignore:
    paths:
      - node_modules
generated:
  paths:
    - ui/src/icons/essentials/Icon*.tsx
  inputs:
    - ui/src/icons/essentials/assets/*.svg
  command: pnpm --filter @float/ui run generate-icons
`) as unknown;
    const n = normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml');
    expect(n.generated?.inputs).toEqual(['ui/src/icons/essentials/assets/*.svg']);
    expect(n.syncIgnorePaths).toContain('ui/src/icons/essentials/Icon*.tsx');
    expect(n.syncIgnorePaths).not.toContain('ui/src/icons/essentials/assets/*.svg');
  });

  it('stops keeping remote copies of generated output the checkout no longer ignores', () => {
    // Reported twice: the remote kept 364 Icon*.tsx files in a folder the local tree did not have,
    // because the declaration protected them whatever git said.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-gen-drop-'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(spawnSync('git', ['init', '-q'], { cwd: repo }).status).toBe(0);
      const doc = YAML.parse(`
sync:
  ignore:
    paths:
      - node_modules
generated:
  paths:
    - ui/src/icons/essentials/Icon*.tsx
    - ui/generated/*.json
`) as unknown;
      fs.writeFileSync(path.join(repo, '.gitignore'), 'ui/generated/*.json\n');
      const n = normalizeToSyncSpecYaml(doc, repo, 'bica.yml');
      expect(n.generated?.paths).toEqual(['ui/generated/*.json']);
      expect(n.syncIgnorePaths).toContain('ui/generated/*.json');
      expect(n.syncIgnorePaths).not.toContain('ui/src/icons/essentials/Icon*.tsx');
      const said = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(said).toMatch(/ui\/src\/icons\/essentials\/Icon\*\.tsx is not ignored by git/);
    } finally {
      stderr.mockRestore();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('refuses a generated.inputs entry that leaves the workspace', () => {
    const doc = YAML.parse(`
sync:
  ignore:
    paths: []
generated:
  inputs:
    - ../elsewhere/*.svg
`) as unknown;
    expect(() => normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml')).toThrow(/\.\./);
  });

  it('accepts flat sync: { mode, ignore }', () => {
    const doc = YAML.parse(`
sync:
  mode: one-way-replica
  ignore:
    paths:
      - node_modules
returnFlow:
  paths: []
`) as unknown;
    const n = normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml');
    const keys = Object.keys(n.sync);
    expect(keys).toHaveLength(1);
    const session = n.sync[keys[0]];
    expect(session?.mode).toBe('one-way-replica');
    expect(session?.ignore?.paths).toEqual(['node_modules', '.bica']);
  });

  it('ignores *.tsbuildinfo with dist for a bica.yml that has not said, as float-javascript\'s had not', () => {
    const doc = YAML.parse(`
sync:
  ignore:
    paths:
      - node_modules
      - dist
returnFlow:
  paths: []
`) as unknown;
    const n = normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml');
    const session = n.sync[Object.keys(n.sync)[0]];
    // What the sync is configured with, not only what the report says.
    expect(session?.ignore?.paths).toEqual(['node_modules', 'dist', '*.tsbuildinfo', '.bica']);
    expect(n.syncIgnorePaths).toContain('*.tsbuildinfo');
    expect(n.companionRecordsIgnored).toEqual(['*.tsbuildinfo']);
  });

  it('defaults mode when only ignore is set (flat sync)', () => {
    const doc = YAML.parse(`
sync:
  ignore:
    paths:
      - node_modules
returnFlow:
  paths: []
`) as unknown;
    const n = normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml');
    const name = Object.keys(n.sync)[0];
    expect(n.sync[name]?.mode).toBe('one-way-replica');
    expect(n.sync[name]?.ignore?.paths).toEqual(['node_modules', '.bica']);
  });

  it('accepts legacy single named session', () => {
    const doc = YAML.parse(`
sync:
  web:
    mode: one-way-replica
`) as unknown;
    const n = normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml');
    expect(n.sync.web?.mode).toBe('one-way-replica');
  });

  it('rejects multiple legacy sessions', () => {
    const doc = YAML.parse(`
sync:
  a: { mode: x }
  b: { mode: x }
`) as unknown;
    expect(() => normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml')).toThrow(
      /exactly one session/,
    );
  });

  it('rejects empty sync', () => {
    expect(() =>
      normalizeToSyncSpecYaml({ sync: {} }, repoRoot, 'bica.yml'),
    ).toThrow(/empty/);
  });

  it('applies default returnFlow patterns when returnFlow is absent', () => {
    const doc = YAML.parse(`
sync:
  mode: one-way-replica
`) as unknown;
    const n = normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml');
    expect(n.returnFlow?.paths).toEqual([...DEFAULT_RETURN_FLOW_PATHS]);
    const session = n.sync[Object.keys(n.sync)[0]];
    for (const pattern of DEFAULT_RETURN_FLOW_PATHS) {
      expect(session?.ignore?.paths).toContain(pattern);
    }
  });

  it('merges returnFlow paths into forward ignore without duplicating user entries', () => {
    const doc = YAML.parse(`
sync:
  mode: one-way-replica
  ignore:
    paths:
      - node_modules
      - "**/*.snap"
returnFlow:
  paths:
    - "**/*.snap"
    - "**/snapshots/**"
`) as unknown;
    const n = normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml');
    expect(n.returnFlow?.paths).toEqual(['**/*.snap', '**/snapshots/**']);
    const session = n.sync[Object.keys(n.sync)[0]];
    const ignored = session?.ignore?.paths ?? [];
    expect(ignored).toEqual(['node_modules', '**/*.snap', '.bica', '**/snapshots/**']);
  });

  it('disables return-flow when returnFlow.paths is an empty list', () => {
    const doc = YAML.parse(`
sync:
  mode: one-way-replica
returnFlow:
  paths: []
`) as unknown;
    const n = normalizeToSyncSpecYaml(doc, repoRoot, 'bica.yml');
    expect(n.returnFlow?.paths).toEqual([]);
    const session = n.sync[Object.keys(n.sync)[0]];
    // Nothing the user or the return-flow asked for, but bica's own state is never synced.
    expect(session?.ignore?.paths).toEqual(['.bica']);
  });

  it("keeps bica's own state out of the live sync, in either layout", () => {
    // The live session used to send `.bica/` to the remote -- the ssh host, the generated project
    // file, the lock, the live-run marker -- and those are rewritten while the scan is running.
    const flat = normalizeToSyncSpecYaml(
      YAML.parse('sync:\n  mode: one-way-replica\n') as unknown,
      repoRoot,
      'bica.yml',
    );
    expect(flat.sync[Object.keys(flat.sync)[0]]?.ignore?.paths).toContain('.bica');

    const named = normalizeToSyncSpecYaml(
      YAML.parse('sync:\n  web:\n    mode: one-way-replica\n') as unknown,
      repoRoot,
      'bica.yml',
    );
    expect(named.sync.web?.ignore?.paths).toContain('.bica');
  });

  it('does not add .bica a second time when the user already ignores it', () => {
    for (const spelling of ['.bica', '.bica/', '/.bica']) {
      const n = normalizeToSyncSpecYaml(
        YAML.parse(
          `sync:\n  mode: one-way-replica\n  ignore:\n    paths:\n      - ${spelling}\nreturnFlow:\n  paths: []\n`,
        ) as unknown,
        repoRoot,
        'bica.yml',
      );
      expect(n.sync[Object.keys(n.sync)[0]]?.ignore?.paths).toEqual([spelling]);
    }
  });

  it('leaves syncIgnorePaths as the configured list, without bica\'s own entry', () => {
    const n = normalizeToSyncSpecYaml(
      YAML.parse(
        'sync:\n  mode: one-way-replica\n  ignore:\n    paths:\n      - node_modules\nreturnFlow:\n  paths: []\n',
      ) as unknown,
      repoRoot,
      'bica.yml',
    );
    expect(n.syncIgnorePaths).toEqual(['node_modules']);
  });
});

describe('findBicaSpecPath / resolveSyncSpecPath', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-spec-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('prefers bica.yml over bica-workspace.yml', () => {
    fs.writeFileSync(
      path.join(dir, BICA_WORKSPACE_SPEC_FILE),
      'sync:\n  x: { mode: a }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, BICA_SPEC_FILE),
      'sync:\n  mode: one-way-replica\n',
      'utf8',
    );
    expect(findBicaSpecPath(dir)?.displayName).toBe(BICA_SPEC_FILE);
    expect(resolveSyncSpecPath(dir).displayName).toBe(BICA_SPEC_FILE);
  });

  it('falls back to bica-workspace.yml', () => {
    fs.writeFileSync(
      path.join(dir, BICA_WORKSPACE_SPEC_FILE),
      'sync:\n  only: { mode: x }\n',
      'utf8',
    );
    expect(findBicaSpecPath(dir)?.displayName).toBe(BICA_WORKSPACE_SPEC_FILE);
  });
});

describe('the remote workspace path is guarded before anything deletes into it', () => {
  const unsafe = ['~', '~/', '/', '.', '..', '$HOME', '  ~  '];

  it.each(unsafe)('refuses %j', (value) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-remote-path-'));
    try {
      fs.writeFileSync(
        path.join(repoRoot, 'bica.yml'),
        'sync:\n  mode: one-way-replica\n  ignore:\n    paths: []\n',
      );
      fs.mkdirSync(path.join(repoRoot, '.bica'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, '.bica', 'local.yml'),
        // Quoted: a bare `~` is null in YAML, so it would never reach the guard being tested.
        `sshHost: somehost\nremotePath: ${JSON.stringify(value)}\n`,
      );
      // The first push mirrors the repo into this directory with deletions, so a home or root path
      // takes everything else there with it.
      expect(() => loadRemoteEnvConfig(repoRoot)).toThrow(
        /home or root directory|home directory itself/,
      );
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('accepts an ordinary workspace path', () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-remote-path-'));
    try {
      fs.writeFileSync(
        path.join(repoRoot, 'bica.yml'),
        'sync:\n  mode: one-way-replica\n  ignore:\n    paths: []\n',
      );
      fs.mkdirSync(path.join(repoRoot, '.bica'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, '.bica', 'local.yml'),
        'sshHost: somehost\nremotePath: ~/code/me/repo\n',
      );
      expect(loadRemoteEnvConfig(repoRoot).remoteWorkspacePath).toBe(
        '~/code/me/repo',
      );
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('spells a shell-expanded ~ the way local.yml does, so both take one lease', () => {
    // As reported: a worktree ran with BICA_REMOTE_PATH=~/code/float-javascript-4, which the shell
    // expanded, while the main checkout's local.yml kept the ~. Two lease files, one directory.
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-remote-path-'));
    try {
      fs.writeFileSync(
        path.join(repoRoot, 'bica.yml'),
        'sync:\n  mode: one-way-replica\n  ignore:\n    paths: []\n',
      );
      vi.stubEnv('BICA_SSH_HOST', 'somehost');
      vi.stubEnv('BICA_REMOTE_PATH', path.join(os.homedir(), 'code', 'float-javascript-4'));
      const config = loadRemoteEnvConfig(repoRoot);
      expect(config.remoteWorkspacePath).toBe('~/code/float-javascript-4');
      expect(claimFileName(config.remoteWorkspacePath)).toBe(
        claimFileName('~/code/float-javascript-4'),
      );
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('still refuses the home directory when it arrives expanded', () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-remote-path-'));
    try {
      fs.writeFileSync(
        path.join(repoRoot, 'bica.yml'),
        'sync:\n  mode: one-way-replica\n  ignore:\n    paths: []\n',
      );
      vi.stubEnv('BICA_SSH_HOST', 'somehost');
      vi.stubEnv('BICA_REMOTE_PATH', os.homedir());
      expect(() => loadRemoteEnvConfig(repoRoot)).toThrow(
        /home or root directory|home directory itself/,
      );
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('refuses an ssh host that ssh would read as an option', () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bica-remote-path-'));
    try {
      fs.writeFileSync(
        path.join(repoRoot, 'bica.yml'),
        'sync:\n  mode: one-way-replica\n  ignore:\n    paths: []\n',
      );
      fs.mkdirSync(path.join(repoRoot, '.bica'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, '.bica', 'local.yml'),
        'sshHost: -oProxyCommand=touch /tmp/pwned\nremotePath: ~/code/me/repo\n',
      );
      expect(() => loadRemoteEnvConfig(repoRoot)).toThrow(/reads? as an option|starts with/);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('what reaches the remote, by pattern rather than by exit code', () => {
  /** The ignore list a scaffolded project gets, as it arrives in the sync spec. */
  function ignorePathsFor(ignore: string[]): string[] {
    const doc = {
      sync: { mode: 'one-way-replica', ignore: { paths: ignore } },
    };
    const normalized = normalizeToSyncSpecYaml(doc, '/repo', 'bica.yml');
    return (
      (normalized.sync as Record<string, { ignore?: { paths?: string[] } }>)[
        Object.keys(normalized.sync as object)[0]
      ]?.ignore?.paths ?? []
    );
  }

  it('carries a build-info glob through to the sync spec', () => {
    // A regression here is silent: the run exits non-zero with plausible compiler output, blaming
    // the code for a remote build state that came half from one machine and half from another. So
    // the assertion is on the pattern reaching the sync, not on anything a run returns.
    expect(ignorePathsFor(['node_modules', 'dist', '*.tsbuildinfo'])).toContain(
      '*.tsbuildinfo',
    );
  });

  it('keeps every pattern it was given, in order', () => {
    const paths = ['node_modules', '.git', 'dist', '*.tsbuildinfo', 'coverage'];
    expect(ignorePathsFor(paths)).toEqual(expect.arrayContaining(paths));
  });
});

describe('canonicalRemoteWorkspacePath', () => {
  it('folds the local home back into ~', () => {
    expect(canonicalRemoteWorkspacePath('/Users/me/code/x', '/Users/me')).toBe('~/code/x');
    expect(canonicalRemoteWorkspacePath('/Users/me/code/x/', '/Users/me/')).toBe('~/code/x/');
  });

  it('leaves other paths alone, including ones that only share a prefix with home', () => {
    expect(canonicalRemoteWorkspacePath('~/code/x', '/Users/me')).toBe('~/code/x');
    expect(canonicalRemoteWorkspacePath('/srv/code/x', '/Users/me')).toBe('/srv/code/x');
    expect(canonicalRemoteWorkspacePath('/Users/meg/code/x', '/Users/me')).toBe('/Users/meg/code/x');
  });
});
