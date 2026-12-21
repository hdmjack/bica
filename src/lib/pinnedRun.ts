import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

import { resolveBicaPluginConfig } from '../bicaWorkspaceConfig';
import { dim, syncRemoteTarget, warn } from '../terminalStyle';
import {
  acquireLockWithWait,
  describeLockHolder,
  isProcessAlive,
} from './fileLock';
import { lockRootDir } from './workspacePaths';
import { shortOid } from './contentIdentity';
import {
  claimIsStale,
  claimPathExpr,
  describeClaim,
  describeSelfAsOwner,
} from './remoteClaim';
import type { ClaimOwner, ClaimResult } from './remoteClaim';
import { CONNECTION_LOST_EXIT, describePartialWriteBack } from './connectionLoss';
import { lostCommandsAreConfirmedGone } from './remoteCommandEnd';
import {
  REMOTE_CONTENT_MISMATCH_EXIT,
  remoteReadRecordedExit,
} from './runRemote';
import { reportGitDependentHint, writeBicaLines } from './reportGitHint';
import { gitMissingPreRunNotice } from './gitDependentHint';
import {
  describeSplitBuildState,
  detectSplitBuildState,
  findBuildInfoPaths,
} from './splitBuildState';
import { warnAboutStaleRemoteGit } from './staleRemoteGit';
import { resolveHostSettings } from '../hostSettings';
import { pushPinnedWorkingTree } from './pinnedSync';
import type { PinnedPushResult } from './pinnedSync';
import {
  describeMtimeRepair,
  repairSyncedMtimes,
  wantsPinnedMtimeRepair,
} from './syncedMtimes';
import { remoteTrustMiseWorkspace } from './runRemote';
import {
  buildReturnFlowExcludes,
  gitSyncStopsRun,
  pullReturnFlow,
  pushGitToRemote,
  pushReturnFlowToRemote,
  snapshotReturnFlowFiles,
} from './returnFlow';
import { reportArtifactPull } from './reportArtifacts';
import { endLeftoverRunSyncs, settleOtherCheckoutsSyncs } from './ensureSyncReady';
import { exitAfterArtifactPull, wantedArtifacts } from './artifacts';
import {
  placeWriteBackMarker,
  probeWriteBack,
  pullWriteBack,
  reportWriteBack,
  writeBackDisabled,
  writeBackIgnorePaths,
  writeBackMarkerPath,
} from './writeBack';
import { runRemoteScriptOverStdin } from './runRemote';
import { takeStage } from './stageHome';
import type { Stage } from './stageHome';
import {
  ensureRemoteWorkspaceDirectory,
  runRemoteCommandWithPmHooks,
} from './runWithPackageManagerPlugins';
import type { DetachOutcomeSink } from './runWithPackageManagerPlugins';
import type { PrepareResult } from '../syncProject';
import { dotGitIsAFile } from './gitLayout';

/** How long a queued return-flow pull waits for another run's pull to finish. */
const RETURN_FLOW_LOCK_TIMEOUT_MS = 120_000;


function returnFlowLockPath(repoRoot: string): string {
  return path.join(lockRootDir(repoRoot), '_return-flow.lock');
}

/** The workspace lease this run holds, and how to give it back. */
export interface AcquiredWorkspace {
  owner: ClaimOwner;
  release: () => void;
  /**
   * Give the lease back at the end of a run that exited with `code`, unless that would free a
   * workspace the run may still be using. Says whether it was released.
   */
  releaseAfterRun: (code: number) => boolean;
}

