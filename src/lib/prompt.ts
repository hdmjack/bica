import * as readline from 'node:readline/promises';
import prompts from 'prompts';

import { resolveHostSettings } from '../hostSettings';
import {
  readLocalBicaSettings,
  writeLocalBicaSettings,
} from '../localBicaSettings';
import { collectBuildHostCandidates } from '../sshConfig';
import { getGitRepoRoot } from '../syncProject';

/**
 * Prompts on TTY; if stdin/stdout is not a TTY, returns defaultYes (for CI / piping).
 *
 * Uses [terkelg/prompts](https://github.com/terkelg/prompts) `confirm` so the default
 * (Y or N) is pre-highlighted — matches `bica init` UX.
 */
export async function confirm(
  message: string,
  defaultYes: boolean,
): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return defaultYes;
  }

  const result = await prompts(
    {
      type: 'confirm',
      name: 'value',
      message,
      initial: defaultYes,
    },
    {
      onCancel: () => {
        process.stdout.write('\n');
        process.exit(1);
      },
    },
  );

  return Boolean(result.value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export { sleep };

const REMOTE_HOST_ENV = 'BICA_SSH_HOST';

function saveHost(host: string): void {
  try {
    const root = getGitRepoRoot();
    const existing = readLocalBicaSettings(root);
    writeLocalBicaSettings(root, { ...existing, sshHost: host });
  } catch {
    // Best-effort; not critical if it fails.
  }
}

/**
 * Prompts the user to choose from a numbered list of SSH host aliases.
 * Returns the chosen host and saves it for future runs.
 */
async function promptHostChoice(hosts: string[]): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    process.stdout.write('Multiple SSH hosts found in ~/.ssh/config:\n');
    hosts.forEach((h, i) => process.stdout.write(`  ${i + 1}) ${h}\n`));

    const answer = await rl.question(`Choose a host [1–${hosts.length}]: `);
    const index = Number.parseInt(answer.trim(), 10) - 1;

    if (Number.isNaN(index) || index < 0 || index >= hosts.length) {
      throw new Error(
        `Invalid choice "${answer.trim()}". Enter a number between 1 and ${hosts.length}.`,
      );
    }

    const host = hosts[index];
    saveHost(host);
    process.stdout.write(
      `Using "${host}". Saved this choice for future runs.\n`,
    );
    return host;
  } finally {
    rl.close();
  }
}

function sshHostAlreadyResolved(): boolean {
  return Boolean(process.env[REMOTE_HOST_ENV]?.trim());
}

/**
 * Ensures BICA_SSH_HOST is set.
 *
 * Resolution order:
 *   1. The host named with `--host`, from .bica/local.yml
 *   2. BICA_SSH_HOST env var
 *   3. sshHost in .bica/local.yml (from bica init or saveHost)
 *   4. For a linked git worktree, sshHost in the main checkout's .bica/local.yml
 *   5. The one machine in ~/.ssh/config, when there is exactly one that is not a Git forge
 *   6. Numbered prompt when there are several (TTY only — saves the choice)
 *   7. Free-text prompt for manual entry (TTY only)
 *   8. Error with actionable hints (non-TTY)
 */
export async function ensureRemoteSshHostFromEnvOrPrompt(): Promise<void> {
  let root: string | undefined;
  try {
    root = getGitRepoRoot();
  } catch {
    // Not a git repo — fall through to ~/.ssh/config and prompts
    root = undefined;
  }

  if (root !== undefined) {
    // Not caught: a `--host` that names nothing is an error to report, not a reason to go looking
    // in ~/.ssh/config for some other machine.
    const settings = resolveHostSettings(root);
    const fromSettings = settings.sshHost?.trim();
    if (settings.name !== undefined && fromSettings !== undefined && fromSettings.length > 0) {
      process.env[REMOTE_HOST_ENV] = fromSettings;
      return;
    }
    if (sshHostAlreadyResolved()) {
      return;
    }
    if (fromSettings !== undefined && fromSettings.length > 0) {
      process.env[REMOTE_HOST_ENV] = fromSettings;
      return;
    }
  } else if (sshHostAlreadyResolved()) {
    return;
  }

  const found = collectBuildHostCandidates();
  if (found.length === 1) {
    process.env[REMOTE_HOST_ENV] = found[0];
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    let hostHint = '';
    if (found.length > 1) {
      // Listed, and none of them put forward: the first in alphabetical order is not a
      // recommendation, and a caller that pastes the suggested line should not land on a machine
      // nobody chose.
      hostHint =
        `Several machines found in ~/.ssh/config: ${found.join(', ')}.\n` +
        'Say which one this checkout uses, once:\n  bica hosts add <one of them>\n';
    } else {
      hostHint =
        'No machine to run on found in ~/.ssh/config (entries for Git hosting are not counted).\n' +
        'Add a Host block for your remote machine, or set the env var directly.\n';
    }
    throw new Error(
      `${REMOTE_HOST_ENV} is not set, .bica/local.yml names no host, and one could not be inferred from ~/.ssh/config.\n\n` +
        hostHint +
        '\nOr set the host for this shell only:\n' +
        `  export ${REMOTE_HOST_ENV}=<host>\n\n` +
        'Optional — remote directory (defaults to ~/code/<your username>/<this repo folder>):\n' +
        '  export BICA_REMOTE_PATH=~/code/my-repo\n\n' +
        'Tip: set up key-based auth once so commands run without a password prompt:\n' +
        '  ssh-copy-id <host>',
    );
  }

  if (found.length > 1) {
    const host = await promptHostChoice(found);
    process.env[REMOTE_HOST_ENV] = host;
    return;
  }

  // Zero hosts in ssh config — fall back to free-text prompt.
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const line = await rl.question(
      'Remote SSH host (alias from ~/.ssh/config or user@host): ',
    );
    const host = line.trim();
    if (!host) {
      throw new Error(
        `${REMOTE_HOST_ENV} is required. Set it or enter a host when prompted.`,
      );
    }
    saveHost(host);
    process.env[REMOTE_HOST_ENV] = host;
  } finally {
    rl.close();
  }
}
