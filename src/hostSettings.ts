/**
 * Which machine a command runs on, and with what settings.
 *
 * Three things are decided here so that nothing else has to know about them:
 *
 * - **A linked worktree uses its main checkout's machines.** `.bica/local.yml` is never committed, so
 *   every new worktree starts without one, and without a host bica fell back to guessing from
 *   `~/.ssh/config`. The main checkout is the one place the person's choice is known to be recorded.
 * - **One checkout can name several machines**, under `hosts:`, and `bica --host <name>` picks one
 *   for a single command.
 * - **What is inherited is the machine, never a path.** A worktree that took the main checkout's
 *   `remotePath` would share its remote workspace: the two would take turns under the lease and each
 *   run would replace the other's tree. So a worktree gets its ssh host and run limit from the main
 *   checkout and keeps a remote path of its own. `bica init --from-main` remains the way to ask for
 *   the shared workspace deliberately.
 */
import { mainCheckoutOf } from './lib/mainCheckout';
import {
  HOST_NAME_PATTERN,
  readLocalBicaSettings,
  writeLocalBicaSettings,
} from './localBicaSettings';
import type { LocalBicaSettings, NamedHostSettings } from './localBicaSettings';

/**
 * Carries `--host` to everything in this process and to the watchers it starts, which resolve the
 * configuration again and must arrive at the same machine. A name from `.bica/local.yml`, which is
 * what separates it from `BICA_SSH_HOST`: that one is an ssh destination and needs no settings file.
 */
export const HOST_NAME_ENV = 'BICA_HOST';

export function selectedHostName(): string | undefined {
  const name = process.env[HOST_NAME_ENV]?.trim();
  return name === undefined || name === '' ? undefined : name;
}

export interface ResolvedHostSettings {
  /** The name that was asked for, or undefined when the default host is in use. */
  name?: string;
  sshHost?: string;
  /** From this checkout's own settings only; see the note on inheritance above. */
  remotePath?: string;
  buildDir?: string;
  maxRuns?: string;
  /** The main checkout whose settings supplied the ssh host, when this checkout's own did not. */
  inheritedFrom?: string;
}

interface SettingsHereAndMain {
  own: LocalBicaSettings;
  main: LocalBicaSettings;
  mainRoot: string | undefined;
}

function readHereAndMain(repoRoot: string): SettingsHereAndMain {
  const own = readLocalBicaSettings(repoRoot);
  let mainRoot: string | undefined;
  try {
    mainRoot = mainCheckoutOf(repoRoot);
  } catch {
    // Not a git checkout, or git is not answering: then there is no main checkout to ask.
    mainRoot = undefined;
  }
  return {
    own,
    main: mainRoot === undefined ? {} : readLocalBicaSettings(mainRoot),
    mainRoot,
  };
}

/** Every name `--host` accepts here: the named hosts, and the default host under its own ssh name. */
function knownNames(s: SettingsHereAndMain): string[] {
  const names = new Set([
    ...Object.keys(s.main.hosts ?? {}),
    ...Object.keys(s.own.hosts ?? {}),
  ]);
  const fallback = s.own.sshHost ?? s.main.sshHost;
  if (fallback !== undefined && HOST_NAME_PATTERN.test(fallback)) {
    names.add(fallback);
  }
  return [...names].sort();
}

function unknownHost(name: string, s: SettingsHereAndMain): Error {
  const known = knownNames(s);
  return new Error(
    `No host named ${JSON.stringify(name)} in .bica/local.yml.` +
      (known.length > 0 ? ` Known here: ${known.join(', ')}.` : ' None are set up here yet.') +
      `\nAdd it with \`bica hosts add ${HOST_NAME_PATTERN.test(name) ? name : '<name>'}\`, ` +
      'or pass an ssh destination without naming it: BICA_SSH_HOST=<destination>.',
  );
}

/**
 * The settings in force for `name`, or for the default host when no name is given.
 *
 * Throws when a name was asked for and nothing here defines it. A mistyped `--host` must not fall
 * through to the default machine: the command would run, on the wrong one, and say nothing.
 */
export function resolveHostSettings(
  repoRoot: string,
  name: string | undefined = selectedHostName(),
): ResolvedHostSettings {
  return resolveNamed(repoRoot, name);
}

/** The default host's settings, whatever `--host` says: what `bica hosts` lists first. */
export function resolveDefaultHostSettings(repoRoot: string): ResolvedHostSettings {
  return resolveNamed(repoRoot, undefined);
}

/**
 * Apart from `resolveHostSettings` because of its default argument. `undefined` there means "use
 * whatever was selected", so it cannot also be how this asks for the default host: with
 * `--host mini` on a checkout whose default is mini, the call for the default resolved `mini`
 * again, and again.
 */
