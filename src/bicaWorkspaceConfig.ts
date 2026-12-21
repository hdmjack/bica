import * as fs from 'node:fs';
import { isPlainObject } from 'es-toolkit';
import YAML from 'yaml';

import { GIT_INCLUDE_NAME } from './lib/gitMirror';

import { resolveSyncSpecPath } from './syncProject';
import type { PluginMode } from './plugins/types';

const ENV_PLUGIN_MODE = 'BICA_PLUGIN_MODE';
const ENV_PACKAGE_MANAGER_PLUGINS = 'BICA_PACKAGE_MANAGER_PLUGINS';
const ENV_CREDENTIALS_PLUGINS = 'BICA_CREDENTIALS_PLUGINS';
const ENV_REMOTE_SHELL_PLUGINS = 'BICA_REMOTE_SHELL_PLUGINS';
const ENV_GIT_SYNC = 'BICA_GIT_SYNC';

export interface BicaYamlSection {
  pluginMode?: string;
  packageManagerPlugins?: unknown;
  credentialsPlugins?: unknown;
  remoteShellPlugins?: unknown;
}

/**
 * Read the top-level `git.sync` boolean from the workspace YAML.
 * `git:` is a sibling of `bica:`, not nested inside it.
 */
function readGitSyncFromYaml(doc: unknown): boolean | undefined {
  if (!isPlainObject(doc) || !('git' in doc)) {
    return undefined;
  }
  const gitUnknown: unknown = doc.git;
  if (!isPlainObject(gitUnknown) || !('sync' in gitUnknown)) {
    return undefined;
  }
  const sync: unknown = gitUnknown.sync;
  if (typeof sync !== 'boolean') {
    throw new Error('git.sync must be a boolean (true/false)');
  }
  return sync;
}

/**
 * Read `git.include`: further top-level entries of `.git` to copy beside git's own.
 *
 * The `.git` copy sends what git itself reads and leaves the rest, because the rest was found to be
 * tool caches many times the size of the history. This is for the entry a command on the remote
 * turns out to need after all, `lfs` being the likely one.
 */
function readGitIncludeFromYaml(doc: unknown): string[] {
  if (!isPlainObject(doc) || !isPlainObject(doc.git) || !('include' in doc.git)) {
    return [];
  }
  const include: unknown = doc.git.include;
  if (!Array.isArray(include) || include.some((entry) => typeof entry !== 'string')) {
    throw new Error('git.include must be a list of names, e.g. `include: [lfs]`');
  }
  const names = (include as string[]).map((entry) => entry.trim().replace(/\/+$/, ''));
  for (const name of names) {
    if (!GIT_INCLUDE_NAME.test(name)) {
      throw new Error(
        `git.include: ${JSON.stringify(name)} is not the name of one entry at the top of .git. ` +
          'Name a directory or file there, such as `lfs`, without a path.',
      );
    }
  }
  return names;
}

/** Parse a boolean-ish env var: "1"/"true" → true, "0"/"false" → false, unset → undefined. */
function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const t = raw.trim().toLowerCase();
  if (t === '1' || t === 'true') {
    return true;
  }
  if (t === '0' || t === 'false' || t === '') {
    return false;
  }
  return undefined;
}

function parsePluginMode(
  raw: string | undefined,
  sourceLabel: string,
): PluginMode | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const t = raw.trim().toLowerCase();
  if (t === 'auto' || t === 'explicit') {
    return t;
  }
  throw new Error(
    `${sourceLabel} pluginMode must be "auto" or "explicit" (got ${JSON.stringify(raw)}).`,
  );
}

function parsePluginModeFromYaml(
  raw: unknown,
  sourceLabel: string,
): PluginMode | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new Error(`${sourceLabel}: bica.pluginMode must be a string`);
  }
  return parsePluginMode(raw, sourceLabel);
}

function parseIdListEnv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts;
}

function stringArrayFromYaml(
  value: unknown,
  field: string,
): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`bica.${field} must be an array of plugin ids`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`bica.${field} must contain only non-empty strings`);
    }
    out.push(item.trim());
  }
  return out;
}

