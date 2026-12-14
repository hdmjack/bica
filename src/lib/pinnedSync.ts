import { spawnSync } from 'node:child_process';

import { workingTreeOid } from './contentIdentity';
import {
  SUBPROCESS_MAX_BUFFER,
  describeSpawnFailure,
} from './subprocessOutput';
import { parseTransferredPaths } from './syncedMtimes';
import { dim, warn } from '../terminalStyle';

/**
 * Pinned (one-shot) working-tree sync, used by pinned runs instead of a live Mutagen session.
 *
 * A pinned run must execute the content as it stood when the run started. A live session cannot
 * promise that: it is *designed* to keep pushing later edits, so a checkout landing mid-run would push
 * those files in behind it. One `rsync` at the start pins the content by construction.
 *
 * The trade is deliberate: edits made after a pinned run starts are not picked up by it. Ordinary
 * `bica run` keeps using the live session and is unchanged.
 */

/** Local-only bica state (locks, install fingerprints, generated project files). Never pushed. */
const LOCAL_ONLY_PATHS: readonly string[] = ['.bica'];

/**
 * `.git` is excluded here even when `git.sync` is on: it is mirrored by its own rsync so that the
 * one-shot tree push and the git push keep independent `--delete` scopes.
 */
const NEVER_PUSHED_PATHS: readonly string[] = ['.git'];

/**
 * Translate the user's `sync.ignore.paths` into rsync filter rules and build the argv for the
 * pinned push.
 *
 * Mutagen ignore syntax is gitignore-like, including `!path` negations that re-include something an
 * earlier rule excluded. rsync resolves filters first-match-wins, so negations become `+` rules
 * emitted *before* the `-` rules they override.
 *
 * `--delete` makes the workspace an exact mirror of the pinned tree, so a file removed on this branch is
 * removed in the workspace too. It is safe next to the excludes because rsync never deletes inside an
 * excluded tree — the workspace's `node_modules` survives, which is the whole point of reusing it.
 * `--delete-excluded` would destroy that and is deliberately not used.
 *
 * The excludes are *perishable* (`-p`), which rsync ignores inside a directory it is deleting. Without
 * that, a directory this tree does not have but whose remote copy holds excluded content -- a package
 * another checkout synced, with the `node_modules` its install put there -- could not be deleted:
 * rsync warned "not empty, cannot delete", exited 0, and left the directory and its `node_modules`
 * behind. `node_modules` of directories that still exist here are untouched, since those directories
 * are not being deleted.
 *
 * Pure, for testability.
 */
export function buildPinnedPushArgs(options: {
  source: string;
  dest: string;
  /** The user's `sync.ignore.paths`, verbatim (negations included). */
  syncIgnorePaths: readonly string[];
  /**
   * Return-flow patterns to leave alone because the run owns them on the remote. Empty when
   * return-flow is off for this run, in which case the tree's own snapshots push normally.
   */
  returnFlowPaths: readonly string[];
}): string[] {
  const includes: string[] = [];
  const excludes: string[] = [...NEVER_PUSHED_PATHS, ...LOCAL_ONLY_PATHS];

  for (const raw of options.syncIgnorePaths) {
    const p = raw.trim();
    if (p.length === 0) {
      continue;
    }
    if (p.startsWith('!')) {
      const reincluded = p.slice(1).trim();
      if (reincluded.length > 0) {
        includes.push(reincluded);
      }
      continue;
    }
    excludes.push(p);
  }
  excludes.push(...options.returnFlowPaths.map((p) => p.trim()).filter(Boolean));

  return [
    '-az',
    '--delete',
    // Itemised output so deletions are visible. A file the remote had and the source does not is
    // removed silently otherwise, and when it is something the remote *generated* that is how a run
    // ends up compiling against files that existed a moment ago.
    '-i',
    ...includes.map((p) => `--filter=+ ${p}`),
    ...Array.from(new Set(excludes)).map((p) => `--filter=-p ${p}`),
    options.source,
    options.dest,
  ];
}

function ensureTrailingSlash(p: string): string {
  return p.endsWith('/') ? p : `${p}/`;
}

export interface PinnedPushResult {
  ok: boolean;
  /** Set when the content changed mid-transfer, so what landed is not what was named. */
  torn?: boolean;
  /** Content name observed before the transfer, when git could supply one. */
  treeOidBefore?: string;
  /** Content name observed after. Differs from `treeOidBefore` exactly when `torn` is set. */
  treeOidAfter?: string;
  /** Paths the push removed from the remote workspace. */
  deleted: string[];
  /**
   * Regular files the push sent, for the mtime repair in `syncedMtimes.ts`.
   *
   * Taken from the same itemised output the deletions come from, so it costs nothing extra.
   */
  transferred: string[];
}