function resolveNamed(repoRoot: string, name: string | undefined): ResolvedHostSettings {
  const s = readHereAndMain(repoRoot);
  const maxRunsDefault = s.own.maxRuns ?? s.main.maxRuns;

  if (name === undefined) {
    const inherited = s.own.sshHost === undefined && s.main.sshHost !== undefined;
    return {
      sshHost: s.own.sshHost ?? s.main.sshHost,
      remotePath: s.own.remotePath,
      buildDir: s.own.buildDir,
      maxRuns: maxRunsDefault,
      ...(inherited ? { inheritedFrom: s.mainRoot } : {}),
    };
  }

  const ownEntry: NamedHostSettings | undefined = s.own.hosts?.[name];
  const mainEntry: NamedHostSettings | undefined = s.main.hosts?.[name];
  if (ownEntry === undefined && mainEntry === undefined) {
    // The default host answers to its own ssh name, so `--host mini` works where `sshHost: mini` is
    // all the file says, and a script can name the machine without caring which one is the default.
    if (name === (s.own.sshHost ?? s.main.sshHost)) {
      return { ...resolveNamed(repoRoot, undefined), name };
    }
    throw unknownHost(name, s);
  }
  return {
    name,
    sshHost: ownEntry?.sshHost ?? mainEntry?.sshHost ?? name,
    // Its own path if it has one; otherwise the same path as the default host, on the other machine.
    remotePath: ownEntry?.remotePath ?? s.own.remotePath,
    buildDir: ownEntry?.buildDir ?? s.own.buildDir,
    maxRuns: ownEntry?.maxRuns ?? mainEntry?.maxRuns ?? maxRunsDefault,
    ...(ownEntry === undefined ? { inheritedFrom: s.mainRoot } : {}),
  };
}

export interface ListedHost {
  name: string;
  sshHost: string;
  /** Undefined when the default path applies, which only the caller can work out. */
  remotePath?: string;
  isDefault: boolean;
  /** The main checkout it comes from, when this checkout's own settings do not define it. */
  inheritedFrom?: string;
}

/** What `bica hosts` prints: the default host first, then the named ones in order. */
export function listHosts(repoRoot: string): ListedHost[] {
  const s = readHereAndMain(repoRoot);
  const listed: ListedHost[] = [];
  const fallback = resolveDefaultHostSettings(repoRoot);
  if (fallback.sshHost !== undefined) {
    listed.push({
      name: fallback.sshHost,
      sshHost: fallback.sshHost,
      remotePath: fallback.remotePath,
      isDefault: true,
      inheritedFrom: fallback.inheritedFrom,
    });
  }
  const names = new Set([
    ...Object.keys(s.main.hosts ?? {}),
    ...Object.keys(s.own.hosts ?? {}),
  ]);
  for (const name of [...names].sort()) {
    const resolved = resolveNamed(repoRoot, name);
    listed.push({
      name,
      sshHost: resolved.sshHost ?? name,
      remotePath: resolved.remotePath,
      isDefault: false,
      inheritedFrom: resolved.inheritedFrom,
    });
  }
  return listed;
}

/**
 * Writes a named host into this checkout's `.bica/local.yml`. The first host a checkout is given
 * becomes its default instead, since a file with machines under `hosts:` and no default would refuse
 * every command that does not name one.
 */
export function addHost(
  repoRoot: string,
  name: string,
  entry: { sshHost?: string; remotePath?: string },
): 'default' | 'named' {
  if (!HOST_NAME_PATTERN.test(name)) {
    throw new Error(
      `${JSON.stringify(name)} cannot be a host name: use letters, digits, ".", "_", "@" and "-", ` +
        'starting with a letter or digit.',
    );
  }
  const own = readLocalBicaSettings(repoRoot);
  const { main } = readHereAndMain(repoRoot);
  if (own.sshHost === undefined && main.sshHost === undefined) {
    writeLocalBicaSettings(repoRoot, {
      ...own,
      sshHost: entry.sshHost ?? name,
      remotePath: entry.remotePath ?? own.remotePath,
    });
    return 'default';
  }
  writeLocalBicaSettings(repoRoot, {
    ...own,
    hosts: {
      ...own.hosts,
      [name]: {
        ...own.hosts?.[name],
        // Left out when it is the name itself, so the file says `pc:` and not `pc: {sshHost: pc}`.
        ...(entry.sshHost !== undefined && entry.sshHost !== name
          ? { sshHost: entry.sshHost }
          : {}),
        ...(entry.remotePath !== undefined ? { remotePath: entry.remotePath } : {}),
      },
    },
  });
  return 'named';
}