function readBicaSection(doc: unknown): BicaYamlSection | undefined {
  if (!isPlainObject(doc) || !('bica' in doc)) {
    return undefined;
  }
  const bicaUnknown: unknown = doc.bica;
  if (!isPlainObject(bicaUnknown)) {
    return undefined;
  }
  return {
    pluginMode:
      'pluginMode' in bicaUnknown && typeof bicaUnknown.pluginMode === 'string'
        ? bicaUnknown.pluginMode
        : undefined,
    packageManagerPlugins:
      'packageManagerPlugins' in bicaUnknown
        ? bicaUnknown.packageManagerPlugins
        : undefined,
    credentialsPlugins:
      'credentialsPlugins' in bicaUnknown
        ? bicaUnknown.credentialsPlugins
        : undefined,
    remoteShellPlugins:
      'remoteShellPlugins' in bicaUnknown
        ? bicaUnknown.remoteShellPlugins
        : undefined,
  };
}

export interface ResolvedBicaPluginConfig {
  pluginMode: PluginMode;
  /** When set (including empty), env or YAML fully specified the id list for PM plugins. */
  packageManagerPluginIds: string[] | undefined;
  credentialsPluginIds: string[] | undefined;
  remoteShellPluginIds: string[] | undefined;
  /**
   * When true, `bica run` rsyncs the local `.git` directory to the remote before running the
   * command so git-dependent commands (e.g. `vitest --changed`, `jest --changed`) see the same
   * history/HEAD/refs as local. Defaults to false.
   */
  syncGit: boolean;
  /** `git: include:` -- extra top-level entries of `.git` for that copy to send. */
  gitSyncInclude: string[];
}

/**
 * Loads the workspace YAML file and resolves plugin-related settings.
 * Env vars replace YAML lists / mode when set (no merge).
 */
export function resolveBicaPluginConfig(
  repoRoot: string,
): ResolvedBicaPluginConfig {
  const { absolutePath, displayName } = resolveSyncSpecPath(repoRoot);
  const raw = fs.readFileSync(absolutePath, 'utf8');
  const doc = YAML.parse(raw) as unknown;
  const bica = readBicaSection(doc);

  const yamlMode = parsePluginModeFromYaml(bica?.pluginMode, displayName);
  const envMode = parsePluginMode(
    process.env[ENV_PLUGIN_MODE],
    ENV_PLUGIN_MODE,
  );
  const pluginMode: PluginMode = envMode ?? yamlMode ?? 'auto';

  const yamlPm = stringArrayFromYaml(
    bica?.packageManagerPlugins,
    'packageManagerPlugins',
  );
  const envPm = parseIdListEnv(process.env[ENV_PACKAGE_MANAGER_PLUGINS]);
  const packageManagerPluginIds = envPm ?? yamlPm;

  const yamlCred = stringArrayFromYaml(
    bica?.credentialsPlugins,
    'credentialsPlugins',
  );
  const envCred = parseIdListEnv(process.env[ENV_CREDENTIALS_PLUGINS]);
  const credentialsPluginIds = envCred ?? yamlCred;

  const yamlRemoteShell = stringArrayFromYaml(
    bica?.remoteShellPlugins,
    'remoteShellPlugins',
  );
  const envRemoteShell = parseIdListEnv(process.env[ENV_REMOTE_SHELL_PLUGINS]);
  const remoteShellPluginIds = envRemoteShell ?? yamlRemoteShell;

  const yamlGitSync = readGitSyncFromYaml(doc);
  const envGitSync = parseBoolEnv(process.env[ENV_GIT_SYNC]);
  // On by default, because off by default cost more than it saved.
  //
  // The reasoning for off was that `.git` is a lot of bytes nobody asked for. Measured, it is not:
  // a repository's history is a few large packfiles, so rsync has almost nothing to walk. On
  // acme-web -- 508MB of `.git` across 1,953 files -- the first mirror takes 21s and every
  // run after it takes 0.4s and transfers zero bytes. The working tree beside it is 181,755 files
  // and scans for 101s. The history is the cheap part.
  //
  // Against that, every checkout had to discover the setting by watching a `:changed` script fail
  // inside its own tooling, several lines into a stack trace -- which is how it was reported, twice,
  // once as a defect in the sync. A default that makes the common commands work is worth 0.4s.
  //
  // `git: sync: false` still turns it off, for a repository whose history is genuinely too large to
  // mirror or a workspace where it is simply not wanted.
  const syncGit = envGitSync ?? yamlGitSync ?? true;

  return {
    pluginMode,
    packageManagerPluginIds,
    credentialsPluginIds,
    remoteShellPluginIds,
    syncGit,
    gitSyncInclude: readGitIncludeFromYaml(doc),
  };
}