/**
 * Whether a run that ended with `code` must keep its lease after its client exits.
 *
 * A dropped connection ends the client, not the remote command. Releasing there freed a workspace
 * that 25 of the run's processes were still running in -- the leftovers report had just named them
 * -- so the next run synced into it and failed on a port they held, and `bica cancel` found no
 * holder to end them with. Kept, the claim is judged the way any orphan's is: a dead client whose
 * process groups are still alive is honoured with 98 and named for `bica cancel`, and once they have
 * gone the next run breaks it for the price of one round trip. Asking here instead would cost that
 * round trip over the link that has just failed.
 *
 * Unless the remote has since confirmed that every lost command is gone or has been ended (see
 * `lostCommandsAreConfirmedGone`). The ending is itself asked over a fresh connection, so by the time
 * this is read the answer is known, and the lease then guards nothing: holding it only refuses the
 * next run, and said "ending its remote command in the background" over a command already ended.
 */
export function leaseOutlivesRun(code: number): boolean {
  return code === CONNECTION_LOST_EXIT && !lostCommandsAreConfirmedGone();
}

/** Injectable so acquisition can be tested without an SSH host. */
export interface LeaseOps {
  acquire: (
    remoteWorkspacePath: string,
    owner: ClaimOwner,
    command?: string,
  ) => ClaimResult;
  break: (remoteWorkspacePath: string, held: ClaimOwner) => void;
  release: (remoteWorkspacePath: string, owner: ClaimOwner) => void;
  /** Whether a pid recorded by the remote run script still exists on the remote host. */
  remotePidAlive: (pid: number) => boolean;
}

/**
 * Exit code for "refused to start: the workspace is in use, nothing ran".
 *
 * Distinct from 97, which means "ran, then found the workspace had been taken, so the result was
 * discarded". Callers are frequently agents reading exit codes and the two want opposite reactions:
 * 98 says wait or use another checkout, 97 says re-run this one.
 */
export const WORKSPACE_IN_USE_EXIT = 98;

/** Thrown when the workspace is already leased. Carries the exit code so callers need not parse text. */
export class WorkspaceInUseError extends Error {
  readonly exitCode = WORKSPACE_IN_USE_EXIT;
  constructor(
    message: string,
    /** Who holds it, as the claim says; null when the claim could not be read. */
    readonly heldBy: ClaimOwner | null = null,
  ) {
    super(message);
  }
}

/**
 * Exit code for "the remote could not be reached or entered; nothing ran".
 *
 * Shared with the remote-side `cd` failure, and for the same reason: both mean the command never
 * started, which is the distinction a caller needs. What it must never be confused with is 98, which
 * says another run holds the workspace -- "wait and retry" is useless advice to someone whose ssh is
 * not working, and that is precisely what it used to say.
 */
export const REMOTE_UNREACHABLE_EXIT = 96;

/** Thrown when ssh failed, so nothing is known about the lease or the workspace. */
export class RemoteUnreachableError extends Error {
  readonly exitCode = REMOTE_UNREACHABLE_EXIT;
}

/**
 * Lease the remote workspace for the lifetime of this run.
 *
 * The lease lives on the remote, not in the checkout, because that is where the contended thing is.
 * Several clones on one machine can resolve to the same remote directory, so a lock under
 * `<checkout>/.bica` cannot see the run that would actually collide with you — which is exactly how
 * two clones once ran each other's commands and both reported success.
 *
 * A lease whose owner no longer exists is broken and retried once, so a killed run costs the next one
 * a round-trip rather than the workspace.
 */
