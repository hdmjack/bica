import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { mutagenCacheDir, removeLocalSessionCaches } from './mutagenCaches';

/**
 * Against the real Mutagen, two local folders and its real data directory, so it needs no remote.
 *
 * As reported against 0.10.21: four sessions ended part-way through large first syncs left 42 GB in
 * the remote's `~/.mutagen/staging`, after bica had removed their caches. The names asserted here are
 * the ones Mutagen 0.18.1 uses, which a stand-in could only repeat from what bica assumed.
 *
 * Skipped where Mutagen is not installed, which includes CI.
 */
const hasMutagen = spawnSync('mutagen', ['version'], { stdio: 'ignore' }).status === 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(!hasMutagen)('a session ended mid-transfer', () => {
  it('leaves a staging folder under its identifier, which the cleanup removes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica staging '));
    const local = path.join(dir, 'local');
    const workspace = path.join(dir, 'workspace');
    const session = `bica-test-staging-${String(process.pid)}-${String(Date.now())}`;
    fs.mkdirSync(workspace);
    // Enough to be caught part-way: a gigabyte-sized checkout is what was reported, but a few
    // hundred megabytes of incompressible files are still being staged a second or two in.
    for (let d = 0; d < 8; d++) {
      fs.mkdirSync(path.join(local, `d${String(d)}`), { recursive: true });
      for (let f = 0; f < 50; f++) {
        fs.writeFileSync(path.join(local, `d${String(d)}`, `f${String(f)}`), Buffer.alloc(1 << 20, d * 50 + f));
      }
    }
    const staging = path.join(path.dirname(mutagenCacheDir()), 'staging');
    let identifier = '';
    try {
      const created = spawnSync(
        'mutagen',
        ['sync', 'create', '--name', session, '--sync-mode', 'one-way-replica', local, workspace],
        { encoding: 'utf8' },
      );
      expect(created.status, created.stderr).toBe(0);
      identifier =
        /^Identifier: (\S+)$/m.exec(
          spawnSync('mutagen', ['sync', 'list', session], { encoding: 'utf8' }).stdout,
        )?.[1] ?? '';
      expect(identifier).toMatch(/^sync_/);

      const ours = path.join(staging, `${identifier}-beta`);
      const started = Date.now();
      while (!fs.existsSync(ours) && Date.now() - started < 30_000) {
        await sleep(50);
      }
      expect(fs.existsSync(ours), `Mutagen never staged into ${ours}`).toBe(true);

      spawnSync('mutagen', ['sync', 'terminate', session], { stdio: 'ignore' });
      // The bug's precondition: Mutagen itself leaves it.
      expect(fs.existsSync(ours)).toBe(true);

      removeLocalSessionCaches([identifier]);
      expect(fs.existsSync(ours)).toBe(false);
      expect(fs.existsSync(path.join(staging, `${identifier}-alpha`))).toBe(false);
    } finally {
      spawnSync('mutagen', ['sync', 'terminate', session], { stdio: 'ignore' });
      if (/^sync_[A-Za-z0-9]+$/.test(identifier)) {
        for (const side of ['alpha', 'beta']) {
          fs.rmSync(path.join(staging, `${identifier}-${side}`), { recursive: true, force: true });
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
