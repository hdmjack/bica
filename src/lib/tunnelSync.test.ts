import { describe, expect, it } from 'vitest';

import { RemoteUnreachableError, WorkspaceInUseError } from './pinnedRun';
import type { AcquiredWorkspace, PinnedTree } from './pinnedRun';
import {
  syncBeforeTunnel,
  takeTunnelSyncDue,
  TUNNEL_ALREADY_SYNCED_ENV,
} from './tunnelSync';

/**
 * A workspace whose remote copy is a string: `pin` copies the local one over it.
 *
 * Enough to state the bug as it was reported: edit a file locally, start a tunnel, and the command
 * must read the edit. It used to read whatever the last run had left.
 */
function fakeWorkspace(local: { content: string }) {
  const remote = { content: 'as the last run left it', leased: false };
  const events: string[] = [];
  const acquired: AcquiredWorkspace = {
    owner: { runId: 'tunnel', host: 'here', pid: 1 },
    release: () => {
      if (remote.leased) {
        events.push('release');
      }
      remote.leased = false;
    },
    releaseAfterRun: () => true,
  };
  return {
    remote,
    events,
    acquire: (): AcquiredWorkspace => {
      remote.leased = true;
      events.push('acquire');
      return acquired;
    },
    pin: (): Promise<PinnedTree> => {
      // A push without the lease could land over another run's files.
      expect(remote.leased).toBe(true);
      remote.content = local.content;
      events.push('pin');
      return Promise.resolve({
        ok: true,
        push: { ok: true, deleted: [], transferred: ['README.md'] },
        workspaceCreated: false,
        syncGit: false,
      });
    },
  };
}

describe('syncBeforeTunnel', () => {
  it('puts a local edit on the remote before the command starts', async () => {
    const local = { content: 'as the last run left it' };
    const ws = fakeWorkspace(local);
    local.content = 'edited after that run';

    const code = await syncBeforeTunnel({ acquire: ws.acquire, pin: ws.pin, write: () => {} });

    expect(code).toBe(0);
    expect(ws.remote.content).toBe('edited after that run');
  });

  it('gives the lease back once synced, so `bica run` works while the tunnel is up', async () => {
    const ws = fakeWorkspace({ content: 'x' });
    await syncBeforeTunnel({ acquire: ws.acquire, pin: ws.pin, write: () => {} });
    expect(ws.events).toEqual(['acquire', 'pin', 'release']);
    expect(ws.remote.leased).toBe(false);
  });

  it('refuses with 98 and starts nothing while a run holds the workspace', async () => {
    const out: string[] = [];
    let pinned = false;
    const code = await syncBeforeTunnel({
      acquire: () => {
        throw new WorkspaceInUseError('This remote workspace is in use by run 123.');
      },
      pin: () => {
        pinned = true;
        return Promise.resolve({ ok: false, code: 1 });
      },
      write: (t) => out.push(t),
    });
    expect(code).toBe(98);
    expect(pinned).toBe(false);
    expect(out.join('')).toContain('in use by run 123');
    expect(out.join('')).toContain('Nothing was started');
  });

  it('reports an unreachable remote as 96, not as a busy one', async () => {
    const out: string[] = [];
    const code = await syncBeforeTunnel({
      acquire: () => {
        throw new RemoteUnreachableError('Could not reach mini over ssh.');
      },
      pin: () => Promise.resolve({ ok: false, code: 1 }),
      write: (t) => out.push(t),
    });
    expect(code).toBe(96);
    expect(out.join('')).not.toContain('waits for the workspace');
  });

  it("passes on a failed push's exit code and still gives the lease back", async () => {
    const ws = fakeWorkspace({ content: 'x' });
    const code = await syncBeforeTunnel({
      acquire: ws.acquire,
      pin: () => Promise.resolve({ ok: false, code: 1 }),
      write: () => {},
    });
    expect(code).toBe(1);
    expect(ws.remote.leased).toBe(false);
  });

  it('gives the lease back when the push throws', async () => {
    const ws = fakeWorkspace({ content: 'x' });
    await expect(
      syncBeforeTunnel({
        acquire: ws.acquire,
        pin: () => Promise.reject(new Error('rsync vanished')),
        write: () => {},
      }),
    ).rejects.toThrow('rsync vanished');
    expect(ws.remote.leased).toBe(false);
  });

  it('releases the lease on a signal mid-sync, and leaves no handlers behind', async () => {
    const ws = fakeWorkspace({ content: 'x' });
    const listeners = new Map<string, () => void>();
    const exits: number[] = [];
    const proc = {
      on: (event: string, fn: () => void) => {
        listeners.set(event, fn);
        return proc;
      },
      removeListener: (event: string) => {
        listeners.delete(event);
        return proc;
      },
      exit: (code?: number) => {
        exits.push(code ?? 0);
      },
    } as unknown as Pick<NodeJS.Process, 'on' | 'removeListener' | 'exit'>;

    await syncBeforeTunnel({
      acquire: ws.acquire,
      pin: async () => {
        const pinned = await ws.pin();
        listeners.get('SIGTERM')?.();
        return pinned;
      },
      write: () => {},
      process: proc,
    });
    expect(exits).toEqual([143]);
    expect(ws.events.indexOf('release')).toBeGreaterThan(ws.events.indexOf('acquire'));
    expect([...listeners.keys()]).toEqual([]);
  });
});