export function acquireWorkspace(options: {
  remoteWorkspacePath: string;
  runId: string;
  lease: LeaseOps;
  /** Named in the refusal message so the holder can be ended without guessing the host. */
  sshHost?: string;
  /**
   * What this run is about to execute, recorded alongside the claim so the *next* run's refusal can
   * say what it is waiting on rather than only that it is waiting.
   */
  command?: string;
}): AcquiredWorkspace {
  const { remoteWorkspacePath, lease } = options;
  const owner = describeSelfAsOwner(options.runId);
  let result = lease.acquire(remoteWorkspacePath, owner, options.command);
  if (
    !result.ok &&
    claimIsStale(
      result.heldBy,
      isProcessAlive,
      lease.remotePidAlive,
      result.bootedAt,
    )
  ) {
    if (result.heldBy !== null) {
      lease.break(remoteWorkspacePath, result.heldBy);
    }
    result = lease.acquire(remoteWorkspacePath, owner, options.command);
  }
  if (!result.ok && result.transport !== undefined) {
    // Reported before any lease reasoning, because none of it applies: a probe that never ran tells
    // us nothing about who holds what.
    const { status, stderr } = result.transport;
    const detail = stderr.length > 0 ? `\n${stderr}` : '';
    throw new RemoteUnreachableError(
      `Could not reach ${options.sshHost} over ssh (exit ${String(status)}), so nothing ran.${detail}\n` +
        `Check that \`ssh ${options.sshHost}\` works from here, and that the remote has the login ` +
        'shell bica uses (zsh by default; set BICA_LOGIN_SHELL=bash for a remote without it).',
    );
  }
  if (!result.ok) {
    throw new WorkspaceInUseError(
      `This remote workspace is in use by ${describeClaim(result)}.\n` +
        'Syncing into it would overwrite that run\'s files, so neither result would be trustworthy. ' +
        'Wait for it to finish, or run from a checkout with a different remotePath.' +
        howToEndHolder(result, options.sshHost),
      result.heldBy,
    );
  }
  // Once, because a run can give the workspace back before it is over -- see stageHome.ts -- and the
  // handlers that give it back at the end must not cost a second round trip to learn it is gone.
  let released = false;
  return {
    owner,
    release: () => {
      if (released) {
        return;
      }
      released = true;
      lease.release(remoteWorkspacePath, owner);
    },
    releaseAfterRun: (code) => {
      if (leaseOutlivesRun(code)) {
        return false;
      }
      if (!released) {
        released = true;
        lease.release(remoteWorkspacePath, owner);
      }
      return true;
    },
  };
}

/**
 * The third option the refusal used to leave out: end the run that is holding the workspace.
 *
 * Offered only when the holder is this machine's own run, because that is the only case where the
 * user can act on it without going to another terminal.
 *
 * Names `bica cancel` rather than the `ssh <host> kill -TERM -<pgid>` this used to print. That advice
 * was correct and nearly unusable: it asks the reader to reason about negative pids and process
 * groups, and a sandboxed caller -- a CI step, an agent's shell tool -- often cannot run arbitrary ssh
 * at all. One incident had the remedy printed in front of it, could not execute it, and waited six
 * minutes instead.
 *
 * A live client gets pointed at its own terminal first. Ctrl-C there stops the client and the remote
 * together, and it is the only route that lets whoever is watching the output decide.
 */
function howToEndHolder(result: ClaimResult, sshHost: string | undefined): string {
  const heldBy = result.ok ? null : result.heldBy;
  if (heldBy === null || heldBy.host !== os.hostname()) {
    return '';
  }
  if (isProcessAlive(heldBy.pid)) {
    return (
      '\nIts client is still running on this machine: interrupt it where it is running (Ctrl-C stops ' +
      'the client and the remote command together), or `bica cancel --force` from here.'
    );
  }
  return (
    "\nIts client is gone, so nothing is reading that run's output any more — `bica cancel` ends the " +
    'remote command and frees the workspace.' +
    (sshHost === undefined || heldBy.remotePid === undefined
      ? ''
      : ` (Equivalent by hand: \`ssh ${sshHost} kill -TERM -${String(heldBy.remotePid)}\`.)`)
  );
}

