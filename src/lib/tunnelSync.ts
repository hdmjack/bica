import { warn } from '../terminalStyle';
import { RemoteUnreachableError, WorkspaceInUseError } from './pinnedRun';
import type { AcquiredWorkspace, PinnedTree } from './pinnedRun';
import type { ClaimOwner } from './remoteClaim';

/** Set on a detached tunnel's child: its parent synced the tree, so the child must not. */
export const TUNNEL_ALREADY_SYNCED_ENV = 'BICA_TUNNEL_ALREADY_SYNCED';

/**
 * Whether this tunnel process still has to sync, clearing the marker so nothing it starts inherits it.
 *
 * Only a detached tunnel's child is spared: its parent synced in front of the caller, where a refusal
 * can be read, and a second sync would double the start and could meet a run that began in between.
 */
export function takeTunnelSyncDue(env: NodeJS.ProcessEnv): boolean {
  const synced = env[TUNNEL_ALREADY_SYNCED_ENV] === '1';
  delete env[TUNNEL_ALREADY_SYNCED_ENV];
  return !synced;
}

/**
 * Make the remote workspace match this checkout before a tunnel starts its command.
 *
 * A tunnel used to sync nothing, on the reasoning that its client names the socket after a digest of
 * the server's source, so a stale server would simply not be found. That covers an old *server*; it
 * does not cover an old *tree*. Started after a local edit, the tunnel launched a new server from the
 * files the last `bica run` had left, under the socket name the edited source asked for -- so the
 * client found it, and it answered with the old code. The report that found this had a parser spinning
 * at 99% CPU in a loop the local copy had already fixed.
 *
 * The lease is held for the sync and given back before the command starts: held for the tunnel's
 * lifetime it would refuse every `bica run` from this checkout for hours. So the tree can still move
 * under a running tunnel when a later run syncs, exactly as it could before; what this fixes is the
 * start, which is the moment a server reads its source.
 *
 * Returns 0, or the exit code to leave with -- 98 when a run holds the workspace, as `bica run` does,
 * and 96 when the remote cannot be reached.
 */
export async function syncBeforeTunnel(deps: {
  /** Takes the workspace lease; throws {@link WorkspaceInUseError} or {@link RemoteUnreachableError}. */
  acquire: () => AcquiredWorkspace;
  /** The push a pinned run makes before its command. Called only while the lease is held. */
  pin: () => Promise<PinnedTree>;
  write: (text: string) => void;
  /**
   * Whether the run holding the workspace was started from this checkout. Given only for a restart.
   *
   * A tunnel is there to be used by this checkout's own runs, and a server with an idle timeout is
   * started again by whichever of their requests arrives first -- while that run holds the lease. If
   * the restart waited for the workspace it would wait for the very run that is waiting for it. Held
   * by a run from here, the workspace already holds this checkout's tree, as that run pushed it, so
   * there is nothing to sync and the command can start.
   */
  holderIsThisCheckout?: (heldBy: ClaimOwner | null) => boolean;
  /** Where to hang the lease release for an exit or a signal mid-sync. Absent in tests. */
  process?: Pick<NodeJS.Process, 'on' | 'removeListener' | 'exit'>;
}): Promise<number> {
  let acquired: AcquiredWorkspace;
  try {
    acquired = deps.acquire();
  } catch (e: unknown) {
    if (e instanceof WorkspaceInUseError && deps.holderIsThisCheckout?.(e.heldBy) === true) {
      deps.write(
        'A run from this checkout holds the workspace, which therefore holds this checkout as that ' +
          'run pushed it. Starting the command without syncing again.\n',
      );
      return 0;
    }
    if (e instanceof WorkspaceInUseError || e instanceof RemoteUnreachableError) {
      deps.write(`${e.message}\n`);
      if (e instanceof WorkspaceInUseError && deps.holderIsThisCheckout === undefined) {
        deps.write(
          `${warn('[bica]')} A tunnel syncs this checkout before it starts, so it waits for the workspace ` +
            'as a run does. Nothing was started; start it again once that run is over.\n',
        );
      }
      return e.exitCode;
    }
    throw e;
  }
  const { release } = acquired;
  const proc = deps.process;
  // Killed mid-sync, a tunnel must not leave the workspace leased behind it: every later run would be
  // refused until the claim was judged stale.
  const handlers: [NodeJS.Signals, () => void][] = (
    [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const
  ).map(([signal, code]) => [
    signal,
    () => {
      deps.write(`\n${warn('[bica]')} ${signal} received while syncing; releasing the workspace.\n`);
      release();
      proc?.exit(code);
    },
  ]);
  proc?.on('exit', release);
  for (const [signal, handler] of handlers) {
    proc?.on(signal, handler);
  }
  try {
    const pinned = await deps.pin();
    return pinned.ok ? 0 : pinned.code;
  } finally {
    release();
    proc?.removeListener('exit', release);
    for (const [signal, handler] of handlers) {
      proc?.removeListener(signal, handler);
    }
  }
}