describe('takeTunnelSyncDue', () => {
  it('syncs an ordinary tunnel', () => {
    expect(takeTunnelSyncDue({})).toBe(true);
  });

  it("spares a detached tunnel's child, whose parent synced, and clears the marker", () => {
    const env: NodeJS.ProcessEnv = { [TUNNEL_ALREADY_SYNCED_ENV]: '1' };
    expect(takeTunnelSyncDue(env)).toBe(false);
    // Left set, it would reach a tunnel the remote command starts in turn, and that one would skip.
    expect(env[TUNNEL_ALREADY_SYNCED_ENV]).toBeUndefined();
  });
});

describe('a restart while a run holds the workspace', () => {
  const heldBy = { runId: '4242', host: 'laptop', pid: 4242 };
  const busy = (): never => {
    throw new WorkspaceInUseError('This remote workspace is in use by run 4242.', heldBy);
  };

  it('starts without syncing when the run is from this checkout: the workspace already holds its tree', async () => {
    const out: string[] = [];
    let pinned = false;
    let asked: unknown;
    const code = await syncBeforeTunnel({
      acquire: busy,
      pin: () => {
        pinned = true;
        return Promise.resolve({ ok: false, code: 1 });
      },
      write: (t) => out.push(t),
      holderIsThisCheckout: (holder) => {
        asked = holder;
        return true;
      },
    });
    expect(code).toBe(0);
    expect(pinned).toBe(false);
    expect(asked).toEqual(heldBy);
    expect(out.join('')).toContain('A run from this checkout holds the workspace');
  });

  it('is refused with 98 when the run is from another checkout, whose tree the workspace holds', async () => {
    const out: string[] = [];
    const code = await syncBeforeTunnel({
      acquire: busy,
      pin: () => Promise.resolve({ ok: false, code: 1 }),
      write: (t) => out.push(t),
      holderIsThisCheckout: () => false,
    });
    expect(code).toBe(98);
    // The advice to start the tunnel again is for somebody at a terminal, and nobody is.
    expect(out.join('')).not.toContain('Nothing was started');
  });

  it('never lets a first start through on those grounds: it is refused where it can be read', async () => {
    const code = await syncBeforeTunnel({
      acquire: busy,
      pin: () => Promise.resolve({ ok: false, code: 1 }),
      write: () => {},
    });
    expect(code).toBe(98);
  });
});
