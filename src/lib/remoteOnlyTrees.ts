import { spawnSync } from 'node:child_process';

import {
  remotePathExprForCd,
  runRemoteScriptOverStdin,
  shellSingleQuoteRemotePathForSh,
} from './runRemote';

/**
 * Remote-only trees the live sync cannot remove by itself.
 *
 * The session is `one-way-replica`, so a directory the workspace has and this checkout does not is
 * meant to be deleted. Mutagen will not delete content it is ignoring, though, and a directory that
 * holds any -- a package another checkout synced into the shared workspace, with the `node_modules`
 * its install put there -- is left whole: its tracked files too, `package.json` included. Mutagen
 * records that as a conflict, `mutagen sync flush` still exits 0, and pnpm then counts the leftover
 * as a workspace package and fails the frozen-lockfile install over a path this checkout does not
 * have.
 *
 * So after the flush, bica reads the session's conflicts. A conflict whose remote side is nothing
 * but ignored content is one of these trees: the checkout says the path should not be there (or
 * should be something else), and all that stands in the way is what the sync was told to leave alone.
 * bica removes the tree on the remote and flushes again.
 *
 * Content Mutagen cannot sync at all blocks it the same way. An absolute symlink is the common case:
 * the default `portable` symlink mode refuses it, Mutagen lists it as `problematic` ("invalid symbolic
 * link: target is absolute"), and will not delete it either. Reported against 0.10.25 from a git
 * worktree whose main checkout had an ignored `.vscode/extensions/float-pr-creator` pointing at a
 * local folder; the worktree had no such link and every run was refused over it. The remote is a
 * replica, so a path the checkout does not have goes whatever Mutagen thought of it. Anything else is a conflict bica does not
 * understand, and the run is refused with the paths named rather than run against a workspace that is
 * not a copy of the checkout.
 */

/** One side's change, as `mutagen sync list --template '{{json .}}'` writes it (0.18). */
interface MutagenChange {
  path: string;
  old: { kind?: string; problem?: string } | null;
  new: { kind?: string; problem?: string } | null;
}

export interface MutagenConflict {
  root: string;
  alphaChanges: MutagenChange[];
  betaChanges: MutagenChange[];
}

/**
 * The conflicts in the JSON listing of one session. Null when the listing is not what Mutagen 0.18
 * writes, which is "cannot tell", not "none".
 */
export function parseSessionConflicts(json: string): MutagenConflict[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    return null;
  }
  const session: unknown = parsed[0];
  if (typeof session !== 'object' || session === null) {
    return null;
  }
  const conflicts = (session as { conflicts?: unknown }).conflicts;
  if (conflicts === undefined || conflicts === null) {
    return [];
  }
  if (!Array.isArray(conflicts)) {
    return null;
  }
  const out: MutagenConflict[] = [];
  for (const c of conflicts as unknown[]) {
    if (typeof c !== 'object' || c === null) {
      return null;
    }
    const { root, alphaChanges, betaChanges } = c as Record<string, unknown>;
    if (typeof root !== 'string') {
      return null;
    }
    out.push({
      root,
      alphaChanges: Array.isArray(alphaChanges) ? (alphaChanges as MutagenChange[]) : [],
      betaChanges: Array.isArray(betaChanges) ? (betaChanges as MutagenChange[]) : [],
    });
  }
  return out;
}

/**
 * A path bica will hand to `rm -rf` inside the workspace: relative, non-empty and never climbing out.
 * Mutagen's roots are always like that; this is what keeps a surprise from becoming a deletion.
 */
