import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const DEFAULT_USER_SSH_CONFIG_PATH = path.join(
  os.homedir(),
  '.ssh',
  'config',
);

function isWildcardHostPattern(name: string): boolean {
  return name.includes('*') || name.includes('?');
}

/**
 * Collects `Host` aliases from a single OpenSSH config file (no `Include` expansion).
 * Skips wildcard-only patterns (e.g. `Host *`).
 */
export function collectHostAliasesFromSshConfigFile(
  filePath: string,
): string[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }

  const text = fs.readFileSync(filePath, 'utf8');
  const found = new Set<string>();

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const match = /^\s*Host\s+(.*)$/i.exec(line);
    if (!match) {
      continue;
    }

    const tokens = match[1].trim().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      if (!isWildcardHostPattern(token)) {
        found.add(token);
      }
    }
  }

  return [...found].sort();
}

/** Where ssh would actually connect for an alias, and as whom. */
export interface SshDestination {
  user: string | undefined;
  hostname: string | undefined;
}

/**
 * Reads `user` and `hostname` out of what `ssh -G <alias>` prints.
 *
 * The format is one lower-case keyword and its value per line, as OpenSSH 10.5 printed it for a
 * `Host` block with `HostName github.com` and `User git`:
 *
 *     host forge-work
 *     user git
 *     hostname github.com
 *     port 22
 */
export function parseSshDestination(output: string): SshDestination {
  const value = (keyword: string): string | undefined => {
    const line = output.split(/\r?\n/).find((l) => l.startsWith(`${keyword} `));
    const v = line?.slice(keyword.length + 1).trim();
    return v === undefined || v === '' ? undefined : v;
  };
  return { user: value('user'), hostname: value('hostname') };
}

/**
 * Asks ssh itself what an alias resolves to, so that `Include`, `Match` and inherited `Host *`
 * settings are applied by the program that defines them and not by a second parser here. Undefined
 * when ssh cannot say, which callers treat as "no reason to leave it out".
 */
export function describeSshAlias(alias: string): SshDestination | undefined {
  // An alias beginning with "-" would be read by ssh as an option.
  if (alias.startsWith('-')) {
    return undefined;
  }
  const result = spawnSync('ssh', ['-G', alias], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    return undefined;
  }
  return parseSshDestination(result.stdout);
}

const GIT_FORGES =
  /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|sr\.ht|dev\.azure\.com|visualstudio\.com)$/i;

/**
 * Whether an ssh alias is somewhere to push commits, not somewhere to run commands.
 *
 * An ssh config commonly holds both kinds: build machines, and one entry per Git account
 * (`Host github-personal`, with `User git`). bica used to treat every entry as a candidate, so a
 * checkout with no host configured was told to `export BICA_SSH_HOST=github-personal`, which was
 * simply the first name in alphabetical order. Logging in as `git` is the reliable sign, since that
 * is a server that offers no shell; the well-known forges are matched by name as well, for an entry
 * that sets a key and leaves the user to the URL.
 */
export function isGitForge(alias: string, destination: SshDestination | undefined): boolean {
  if (destination?.user === 'git') {
    return true;
  }
  return GIT_FORGES.test(destination?.hostname ?? alias) || GIT_FORGES.test(alias);
}

/**
 * The aliases in `~/.ssh/config` that could be a machine to run commands on: every concrete `Host`
 * entry except the Git forges.
 */
export function collectBuildHostCandidates(
  configPath: string = DEFAULT_USER_SSH_CONFIG_PATH,
  describe: (alias: string) => SshDestination | undefined = describeSshAlias,
): string[] {
  return collectHostAliasesFromSshConfigFile(configPath).filter(
    (alias) => !isGitForge(alias, describe(alias)),
  );
}

/**
 * When ~/.ssh/config offers exactly one machine to run commands on, returns it.
 * Otherwise returns null (none, or several — ambiguous). Git forges do not count: see `isGitForge`.
 */
export function resolveUnambiguousSshHostFromUserConfig(
  configPath: string = DEFAULT_USER_SSH_CONFIG_PATH,
  describe: (alias: string) => SshDestination | undefined = describeSshAlias,
): string | null {
  const aliases = collectBuildHostCandidates(configPath, describe);
  if (aliases.length === 1) {
    return aliases[0];
  }
  return null;
}
