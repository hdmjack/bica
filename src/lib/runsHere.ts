import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { isProcessAlive } from './fileLock';

/**
 * Which `bica run`s are going from this checkout right now.
 *
 * The workspace lease says that a run holds the workspace and names the machine and pid of its
 * client. It does not say which checkout that client was started from, and two checkouts may share
 * one workspace. A tunnel that has to start its command again while the workspace is leased needs
 * exactly that: held by a run from this checkout, the workspace holds this checkout's tree and the
 * command can start; held by a run from another, it holds theirs.
 *
 * One empty file per run, named for its pid, under `.bica/`, which is neither committed nor synced.
 * A file left by a run that was killed names a pid that is gone, or one that no lease names, and
 * either way answers nothing.
 */
function runsHereDir(repoRoot: string): string {
  return path.join(repoRoot, '.bica', 'running');
}

export function markRunHere(repoRoot: string, pid: number = process.pid): void {
  try {
    fs.mkdirSync(runsHereDir(repoRoot), { recursive: true });
    fs.writeFileSync(path.join(runsHereDir(repoRoot), String(pid)), '');
  } catch {
    // Without it a tunnel takes this run for another checkout's and waits for it: the safe way round.
  }
}

export function unmarkRunHere(repoRoot: string, pid: number = process.pid): void {
  try {
    fs.rmSync(path.join(runsHereDir(repoRoot), String(pid)), { force: true });
  } catch {
    // A file that stays names a pid that is gone.
  }
}

/** Whether the run holding a lease was started from this checkout, on this machine, and is still going. */
export function runIsFromThisCheckout(
  repoRoot: string,
  holder: { host: string; pid: number } | null,
  deps: { hostname?: () => string; alive?: (pid: number) => boolean } = {},
): boolean {
  if (holder === null || holder.host !== (deps.hostname ?? os.hostname)()) {
    return false;
  }
  if (!fs.existsSync(path.join(runsHereDir(repoRoot), String(holder.pid)))) {
    return false;
  }
  return (deps.alive ?? isProcessAlive)(holder.pid);
}