/**
 * Point out generated files the push removed from the remote.
 *
 * A mirror deletes anything the remote has and the source does not. When that something was produced
 * *on* the remote by an install step, the run then executes against files that existed a moment
 * earlier — one session lost an afternoon to 333 `TS2307`s from exactly this, because the icons its
 * postinstall generates are not in `sync.ignore.paths`.
 *
 * Only gitignored deletions are reported. A tracked file disappearing is ordinary branch difference
 * and saying so on every ref switch would be noise; a gitignored one is content no local copy will
 * restore, which is the shape of the problem.
 *
 * Deliberately a warning and not a repair. The obvious repair — invalidate the install fingerprint so
 * the next step regenerates them — would fire on nearly every `--ref` run, because a ref worktree
 * contains no gitignored files at all and so legitimately deletes every one of them. That would mean
 * a full install per run. Naming the files lets the user add them to `sync.ignore.paths` once,
 * which fixes it properly.
 */
function warnAboutDeletedGeneratedFiles(
  repoRoot: string,
  deleted: readonly string[],
): void {
  if (deleted.length === 0) {
    return;
  }
  const check = spawnSync('git', ['check-ignore', '--stdin'], {
    cwd: repoRoot,
    input: deleted.join('\n'),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const ignored = (check.stdout ?? '').split('\n').filter((l) => l.trim() !== '');
  if (ignored.length === 0) {
    return;
  }
  const shown = ignored.slice(0, 5).map((p) => `    ${p}`).join('\n');
  const more = ignored.length > 5 ? `\n    …and ${String(ignored.length - 5)} more` : '';
  process.stderr.write(
    `${warn('[bica]')} ${dim(`The sync removed ${String(ignored.length)} gitignored file(s) from the remote workspace:`)}\n${shown}${more}\n` +
      `${dim('    These exist on the remote but not locally, so the mirror deletes them. If an install or')}\n` +
      `${dim('    build step produces them there, add them to sync.ignore.paths so each side keeps its own.')}\n`,
  );
}

/** What {@link pinWorkingTree} leaves behind for the command that follows it. */
export type PinnedTree =
  | { ok: false; code: number }
  | { ok: true; push: PinnedPushResult; workspaceCreated: boolean; syncGit: boolean };

/**
 * Make the remote workspace an exact copy of this checkout's working tree, once: the part of a pinned
 * run that happens before its command. The caller must already hold the workspace lease.
 *
 * Split out of {@link runPinned} for `bica tunnel`, which needs the same push and nothing after it. A
 * tunnel used to sync nothing and run whatever the last `bica run` had left there, so a tunnel started
 * after a local edit served the old code without a word -- and the client, which names its socket after
 * a digest of the *local* source, found it under the new name. Sharing the code rather than copying it
 * keeps the two from drifting: the tunnel gets the torn-tree refusal, `git.sync` and the mtime repair too.
 */
export async function pinWorkingTree(
  prep: PrepareResult,
  options: { returnFlow: boolean; chrome: (text: string) => void },
): Promise<PinnedTree> {
  const { chrome } = options;
  const dirReady = await ensureRemoteWorkspaceDirectory(
    prep.config.sshHost,
    prep.config.remoteWorkspacePath,
  );
  if (dirReady.code !== 0) {
    return { ok: false, code: dirReady.code };
  }

  // A live sync from another checkout would overwrite the pinned tree under the run.
  {
    endLeftoverRunSyncs();
    const stop = settleOtherCheckoutsSyncs({
      repoRoot: prep.repoRoot,
      remoteSyncUrl: prep.remoteSyncUrl,
    });
    if (stop !== undefined) {
      return { ok: false, code: stop };
    }
  }
  chrome(
    `${dim('[bica]')} ${dim('Pinning working tree to')} ${syncRemoteTarget(prep.remoteSyncUrl)}\n`,
  );
  const push = pushPinnedWorkingTree({
    repoRoot: prep.repoRoot,
    remoteSyncUrl: prep.remoteSyncUrl,
    syncIgnorePaths: prep.syncIgnorePaths,
    returnFlowPaths: options.returnFlow ? prep.returnFlowPaths : [],
  });
  if (!push.ok) {
    if (push.torn === true) {
      process.stderr.write(
        `${warn('[bica]')} The working tree changed while syncing: ` +
          `${shortOid(push.treeOidBefore ?? '?')} → ${shortOid(push.treeOidAfter ?? '?')}. ` +
          'Refusing to run, because what landed on the remote is a mix of both and a result from it ' +
          'would look exactly like a real verification.\n' +
          'Let local git settle -- finish the checkout or rebase -- and run it again.\n',
      );
    }
    return { ok: false, code: 1 };
  }

  warnAboutDeletedGeneratedFiles(prep.repoRoot, push.deleted);

  // Before the command, not after: a build tool compares the source it is about to read against the
  // object it already has, so the stamp has to be in place by the time it looks.
  if (
    wantsPinnedMtimeRepair({
      ...prep,
      buildDir: resolveHostSettings(prep.repoRoot).buildDir,
    })
  ) {
    const repaired = repairSyncedMtimes({
      sshHost: prep.config.sshHost,
      remoteWorkspacePath: prep.config.remoteWorkspacePath,
      paths: push.transferred,
    });
    const said = describeMtimeRepair(repaired);
    if (said !== undefined) {
      process.stderr.write(`${dim('[bica]')} ${dim(said)}\n`);
    }
  }

  // The tree (and so `mise.toml`) is on the remote now, which is what `mise trust` needs to see.
  if (dirReady.created) {
    const trusted = remoteTrustMiseWorkspace(
      prep.config.sshHost,
      prep.config.remoteWorkspacePath,
    );
    if (trusted) {
      // Unconditional, not via `chrome`: that helper hides itself when stdout is piped, and this step
      // spent its whole life invisible. Confirming it worked only on a TTY would repeat the fault that
      // let two separate bugs in it go unnoticed. It fires once per workspace creation, so it is not noise.
      process.stderr.write(
        `${dim('[bica]')} ${dim('Trusted this new workspace with mise.')}\n`,
      );
    }
  }

  const { syncGit, gitSyncInclude } = resolveBicaPluginConfig(prep.repoRoot);
  if (syncGit) {
    chrome(`${dim('[bica]')} ${dim('Syncing .git → remote (git.sync)…')}\n`);
    const stop = gitSyncStopsRun(
      await pushGitToRemote(prep, { include: gitSyncInclude }),
      prep.config.sshHost,
    );
    if (stop !== undefined) {
      return { ok: false, code: stop };
    }
  }
  return {
    ok: true,
    push,
    workspaceCreated: dirReady.created,
    syncGit,
  };
}

/**
 * Run a command against a pinned copy of the content: push once, run, optionally pull.
 * Returns the remote command's exit code, or a non-zero bica-side code when the push failed.
 *
 * Return-flow happens only with `--return-flow`. It mirrors remote artifacts into the local tree,
 * removing local files the remote lacks, so it describes exactly one content state; the pull is serialised even when asked for.
 */
export async function runPinned(options: {
  prep: PrepareResult;
  remoteArgv: string[];
  /** The user's commands, for package-manager plugin matching. See runRemoteCommandWithPmHooks. */
  matchArgvs?: string[][];
  /** The user's commands when several are to run at once; see `concurrentCommands`. */
  concurrentCommands?: string[][];
  pmOverride: string | undefined;
  /** `--return-flow` was passed. Without it a pinned run does not pull artifacts back. */
  returnFlowOptIn: boolean;
  /**
   * `--write-back` was passed: copy home the files the command wrote, not just name them.
   *
   * Detection happens either way. Naming what a run changed is the part that closes the silence, and
   * it is the same probe, so it is not something to opt into.
   */
  writeBackOptIn?: boolean;
  /**
   * Start the command detached under this run id rather than waiting for it.
   *
   * Everything a pinned run does before the command still happens here and happens attached: the
   * push, the install preflight, the generated-path repair. Only the command is let go of.
   */
  detachRunId?: string;
  /** Filled in when that command was already over before the launcher let go of it. */
  detachOutcome?: DetachOutcomeSink;
  /** Lease taken before anything was synced; this run already owns the workspace. */
  owner: ClaimOwner;
  /**
   * Give the lease back early, once what the run is bringing home has been copied somewhere the next
   * run cannot touch. Absent, the caller releases it after everything here, as it always did.
   */
  releaseLease?: (code: number) => boolean;
  chrome: (text: string) => void;
}): Promise<number> {
  const { prep, chrome } = options;
  // Return-flow is explicit opt-in, full stop. It used to be guessed by counting runs in flight, which
  // was racy by its own admission -- two runs starting together could both conclude they were alone --
  // and a guess that is usually right is the worst kind here, because the pull mirrors, removing local files.
  const returnFlow = options.returnFlowOptIn;

  // The lease was taken during workspace selection, before anything was synced, and is released by the
  // caller. By the time we get here the workspace is ours.
  const claimExpr = claimPathExpr(prep.config.remoteWorkspacePath);

  // Printed unconditionally, not through `chrome`. Callers redirect to a log file, which makes stdout
  // a pipe and silences the decorative output — so anything only shown on a TTY is invisible to exactly
  // the audience that needs it. A session downstream of this had resorted to grepping the `pnpm` banner
  // for the workspace path to satisfy itself a run was its own; this states it outright, for any
  // command, so a caller can confirm where a run landed without relying on the command announcing it.
  process.stderr.write(
    `${dim('[bica]')} workspace ${prep.remoteSyncUrl}  run ${options.owner.runId}\n`,
  );
  const pinned = await pinWorkingTree(prep, { returnFlow, chrome });
  if (!pinned.ok) {
    return pinned.code;
  }
  const { push, syncGit } = pinned;
  const dirReady = { created: pinned.workspaceCreated };
  const runId = options.owner.runId;

  // Before the command, not after it: a command that believes a stale repository succeeds, and a
  // warning under a successful run is the only place it can be read.
  const staleGit = warnAboutStaleRemoteGit({
    argvs: options.matchArgvs ?? [options.remoteArgv],
    syncGit,
    sshHost: prep.config.sshHost,
    remoteWorkspacePath: prep.config.remoteWorkspacePath,
    repoRoot: prep.repoRoot,
  });
  if (staleGit !== undefined) {
    process.stderr.write(`${warn('[bica]')} ${staleGit}\n`);
  }

  // Taken as the files go over; the pull at the end leaves alone whatever changed here since.
  const returnFlowBefore = returnFlow ? snapshotReturnFlowFiles(prep) : null;
  if (returnFlow && prep.returnFlowPaths.length > 0) {
    chrome(
      `${dim('[bica]')} ${dim('Refreshing return-flow artifacts on remote…')}\n`,
    );
    pushReturnFlowToRemote(prep, returnFlowBefore);
  }

  // Placed after every pre-run push, so the files those put there are not mistaken for the command's
  // own writes. A marker that could not be created disables detection for this run rather than
  // producing a list that means something else.
  const markerPath = writeBackMarkerPath(runId);
  const watchingWrites =
    !writeBackDisabled() &&
    placeWriteBackMarker(
      prep.config.sshHost,
      markerPath,
      runRemoteScriptOverStdin,
    );

  {
    const split = detectSplitBuildState({
      ignorePaths: prep.syncIgnorePaths,
      buildInfoPaths: findBuildInfoPaths(prep.repoRoot),
    });
    if (split !== undefined) {
      writeBicaLines(describeSplitBuildState(split));
    }
  }

  {
    const notice = gitMissingPreRunNotice({
      argvs: options.matchArgvs ?? [options.remoteArgv],
      syncGit,
    });
    if (notice !== undefined) {
      writeBicaLines(notice);
    }
  }

  const code = await runRemoteCommandWithPmHooks({
    prep,
    remoteArgv: options.remoteArgv,
    matchArgvs: options.matchArgvs,
    concurrentCommands: options.concurrentCommands,
    generatedPaths: prep.generatedPaths,
    generatedCommand: prep.generatedCommand,
    generatedInputs: prep.generatedInputs,
    pmOverride: options.pmOverride,
    assertRunId: runId,
    claimPathExpr: claimExpr,
    detachRunId: options.detachRunId,
    detachOutcome: options.detachOutcome,
    workspaceCreated: dirReady.created,
  });

  if (options.detachRunId !== undefined) {
    // Everything below this point is about a command that has finished: what it wrote, what it left
    // running, whether its 255 was ssh's or its own, and the artifacts it produced. None of that is
    // knowable yet. `bica wait` does it when there is something to say.
    return code;
  }

  reportGitDependentHint(
    {
      argvs: options.matchArgvs ?? [options.remoteArgv],
      exitCode: code,
      syncGit,
      fromWorktree: dotGitIsAFile(prep.repoRoot),
    },
    {
      sshHost: prep.config.sshHost,
      remoteWorkspacePath: prep.config.remoteWorkspacePath,
    },
  );

  // 255 is ambiguous: ssh uses it for its own transport failures, and a command may legitimately exit
  // 255. The recorded exit code settles which it was, as a fact rather than a guess.
  if (code === 255) {
    const recorded = remoteReadRecordedExit(prep.config.sshHost, claimExpr, runId);
    if (recorded.mine && recorded.exitCode === 255) {
      process.stderr.write(
        `${warn('[bica]')} ${dim('The remote command really did exit 255 — confirmed from the exit code it recorded — so this is a command failure, not a dropped connection.')}\n`,
      );
    } else {
      process.stderr.write(
        `${warn('[bica]')} ${dim("The remote command never recorded an exit code, so ssh's 255 was a dropped connection rather than a command failure. Re-run; see BICA_SSH_OPTS for keepalive tuning.")}\n`,
      );
    }
  }

  if (code === REMOTE_CONTENT_MISMATCH_EXIT) {
    // Be precise about what happened: the command *did* run, and may well have printed output above.
    // What is being thrown away is its result, because another run replaced the workspace contents
    // part-way through, so that output describes some mixture of two content states.
    process.stderr.write(
      `${warn('[bica]')} Another run replaced this workspace's contents while the command was ` +
        'executing. The command ran and its output is above, but the result is discarded: it describes ' +
        'a mixture of two content states, not the tree this run claimed to verify. Nothing here is a ' +
        'verdict on your code — re-run it.\n' +
        'The lease exists to prevent this, so it is worth reporting; the point of the check is that a\n' +
        'lease failure costs you a re-run rather than a wrong answer.\n',
    );
  }

  // Skipped after a content mismatch on purpose. That workspace was replaced by another run part-way
  // through, so its files describe a mixture of two trees; copying any of them home would put content
  // this run never verified into the local checkout, which is worse than the silence being fixed here.
  const writeBackWanted =
    watchingWrites && code !== REMOTE_CONTENT_MISMATCH_EXIT;
  const returnFlowWanted = returnFlow && prep.returnFlowPaths.length > 0;

  // Asked of the workspace, so it happens under the lease; what it names is copied after.
  const wroteFiles = writeBackWanted
    ? probeWriteBack({
        sshHost: prep.config.sshHost,
        remoteWorkspacePath: prep.config.remoteWorkspacePath,
        repoRoot: prep.repoRoot,
        markerPath,
        // Return-flow paths have their own transport when it runs; reporting them here would name the
        // same files twice. When it does not -- pinned runs pull it only with --return-flow -- nothing
        // else will bring them home.
        ignorePaths: writeBackIgnorePaths({
          syncIgnorePaths: prep.syncIgnorePaths,
          returnFlowPaths: prep.returnFlowPaths,
          returnFlowPulls: returnFlowWanted,
        }),
        run: runRemoteScriptOverStdin,
      })
    : [];

  // Copying home can take a while, and a run queued behind this one is refused for all of it. Snapshot
  // on the remote while the lease is still ours, give the lease back, then copy from the snapshot: the
  // result is the same files, from a place the next run's sync cannot reach. See stageHome.ts.
  //
  // Not when the connection was lost (the command may still be running, so the lease outlives the
  // run) or the workspace was replaced under the run (nothing is being copied home).
  let stage: Stage | null = null;
  if (
    options.releaseLease !== undefined &&
    !leaseOutlivesRun(code) &&
    code !== REMOTE_CONTENT_MISMATCH_EXIT
  ) {
    stage = takeStage({
      sshHost: prep.config.sshHost,
      remoteWorkspacePath: prep.config.remoteWorkspacePath,
      runId,
      plan: {
        files: options.writeBackOptIn === true ? wroteFiles : [],
        returnFlow:
          returnFlowWanted && process.env.BICA_RETURN_FLOW?.trim() !== '0'
            ? {
                patterns: prep.returnFlowPaths,
                excludes: buildReturnFlowExcludes(prep.syncIgnorePaths),
              }
            : null,
        artifacts: wantedArtifacts(prep.artifacts),
      },
    });
    if (stage !== null && options.releaseLease(code)) {
      process.stderr.write(
        `${dim('[bica]')} ${dim('Gave the workspace back before copying files home, so the next run need not wait for the copy; copying from a snapshot taken first.')}\n`,
      );
    } else if (stage !== null) {
      // The lease outlives this run after all, which the check above said it would not.
      stage.remove();
      stage = null;
    }
  }
  const source = stage?.url ?? prep.remoteSyncUrl;

  try {
    if (writeBackWanted) {
      const outcome = pullWriteBack({
        changed: wroteFiles,
        remoteSyncUrl: source,
        repoRoot: prep.repoRoot,
        pushedTreeOid: push.treeOidBefore,
        pull: options.writeBackOptIn === true,
      });
      reportWriteBack(outcome, options.writeBackOptIn === true);
      if (code === CONNECTION_LOST_EXIT && options.writeBackOptIn === true) {
        process.stderr.write(`${warn('[bica]')} ${describePartialWriteBack()}\n`);
      }
    }

    if (returnFlowWanted) {
      // Serialised: concurrent mirroring pulls into one tree would fight over the same files.
      const rfLock = await acquireLockWithWait(returnFlowLockPath(prep.repoRoot), {
        timeoutMs: RETURN_FLOW_LOCK_TIMEOUT_MS,
      });
      if (rfLock === null) {
        process.stderr.write(
          `${warn('[bica]')} ${dim(`Timed out waiting for ${describeLockHolder(returnFlowLockPath(prep.repoRoot))} to finish its return-flow pull; skipping this one.`)}\n`,
        );
      } else {
        try {
          chrome(
            `${dim('[bica]')} ${dim(`Pulling return-flow files (${prep.returnFlowPaths.join(', ')})…`)}\n`,
          );
          pullReturnFlow(prep, returnFlowBefore, source);
        } finally {
          rfLock.release();
        }
      }
    } else if (prep.returnFlowPaths.length > 0) {
      chrome(
        `${dim('[bica]')} ${dim('Return-flow is off for pinned runs; pass --return-flow to pull artifacts back.')}\n`,
      );
    }

  // Not behind `--return-flow`. That flag guards a pattern-matched pull into the working tree, which
  // is why it is opt-in here; `artifacts:` is a short list of named outputs from a tree the sync does
  // not touch, and somebody who listed `build/bin/llc` wants `build/bin/llc`.
    return exitAfterArtifactPull(code, reportArtifactPull(prep, source));
  } finally {
    stage?.remove();
  }
}