/** Pull the `*deleting <path>` lines out of itemised rsync output. */
export function parseDeletedPaths(rsyncStdout: string): string[] {
  const out: string[] = [];
  for (const line of rsyncStdout.split('\n')) {
    const m = /^\*deleting\s+(.+?)\s*$/.exec(line);
    if (m !== null) {
      out.push(m[1]);
    }
  }
  return out;
}

/**
 * Decide whether a completed transfer describes one content state or two.
 *
 * Split out from {@link pushPinnedWorkingTree} because it is the part that can be wrong in a way
 * nobody notices: a torn result looks exactly like a real verification, so the branch that catches
 * it is the branch least likely to be exercised by hand. Shelling out to rsync and git to reach it
 * is why it had no test.
 *
 * `before`/`after` are content names either side of the transfer; `null` means git could not supply
 * one, which is not the same as "unchanged" and must not be reported as verified-torn either way.
 */
export function decideTorn(options: {
  before: string | null;
  after: string | null;
}): { torn: boolean } {
  const { before, after } = options;
  // No name on one side is an absence of evidence. Refusing the run here would fail every checkout
  // git cannot describe; claiming torn would be an accusation we cannot support. Proceed unflagged.
  if (before === null || after === null) {
    return { torn: false };
  }
  return { torn: before !== after };
}

/**
 * Push the pinned content to the remote workspace, and confirm that what landed is what was
 * named.
 *
 * The content is identified by a git tree OID either side of the transfer. Equal OIDs mean the source
 * did not move while rsync walked it, so the run can honestly claim to have verified that tree.
 * Different OIDs mean it did move, and the run fails — a result derived from a half-synced mix of two
 * states looks exactly like a real verification and is not one.
 *
 * There is deliberately no retry. Retrying was a courtesy that muddied the report: the caller wants to
 * know that their tree is moving under them, not to have bica quietly try again until it stops. One
 * attempt, and the failure names both OIDs.
 *
 * A `--ref` run passes `sourceDir` pointing at a throwaway worktree. That cannot move, so its OID is
 * known up front and no comparison is needed.
 */
export function pushPinnedWorkingTree(options: {
  repoRoot: string;
  /** Directory to push. Defaults to `repoRoot` (the live tree). */
  sourceDir?: string;
  remoteSyncUrl: string;
  syncIgnorePaths: readonly string[];
  returnFlowPaths: readonly string[];
  /** Known content name, when the source is immutable (a `--ref` worktree). Skips the comparison. */
  knownTreeOid?: string;
}): PinnedPushResult {
  const sourceDir = options.sourceDir ?? options.repoRoot;
  const isLiveTree = sourceDir === options.repoRoot;
  const args = buildPinnedPushArgs({
    source: ensureTrailingSlash(sourceDir),
    dest: ensureTrailingSlash(options.remoteSyncUrl),
    syncIgnorePaths: options.syncIgnorePaths,
    returnFlowPaths: options.returnFlowPaths,
  });

  const before =
    options.knownTreeOid ??
    (isLiveTree ? workingTreeOid(options.repoRoot) : null);

  const result = spawnSync('rsync', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    // The itemised listing is one line per file considered, so a mirror of a large tree whose
    // timestamps differ runs to megabytes. Node's 1 MiB default kills the child at that point and
    // sets ENOBUFS, which rsync reports as exit 20 -- a transfer failure that never happened.
    maxBuffer: SUBPROCESS_MAX_BUFFER,
  });
  if (result.error !== undefined || (result.status ?? 1) !== 0) {
    process.stderr.write(
      `${warn('[bica]')} ${dim(describeSpawnFailure(result, 'The pinned sync'))}\n`,
    );
    return {
      ok: false,
      treeOidBefore: before ?? undefined,
      deleted: [],
      transferred: [],
    };
  }

  // An immutable source needs no re-check, and a checkout git cannot describe gets no content name —
  // in neither case is there a comparison to fail.
  const deleted = parseDeletedPaths(result.stdout ?? '');
  const transferred = parseTransferredPaths(result.stdout ?? '');
  if (options.knownTreeOid !== undefined || !isLiveTree || before === null) {
    return { ok: true, treeOidBefore: before ?? undefined, deleted, transferred };
  }

  const after = workingTreeOid(options.repoRoot);
  if (!decideTorn({ before, after }).torn) {
    return {
      ok: true,
      treeOidBefore: before,
      treeOidAfter: after ?? undefined,
      deleted,
      transferred,
    };
  }
  return {
    ok: false,
    torn: true,
    treeOidBefore: before,
    treeOidAfter: after ?? undefined,
    deleted,
    transferred,
  };
}
