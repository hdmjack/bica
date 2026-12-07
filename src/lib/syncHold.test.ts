import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { holdSyncStill, mutagenSyncFlush, mutagenSyncPause } from './mutagenSession';

/**
 * The property itself, against the real Mutagen and two local folders, so it needs no remote.
 *
 * As reported against 0.10.18: a file a command created in the workspace was gone about a second
 * later, and an edit to a tracked file was put back, while the command was still running. The run
 * exited 0. Nothing here is stubbed, because what went wrong was what the real tool does with a
 * `one-way-replica` session, and a stand-in would only repeat what bica assumed about it.
 *
 * Skipped where Mutagen is not installed, which includes CI.
 */
const hasMutagen = spawnSync('mutagen', ['version'], { stdio: 'ignore' }).status === 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Milliseconds until `file` is gone, or `undefined` if it outlasts `withinMs`. */
async function goneAfter(file: string, withinMs: number): Promise<number | undefined> {
  const started = Date.now();
  while (Date.now() - started < withinMs) {
    if (!fs.existsSync(file)) {
      return Date.now() - started;
    }
    await sleep(100);
  }
  return undefined;
}

describe.skipIf(!hasMutagen)('a held sync leaves the command\'s files alone', () => {
  it('keeps a file the command creates and an edit it makes, which a live session removes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bica sync hold '));
    const local = path.join(dir, 'local');
    const workspace = path.join(dir, 'workspace');
    const session = `bica-test-hold-${String(process.pid)}-${String(Date.now())}`;
    fs.mkdirSync(local);
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(local, 'tracked.txt'), 'as committed\n');
    try {
      const created = spawnSync(
        'mutagen',
        ['sync', 'create', '--name', session, '--sync-mode', 'one-way-replica', local, workspace],
        { encoding: 'utf8' },
      );
      expect(created.status, created.stderr).toBe(0);
      expect(mutagenSyncFlush(dir, session)).toBe(true);
      expect(fs.readFileSync(path.join(workspace, 'tracked.txt'), 'utf8')).toBe('as committed\n');

      // The control: with the session live, what the command writes does not last. Without this the
      // assertions below would pass against a Mutagen that was merely slow to notice.
      const control = path.join(workspace, 'control');
      fs.writeFileSync(control, 'x');
      const removedAfter = await goneAfter(control, 20_000);
      expect(removedAfter, 'a live session should have removed the file').toBeDefined();

      const hold = holdSyncStill({
        flush: () => mutagenSyncFlush(dir, session),
        pause: () => mutagenSyncPause(dir, session),
        end: () => false,
      });
      expect(hold).toBe('paused');

      const canary = path.join(workspace, 'canary');
      fs.writeFileSync(canary, 'made by the command\n');
      fs.appendFileSync(path.join(workspace, 'tracked.txt'), 'edited by the command\n');
      // An edit made locally during the run waits for the next one.
      fs.writeFileSync(path.join(local, 'edited-here.txt'), 'x');

      // Several times longer than the live session took to remove the control.
      await sleep(Math.max(3_000, (removedAfter ?? 0) * 4));
      expect(fs.existsSync(canary)).toBe(true);
      expect(fs.readFileSync(path.join(workspace, 'tracked.txt'), 'utf8')).toBe(
        'as committed\nedited by the command\n',
      );
      expect(fs.existsSync(path.join(workspace, 'edited-here.txt'))).toBe(false);
    } finally {
      spawnSync('mutagen', ['sync', 'terminate', session], { stdio: 'ignore' });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
