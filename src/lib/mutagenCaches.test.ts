import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  betaSshHost,
  buildRemoteCacheRemovalScript,
  cacheFileNames,
  mutagenCacheDir,
  removeLocalSessionCaches,
  removeSessionCaches,
  stagingDirNames,
} from './mutagenCaches';
import type { SyncSessionSummary } from './mutagenSession';

function session(identifier: string, beta: string): SyncSessionSummary {
  return { name: 'run', identifier, alpha: '/repo', beta };
}

describe('where the caches are', () => {
  it('follows MUTAGEN_DATA_DIRECTORY, and falls back to ~/.mutagen', () => {
    expect(mutagenCacheDir({ MUTAGEN_DATA_DIRECTORY: '/data/m' }, '/home/me')).toBe('/data/m/caches');
    expect(mutagenCacheDir({ MUTAGEN_DATA_DIRECTORY: '' }, '/home/me')).toBe('/home/me/.mutagen/caches');
    expect(mutagenCacheDir({}, '/home/me')).toBe('/home/me/.mutagen/caches');
  });

  it('names the two files Mutagen writes, and refuses an identifier it does not recognise', () => {
    // Identifiers already begin with `sync_`; seen on Mutagen 0.18.1 with `mutagen sync list`.
    expect(cacheFileNames('sync_L5lM4pXWB8H7kStW18IcvC0lMEiRIWGfbtBxB9qzAKm')).toEqual([
      'sync_L5lM4pXWB8H7kStW18IcvC0lMEiRIWGfbtBxB9qzAKm_alpha',
      'sync_L5lM4pXWB8H7kStW18IcvC0lMEiRIWGfbtBxB9qzAKm_beta',
    ]);
    expect(cacheFileNames('../x')).toEqual([]);
    expect(cacheFileNames('a b')).toEqual([]);
    expect(cacheFileNames('')).toEqual([]);
  });
});

describe('removeLocalSessionCaches', () => {
  it('removes only the named sessions\' files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica caches '));
    try {
      for (const name of ['sync_A_alpha', 'sync_A_beta', 'sync_B_alpha', 'sync_AB_alpha']) {
        fs.writeFileSync(path.join(dir, name), '');
      }
      expect(removeLocalSessionCaches(['sync_A', 'sync_gone'], dir)).toBe(2);
      expect(fs.readdirSync(dir).sort()).toEqual(['sync_AB_alpha', 'sync_B_alpha']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('betaSshHost', () => {
  it('reads the host out of the host:path form, and is null for a local beta', () => {
    expect(betaSshHost('mini:~/code/web-app')).toBe('mini');
    expect(betaSshHost(':/tmp/b')).toBeNull();
    expect(betaSshHost('')).toBeNull();
  });
});

describe('buildRemoteCacheRemovalScript', () => {
  it('removes both files of each session from the remote\'s own data directory', () => {
    expect(buildRemoteCacheRemovalScript(['sync_A', 'sync_B'])).toBe(
      'd="${MUTAGEN_DATA_DIRECTORY:-$HOME/.mutagen}"\n' +
        'rm -f "$d/caches/sync_A_alpha" "$d/caches/sync_A_beta" "$d/caches/sync_B_alpha" "$d/caches/sync_B_beta"\n' +
        'rm -rf "$d/staging/sync_A-alpha" "$d/staging/sync_A-beta" "$d/staging/sync_B-alpha" "$d/staging/sync_B-beta"\n',
    );
  });

  it('is empty when no identifier is safe, so nothing is sent', () => {
    expect(buildRemoteCacheRemovalScript(['x; reboot'])).toBe('');
  });
});

describe('removeSessionCaches', () => {
  it('cleans here once and on each remote host once', () => {
    const local: string[][] = [];
    const remote: [string, string[]][] = [];
    removeSessionCaches(
      [session('sync_1', 'mini:/a'), session('sync_2', 'mini:/b'), session('sync_3', 'box:/c'), session('sync_4', ':/d')],
      {
        removeLocal: (ids) => (local.push(ids), 0),
        removeRemote: (host, ids) => (remote.push([host, ids]), true),
      },
    );
    expect(local).toEqual([['sync_1', 'sync_2', 'sync_3', 'sync_4']]);
    expect(remote).toEqual([
      ['mini', ['sync_1', 'sync_2']],
      ['box', ['sync_3']],
    ]);
  });

  it('says so, once per host, when the remote could not be cleaned, and carries on', () => {
    const said: string[] = [];
    removeSessionCaches([session('sync_1', 'mini:/a')], {
      removeLocal: () => 0,
      removeRemote: () => false,
      warn: (m) => void said.push(m),
    });
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('mini');
    expect(said[0]).toContain('sync_1');
  });

  it('does nothing for no sessions', () => {
    removeSessionCaches([], {
      removeLocal: () => {
        throw new Error('should not be called');
      },
    });
  });
});

describe('the staging a session ended part-way through a transfer leaves', () => {
  /** A Mutagen data directory with two sessions' caches and staging, one of them ours. */
  function dataDir(): { root: string; caches: string; staging: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bica mutagen data '));
    const caches = path.join(root, 'caches');
    const staging = path.join(root, 'staging');
    fs.mkdirSync(caches);
    for (const name of ['sync_A_beta', 'sync_B_beta']) {
      fs.writeFileSync(path.join(caches, name), '');
    }
    for (const name of ['sync_A-beta', 'sync_B-beta', 'sync_AB-beta']) {
      fs.mkdirSync(path.join(staging, name, '3f'), { recursive: true });
      fs.writeFileSync(path.join(staging, name, '3f', 'part'), 'half a file');
    }
    return { root, caches, staging };
  }

  it('names the two folders Mutagen stages in, and refuses an identifier it does not recognise', () => {
    expect(stagingDirNames('sync_A')).toEqual(['sync_A-alpha', 'sync_A-beta']);
    expect(stagingDirNames('../..')).toEqual([]);
  });

  it('is removed here with the session\'s cache, and nobody else\'s is touched', () => {
    const { root, caches, staging } = dataDir();
    try {
      expect(removeLocalSessionCaches(['sync_A'], caches)).toBe(2);
      expect(fs.readdirSync(staging).sort()).toEqual(['sync_AB-beta', 'sync_B-beta']);
      expect(fs.readdirSync(caches)).toEqual(['sync_B_beta']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('is removed on the remote by the script sent there, run for real under sh', () => {
    const { root, caches, staging } = dataDir();
    try {
      const result = spawnSync('sh', ['-s'], {
        input: buildRemoteCacheRemovalScript(['sync_A']),
        env: { ...process.env, MUTAGEN_DATA_DIRECTORY: root },
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readdirSync(staging).sort()).toEqual(['sync_AB-beta', 'sync_B-beta']);
      expect(fs.readdirSync(caches)).toEqual(['sync_B_beta']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
