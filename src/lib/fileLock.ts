import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Advisory inter-process locks.
 *
 * Exclusivity comes from one primitive: a lock is published by `link()`ing a fully-written staging
 * file onto the lock path. `link` fails if the path exists, so exactly one process can claim it, and
 * because the content is already in the file, there is never an instant where a lock is visible
 * without its holder recorded. Nothing here depends on elapsed time.
 *
 * These cover the *local* coordination points only — the return-flow pull and pinned-worktree
 * creation, whose contended resources really are local to this checkout. The remote workspace is
 * guarded by a lease that lives on the remote (see `remoteClaim.ts`), because a lock here could not
 * see a run launched from a sibling clone resolving to the same remote path.
 *
 * A holder that died without releasing leaves its file behind. Acquisition decides what to do with
 * such a file *structurally* rather than by age: a parseable pid is authoritative and only liveness
 * matters, while unparseable content cannot be one of ours (we never publish an incomplete lock) and is
 * therefore debris to be cleared immediately. Clearing one is itself contended when several processes
 * find the same dead lock at once; {@link removeIfStillJudged} is how exactly one of them gets to.
 */

export interface LockHolder {
  pid: number;
  /** ISO timestamp of acquisition, for the "held by" message. */
  acquiredAt: string;
  /** Command line that took the lock, for the "held by" message. */
  command: string;
}

export interface HeldLock {
  filePath: string;
  release(): void;
}

function describeSelf(): LockHolder {
  return {
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
    command: process.argv.slice(1).join(' '),
  };
}