function isRemovableRoot(root: string): boolean {
  if (root === '' || root.startsWith('/') || root.includes('\0')) {
    return false;
  }
  return root.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * Remote-side kinds that stand in the way of the sync without being anything it put there: content it
 * ignores (`untracked`) and content it cannot sync (`problematic`, such as an absolute symlink).
 */
const UNSYNCABLE_KINDS: ReadonlySet<string> = new Set(['untracked', 'problematic']);

/**
 * Split conflicts into remote-only trees bica can remove, and the rest.
 *
 * Removable means every change on the remote side is content the sync does not carry: the checkout's
 * side decides what belongs at the root, and nothing on the remote is something the sync itself put
 * there. Pure, for testability.
 */
export function partitionConflicts(conflicts: readonly MutagenConflict[]): {
  removable: string[];
  other: MutagenConflict[];
} {
  const removable: string[] = [];
  const other: MutagenConflict[] = [];
  for (const c of conflicts) {
    const onlyUnsyncableOnRemote =
      c.betaChanges.length > 0 &&
      c.betaChanges.every((ch) => UNSYNCABLE_KINDS.has(ch.new?.kind ?? ''));
    if (onlyUnsyncableOnRemote && isRemovableRoot(c.root)) {
      removable.push(c.root);
    } else {
      other.push(c);
    }
  }
  return { removable, other };
}

/**
 * One conflict as a line for the person, with what the remote holds there and why.
 *
 * The run is refused before the command starts, and the session ends with the run, so the
 * `mutagen sync list` this used to point at found nothing by the time anyone typed it. What it would
 * have shown is said here instead.
 */
export function describeConflict(c: MutagenConflict): string {
  const remote = c.betaChanges.map((ch) => {
    const what = ch.new === null ? 'deleted' : (ch.new.problem ?? ch.new.kind ?? 'changed');
    return `${ch.path} (${what})`;
  });
  return remote.length > 0 ? `${c.root}: remote has ${remote.join(', ')}` : c.root;
}

/** `cd` into the workspace and remove `roots` there. Fails before removing anything if the cd does. */
export function buildRemoveTreesScript(
  remoteWorkspacePath: string,
  roots: readonly string[],
): string {
  const quoted = roots.map((r) => shellSingleQuoteRemotePathForSh(r)).join(' ');
  return `cd ${remotePathExprForCd(remoteWorkspacePath)} || exit 1\nrm -rf -- ${quoted}\n`;
}

export function readSessionConflicts(sessionName: string): MutagenConflict[] | null {
  const result = spawnSync(
    'mutagen',
    ['sync', 'list', sessionName, '--template', '{{json .}}'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false },
  );
  if (result.status !== 0) {
    return null;
  }
  return parseSessionConflicts(result.stdout ?? '');
}

export function removeRemoteTrees(
  sshHost: string,
  remoteWorkspacePath: string,
  roots: readonly string[],
): boolean {
  return (
    runRemoteScriptOverStdin(sshHost, buildRemoveTreesScript(remoteWorkspacePath, roots), {
      timeoutSeconds: 60,
    }).status === 0
  );
}

export type RemoteOnlyTreesOutcome =
  /** Nothing in the way, or listing unavailable (an older Mutagen): proceed as before. */
  | { kind: 'clean'; removed: string[] }
  /** Conflicts remain after removing what could be removed; the run must not go ahead. */
  | {
      kind: 'unsettled';
      removed: string[];
      /** Each remaining conflict as `describeConflict` words it. */
      remaining: string[];
      removeFailed: boolean;
    };

/**
 * After a flush: remove remote-only trees held up by ignored content, flush again, and say whether
 * the workspace is now a copy of the checkout.
 *
 * Dependencies are passed in so the real-Mutagen test can point the removal at a local folder.
 */
export function settleRemoteOnlyTrees(deps: {
  readConflicts: () => MutagenConflict[] | null;
  removeTrees: (roots: readonly string[]) => boolean;
  flush: () => boolean;
}): RemoteOnlyTreesOutcome {
  const first = deps.readConflicts();
  if (first === null || first.length === 0) {
    return { kind: 'clean', removed: [] };
  }
  const { removable, other } = partitionConflicts(first);
  if (removable.length === 0) {
    return {
      kind: 'unsettled',
      removed: [],
      remaining: other.map(describeConflict),
      removeFailed: false,
    };
  }
  if (!deps.removeTrees(removable)) {
    return {
      kind: 'unsettled',
      removed: [],
      remaining: first.map(describeConflict),
      removeFailed: true,
    };
  }
  deps.flush();
  const after = deps.readConflicts();
  // The removal itself succeeded, so a listing that fails now leaves only the conflicts bica never
  // understood to report.
  if (after === null) {
    return other.length === 0
      ? { kind: 'clean', removed: removable }
      : {
          kind: 'unsettled',
          removed: removable,
          remaining: other.map(describeConflict),
          removeFailed: false,
        };
  }
  if (after.length === 0) {
    return { kind: 'clean', removed: removable };
  }
  return {
    kind: 'unsettled',
    removed: removable,
    remaining: after.map(describeConflict),
    removeFailed: false,
  };
}
