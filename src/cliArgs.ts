/**
 * Global option parsing for the `bica` CLI.
 *
 * Kept out of `cli.ts` so it can be tested without importing the module that runs `main()` on load.
 * Globals are pulled from the *whole* argv, including after `run`, which is why every one of them
 * must be stripped from `rest`: whatever remains after `run` becomes argv on the remote.
 */

export interface ParsedGlobals {
  autoYes: boolean;
  pm: string | undefined;
  /** `--return-flow`: pull remote artifacts back for a pinned run. */
  returnFlow: boolean;
  /**
   * `--write-back`: copy home the files the command wrote, rather than only naming them.
   *
   * Implies a pinned run. A live session is designed to keep the remote an exact copy of local, so it
   * reverts the very writes this would be copying back; pinning is what holds them still.
   */
  writeBack: boolean;
  /**
   * `--detach`: start the command on the remote and return once it is running.
   *
   * Implies a pinned run. The tree is pushed once and then left alone, which is what a 50-minute
   * build wants: a live session would go on mirroring local edits into a tree being compiled.
   */
  detach: boolean;
  /**
   * `--reconnect`: run the command detached on the remote but stay and show its output, carrying on
   * from where it stopped if the connection drops.
   *
   * Implies a pinned run, for the reason `--detach` does. Opt-in: an ordinary run ends its command
   * when its connection goes, and a run that must not is a choice.
   */
  reconnect: boolean;
  /**
   * `--host <name>`: the machine this one command runs on, by its name in `.bica/local.yml`.
   *
   * Read only **before** the subcommand, unlike every other global. `--host` is one of the commonest
   * flags a dev server takes (`vite --host`, `storybook dev --host 0.0.0.0`), and the others are
   * pulled from the whole command line: taken from anywhere, this one would be stripped out of
   * `bica run pnpm dev --host` and the server would quietly start without it.
   */
  host: string | undefined;
  rest: string[];
}

function requireValue(argv: string[], i: number, flag: string, hint: string): string {
  if (i + 1 >= argv.length) {
    throw new Error(`usage: ${flag} requires ${hint}`);
  }
  const next = argv[i + 1];
  if (next.startsWith('-')) {
    throw new Error(`usage: ${flag} requires ${hint}`);
  }
  return next;
}

export function parseArgs(argv: string[]): ParsedGlobals {
  const rest: string[] = [];
  let autoYes = false;
  let pm: string | undefined;
  let returnFlow = false;
  let writeBack = false;
  let detach = false;
  let reconnect = false;
  let host: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (rest.length === 0 && (a === '--host' || a.startsWith('--host='))) {
      // `rest` is still empty, so no subcommand has been seen and this is bica's own.
      if (a === '--host') {
        host = requireValue(argv, i, '--host', 'the name of a host in .bica/local.yml (see `bica hosts`)');
        i += 1;
      } else {
        host = a.slice('--host='.length);
        if (host === '') {
          throw new Error('usage: --host requires the name of a host in .bica/local.yml (see `bica hosts`)');
        }
      }
    } else if (a === '--yes' || a === '-y') {
      autoYes = true;
    } else if (a === '--return-flow') {
      returnFlow = true;
    } else if (a === '--write-back') {
      writeBack = true;
    } else if (a === '--detach') {
      detach = true;
    } else if (a === '--reconnect') {
      reconnect = true;
    } else if (a === '--pm') {
      pm = requireValue(argv, i, '--pm', 'a package-manager plugin id (e.g. pnpm)');
      i += 1;
    } else {
      rest.push(a);
    }
  }
  return { autoYes, pm, returnFlow, writeBack, detach, reconnect, host, rest };
}