/** The raw bytes of `filePath` as text, or null when it does not exist or cannot be read. */
function readRaw(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseLockHolder(raw: string): LockHolder | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { pid?: unknown }).pid === 'number'
    ) {
      const holder = parsed as LockHolder;
      return {
        pid: holder.pid,
        acquiredAt:
          typeof holder.acquiredAt === 'string' ? holder.acquiredAt : 'unknown',
        command: typeof holder.command === 'string' ? holder.command : 'unknown',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function readLockHolder(filePath: string): LockHolder | null {
  const raw = readRaw(filePath);
  return raw === null ? null : parseLockHolder(raw);
}

/**
 * Whether `pid` is still running. `kill(pid, 0)` performs the permission/existence check without
 * delivering a signal; EPERM means the process exists but belongs to another user, which still
 * counts as alive.
 *
 * Pid reuse is the one thing this cannot rule out: a lock left by a dead process whose pid has since
 * been recycled reads as alive. That errs in the safe direction — the resource is treated as taken
 * rather than handed to a second run — and the caller is told who holds it, so a wedged one can be
 * cleared deliberately.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    return (e as { code?: string } | null)?.code === 'EPERM';
  }
}

/** Distinguishes concurrent staging files within one process, so they cannot collide either. */
let stagingCounter = 0;

/**
 * Claim `filePath` atomically, with the holder's identity already in it.
 *
 * The obvious implementation — `open(…, 'wx')` then write the pid — is wrong, and wrong in a way that
 * defeats the whole lock. Between the create and the write, the file exists but is *empty*; a second
 * process arriving in that window reads no pid, concludes the lock is abandoned, deletes it and takes
 * it. Both then believe they hold it. Simultaneous starts land in that window nearly every time, so
 * this failed reproducibly rather than rarely.
 *
 * Writing the content to a staging file first and then `link()`ing it into place closes the window:
 * `link` fails with EEXIST if the target exists, so the claim is still exclusive, but the file is
 * fully populated the instant it becomes visible. There is no moment at which a lock exists without
 * its holder.
 */
function writeLockFileExclusive(filePath: string): boolean {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  stagingCounter += 1;
  const staging = `${filePath}.${String(process.pid)}.${String(stagingCounter)}.staging`;
  fs.writeFileSync(staging, `${JSON.stringify(describeSelf())}\n`, 'utf8');
  try {
    fs.linkSync(staging, filePath);
    return true;
  } catch (e: unknown) {
    if ((e as { code?: string } | null)?.code === 'EEXIST') {
      return false;
    }
    throw e;
  } finally {
    try {
      fs.unlinkSync(staging);
    } catch {
      // The link (when it succeeded) keeps the inode alive; losing the staging name is harmless.
    }
  }
}

/** How many abandoned reclaim tickets deep {@link removeIfStillJudged} will dig before giving up. */
const MAX_TICKET_DEPTH = 3;

/**
 * Remove `filePath`, but only if it still holds exactly `judged`: the content we read and found to be a
 * dead holder or debris. Returns whether this call removed it.
 *
 * The hard part is several processes finding the same dead lock at once. Checking the file and then
 * deleting it is two steps, and POSIX has no compare-and-delete to join them, so this happened:
 *
 *   A and B both read the lock and see a dead pid
 *   B checks it is unchanged, deletes it, and takes the lock with its own live file
 *   A checks it is unchanged (before B's delete), then deletes -- B's live lock
 *   A takes the lock; A and B both believe they hold it
 *
 * Comparing inodes between the check and the delete narrowed that window but could not close it, and
 * CI on Linux hit it: two of eight racers won a dead lock. `proper-lockfile` has the same check-then-
 * delete gap, and `flock` needs a native binding.
 *
 * What closes it is making one process responsible for each dead lock. Before deleting, a reclaimer
 * must take a ticket: a file named after a hash of the content it judged, created with the same
 * exclusive `link` as a lock. Only the ticket holder may delete a lock with that content, so while it
 * holds the ticket nobody else can remove or replace the file (its owner is dead, a new lock cannot be
 * linked over an existing one, and every other reclaimer of that content is refused the ticket). The
 * holder re-reads the lock under the ticket and deletes it only if the content is still what was
 * judged. A reclaimer that judged a lock long gone finds different content and deletes nothing.
 *
 * Content identifies a lock well enough for this. A dead process cannot write a new lock, so a live
 * lock never has the bytes of a dead one; and debris that recurs with the same bytes is still debris.
 *
 * A ticket holder that dies mid-reclaim leaves its ticket behind, which would block that lock forever.
 * A ticket records its holder exactly like a lock does, so a ticket whose holder is dead is cleared by
 * this same procedure, one level down, and the next attempt proceeds.
 */
export function removeIfStillJudged(filePath: string, judged: string, depth = 0): boolean {
  const ticket = `${filePath}.reclaim-${createHash('sha256').update(judged).digest('hex').slice(0, 16)}`;
  if (writeLockFileExclusive(ticket)) {
    try {
      if (readRaw(filePath) !== judged) {
        // Someone reclaimed it before we got the ticket; whatever is there now is not ours to judge.
        return false;
      }
      try {
        fs.unlinkSync(filePath);
        return true;
      } catch {
        // Only something outside this protocol -- an older bica, or a person -- removes it while we hold
        // the ticket. The path is clear either way, and the caller's next attempt settles who claims it.
        return false;
      }
    } finally {
      try {
        fs.unlinkSync(ticket);
      } catch {
        // Nobody else removes a ticket whose holder is alive, so this cannot fail in practice.
      }
    }
  }

  // Another process holds the ticket for this exact lock. If it is alive, the reclaim is in hand.
  if (depth >= MAX_TICKET_DEPTH) {
    return false;
  }
  const ticketRaw = readRaw(ticket);
  if (ticketRaw === null) {
    // Released between our attempt and this read: the reclaim finished. The caller retries.
    return false;
  }
  const ticketHolder = parseLockHolder(ticketRaw);
  if (ticketHolder === null || !isProcessAlive(ticketHolder.pid)) {
    // Abandoned by a reclaimer that died. Clear it the same way, so the caller's next attempt can
    // take it. The lock itself is not removed on this pass.
    removeIfStillJudged(ticket, ticketRaw, depth + 1);
  }
  return false;
}

function releaseIfOurs(filePath: string): void {
  const holder = readLockHolder(filePath);
  // A lock we already lost to a stale-takeover belongs to someone else now; leave it alone.
  if (holder !== null && holder.pid !== process.pid) {
    return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Already gone (stale takeover, manual cleanup) — nothing to undo.
  }
}

/**
 * Take `filePath` if it is free, or if the recorded holder is no longer running. Returns null when
 * a live process holds it — callers decide whether that is an error (explicit workspace) or a signal to
 * try again later.
 */
export function tryAcquireLock(filePath: string): HeldLock | null {
  // Bounded so a pathological churn cannot spin forever. A round that removes a dead or foreign file
  // does not count against the budget: the remover must get its attempt at the vacancy it made, or a
  // reclaim that happened to land on the last round could leave the lock free with nobody holding it.
  for (let round = 0, fruitless = 0; fruitless < 3 && round < 10; round++) {
    if (writeLockFileExclusive(filePath)) {
      return { filePath, release: () => releaseIfOurs(filePath) };
    }

    const raw = readRaw(filePath);
    if (raw === null) {
      // Released or reclaimed between our attempt and this read. Try again.
      fruitless += 1;
      continue;
    }
    const holder = parseLockHolder(raw);
    if (holder !== null && isProcessAlive(holder.pid)) {
      // Parseable with a pid: authoritative, whatever wrote it. Liveness alone decides.
      return null;
    }

    // Either the owner is gone, or the content is unparseable. bica publishes a lock complete --
    // content and all -- in a single atomic `link`, so there is no instant at which one of ours is
    // visible without its pid. Unparseable therefore means this file is not one of our locks: debris
    // from a process killed mid-write by an older build, or something another tool left here. Neither
    // is a claim, and no amount of waiting will turn it into one, so reclaim it now rather than guessing
    // at an age that makes it safe.
    if (!removeIfStillJudged(filePath, raw)) {
      fruitless += 1;
    }
  }
  return null;
}

/**
 * Take `filePath`, waiting up to `timeoutMs` for a live holder to finish. Used for the short
 * repo-wide return-flow lock, where queueing is the desired behaviour rather than an error.
 */
export async function acquireLockWithWait(
  filePath: string,
  options: { timeoutMs: number; pollMs?: number },
): Promise<HeldLock | null> {
  const pollMs = options.pollMs ?? 200;
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    const lock = tryAcquireLock(filePath);
    if (lock !== null) {
      return lock;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollMs);
    });
  }
}

export function describeLockHolder(filePath: string): string {
  const holder = readLockHolder(filePath);
  if (holder === null) {
    return 'an unidentified process';
  }
  return `pid ${String(holder.pid)} (since ${holder.acquiredAt}): ${holder.command}`;
}
