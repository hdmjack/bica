import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainObject } from 'es-toolkit';
import YAML from 'yaml';

/** Gitignored defaults for SSH / remote path (written by `bica init` / setup). */
export const LOCAL_BICA_SETTINGS_RELATIVE = path.join('.bica', 'local.yml');

/**
 * One more machine this checkout can run on, under `hosts:`. Every field is optional: a host named
 * `pc` with nothing under it is `ssh pc`, at the remote path the default host uses.
 */
export interface NamedHostSettings {
  /** The ssh destination. Defaults to the host's name. */
  sshHost?: string;
  remotePath?: string;
  buildDir?: string;
  maxRuns?: string;
}

/**
 * What a name under `hosts:` may be. It is typed on a command line and exported in a variable, and
 * when the entry names no `sshHost` it is handed to ssh as the destination, so it starts with a
 * letter or digit: a leading `-` is an option as far as ssh is concerned.
 */
export const HOST_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

export interface LocalBicaSettings {
  sshHost?: string;
  remotePath?: string;
  /**
   * Further machines, chosen for one command with `bica --host <name>`. The fields above stay what
   * they were, the host used when none is named, so a file written before this existed means what it
   * always did.
   */
  hosts?: Record<string, NamedHostSettings>;
  /**
   * A remote build directory this checkout should use, exported to every command as
   * `$BICA_BUILD_DIR`.
   *
   * Sibling worktrees of one fork want to share a build tree, so switching branches stays
   * incremental rather than costing an hour. The lease already stops them using it at the same time;
   * what was missing was a way to say where it is without a wrapper script. Kept in `local.yml`
   * because it is a fact about this machine's layout, not about the repository.
   */
  buildDir?: string;
  /**
   * How many runs may execute on the remote at once: a number, `auto` or `off`. Kept here because
   * the limit is about the machine the person uses, not the repository; `BICA_MAX_RUNS` overrides it.
   * Read as text so the parser that handles the environment variable handles this too. See runQueue.ts.
   */
  maxRuns?: string;
}

function text(value: unknown): string | undefined {
  const s =
    typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  return s.length > 0 ? s : undefined;
}

/** The four settings a machine has, read from the top of the file or from one entry of `hosts:`. */
function readHostFields(doc: Record<string, unknown>): NamedHostSettings {
  return {
    sshHost: typeof doc.sshHost === 'string' ? text(doc.sshHost) : undefined,
    remotePath: typeof doc.remotePath === 'string' ? text(doc.remotePath) : undefined,
    buildDir: typeof doc.buildDir === 'string' ? text(doc.buildDir) : undefined,
    maxRuns: text(doc.maxRuns),
  };
}

/**
 * `hosts:` as a map of name to settings. An entry may be empty (`pc:`), or a bare string, which is
 * its ssh destination (`pc: haakon@10.0.0.9`). A name that could not be typed after `--host` is
 * dropped rather than kept as something nothing can select.
 */
function readNamedHosts(value: unknown): Record<string, NamedHostSettings> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const hosts: Record<string, NamedHostSettings> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!HOST_NAME_PATTERN.test(name)) {
      continue;
    }
    if (isPlainObject(entry)) {
      hosts[name] = readHostFields(entry);
    } else if (typeof entry === 'string') {
      hosts[name] = { sshHost: text(entry) };
    } else if (entry === null || entry === undefined) {
      hosts[name] = {};
    }
  }
  return Object.keys(hosts).length > 0 ? hosts : undefined;
}

export function readLocalBicaSettings(repoRoot: string): LocalBicaSettings {
  const abs = path.join(repoRoot, LOCAL_BICA_SETTINGS_RELATIVE);
  if (!fs.existsSync(abs)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(abs, 'utf8');
    const doc: unknown = YAML.parse(raw);
    if (!isPlainObject(doc)) {
      return {};
    }
    return { ...readHostFields(doc), hosts: readNamedHosts(doc.hosts) };
  } catch {
    return {};
  }
}

function hostFieldsToWrite(settings: NamedHostSettings): Record<string, string> {
  const payload: Record<string, string> = {};
  for (const key of ['sshHost', 'remotePath', 'buildDir', 'maxRuns'] as const) {
    const value = settings[key]?.trim();
    if (value !== undefined && value !== '') {
      payload[key] = value;
    }
  }
  return payload;
}

export function writeLocalBicaSettings(
  repoRoot: string,
  settings: LocalBicaSettings,
): void {
  const dir = path.join(repoRoot, '.bica');
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(repoRoot, LOCAL_BICA_SETTINGS_RELATIVE);
  const payload: Record<string, unknown> = hostFieldsToWrite(settings);
  // Written back whenever the file is, or saving a host choice would delete every other machine.
  const names = Object.keys(settings.hosts ?? {});
  if (names.length > 0) {
    payload.hosts = Object.fromEntries(
      names.map((name) => [name, hostFieldsToWrite(settings.hosts?.[name] ?? {})]),
    );
  }
  fs.writeFileSync(abs, `${YAML.stringify(payload, { indent: 2 })}\n`, 'utf8');
}
