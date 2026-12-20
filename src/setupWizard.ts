/* eslint-disable no-console -- interactive setup */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import prompts from 'prompts';

import { checkThisMachine } from './lib/doctorRun';
import { hasProblem } from './lib/doctor';
import { ensureBicaIsGitignored } from './lib/gitignore';
import { mainCheckoutOf } from './lib/mainCheckout';
import {
  readLocalBicaSettings,
  LOCAL_BICA_SETTINGS_RELATIVE,
  writeLocalBicaSettings,
} from './localBicaSettings';
import { collectBuildHostCandidates } from './sshConfig';
import {
  BICA_SPEC_FILE,
  findBicaSpecPath,
  getGitRepoRoot,
} from './syncProject';
import { bold, dim, heading, ok, warn } from './terminalStyle';

/** [terkelg/prompts](https://github.com/terkelg/prompts) — lightweight TTY prompts; `initial` pre-fills the text field so users can edit the default. */
const PROMPT_OPTS: prompts.Options = {
  onCancel: () => {
    process.stdout.write('\n');
    process.exit(1);
  },
};

type ProjectKind = 'rust' | 'node';

const NODE_BICA_YML = `sync:
  mode: one-way-replica
  ignore:
    paths:
      - node_modules
      - .git
      # Build outputs (TS composite .d.ts, etc.): syncing dist from local can make
      # remote typecheck against stale declarations while src is up to date.
      - dist
      # The record of what that build output contains, which must come from the same side as the
      # output itself. Pushed while dist is not, it tells the remote compiler that packages are
      # already built -- so it skips rebuilding them and typechecks against whatever dist happens to
      # be there, reporting errors that exist on no machine.
      - "*.tsbuildinfo"

# returnFlow: rsync these patterns from remote→local after \`bica run\`. Default values cover
# Jest/Vitest snapshots and log files so artifacts from a remote run land locally. Set paths: [] to
# disable, or list additional gitignore-style globs (e.g. "**/*.png" for visual snapshots).
# returnFlow:
#   paths:
#     - "**/__snapshots__/**"
#     - "**/*.snap"
#     - "*.log"

# git.sync: rsync local .git → remote before each \`bica run\` so git-dependent commands
# (e.g. \`vitest --changed\`, \`jest --changed\`) see the same history/HEAD/refs as local.
# .git stays Mutagen-ignored above; this is a one-shot rsync, not a continuous watch.
# git:
#   sync: true

bica:
  pluginMode: auto
`;

function rustBicaYml(binName: string): string {
  return `sync:
  mode: one-way-replica
  ignore:
    paths:
      - .git
      # Build output is large and remote-owned; the remote rebuilds target/ from synced source.
      - target

# returnFlow: rsync these patterns from remote→local after \`bica run\`, so a remote build's
# artifacts land locally. Pulls the runnable binary plus any sidecar dylibs it links at runtime.
# Note: a dev binary resolves assets relative to its build-time path — keep the remote workspace
# path (.bica/local.yml) equal to this repo's local absolute path so the pulled binary runs locally.
returnFlow:
  paths:
    - "target/debug/${binName}"
    - "target/debug/*.dylib"

bica:
  pluginMode: auto
`;
}

/** Rust when a Cargo manifest/lockfile is present at the repo root; otherwise the node default. */
function detectProjectKind(repoRoot: string): ProjectKind {
  if (
    fs.existsSync(path.join(repoRoot, 'Cargo.toml')) ||
    fs.existsSync(path.join(repoRoot, 'Cargo.lock'))
  ) {
    return 'rust';
  }
  return 'node';
}

/** Best-effort binary name for return-flow: Cargo.toml [package].name, else repo basename. */
function inferRustBinName(repoRoot: string): string {
  try {
    const raw = fs.readFileSync(path.join(repoRoot, 'Cargo.toml'), 'utf8');
    let inPackage = false;
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (t.startsWith('[')) {
        inPackage = t === '[package]';
        continue;
      }
      if (inPackage) {
        const m = /^name\s*=\s*"([^"]+)"/.exec(t);
        if (m) {
          return m[1];
        }
      }
    }
  } catch {
    // fall through to repo basename
  }
  return path.basename(repoRoot);
}

export interface BicaScaffold {
  kind: ProjectKind;
  yaml: string;
}

/** Picks the bica.yml scaffold for a repo based on its project type. */
export function scaffoldForRepo(repoRoot: string): BicaScaffold {
  const kind = detectProjectKind(repoRoot);
  if (kind === 'rust') {
    return { kind, yaml: rustBicaYml(inferRustBinName(repoRoot)) };
  }
  return { kind, yaml: NODE_BICA_YML };
}

const OTHER_HOST = '__bica_other__';
const SKIP_HOST = '__bica_skip__';

/** Plain-text prompt (avoid ANSI inside `prompts` for widest terminal support). */
const SSH_HOST_TEXT_MESSAGE =
  'SSH target (Host alias from ~/.ssh/config or user@hostname; saved to .bica/local.yml)';

/**
 * Interactive first-time setup: writes bica.yml and .bica/local.yml (gitignored SSH/path).
 */
export async function runSetupWizard(repoRoot: string): Promise<void> {
  if (findBicaSpecPath(repoRoot)) {
    console.log(
      warn(
        `${BICA_SPEC_FILE} (or legacy bica-workspace.yml) already exists — nothing to do.`,
      ),
    );
    return;
  }

  console.log();
  console.log(heading('Bica — workspace setup'));
  console.log(dim('Remote sync, SSH, and argv-safe `bica run` commands.'));
  console.log();

  const scaffold = scaffoldForRepo(repoRoot);
  const ignoreSummary =
    scaffold.kind === 'rust' ? '.git/target' : 'node_modules/.git/dist';

  const createSpec = await prompts(
    {
      type: 'confirm',
      name: 'yes',
      message: `Create ${BICA_SPEC_FILE} with default sync (one-way-replica, ignore ${ignoreSummary})?`,
      initial: true,
    },
    PROMPT_OPTS,
  );

  if (!createSpec.yes) {
    console.log(
      warn(
        `Skipped. Create ${BICA_SPEC_FILE} manually, then re-run your command.`,
      ),
    );
    return;
  }

  const specPath = path.join(repoRoot, BICA_SPEC_FILE);
  fs.writeFileSync(specPath, scaffold.yaml, 'utf8');
  console.log(
    ok(`Wrote ${path.relative(process.cwd(), specPath) || BICA_SPEC_FILE}`),
  );

  // Machines only: an entry for Git hosting is not somewhere to run commands. See `isGitForge`.
  const hosts = collectBuildHostCandidates();

  // A host already in local.yml -- from `bica hosts add`, which is how it gets there without a
  // terminal -- is offered before anything inferred.
  const existingLocal = readLocalBicaSettings(repoRoot);
  let sshInitial =
    process.env.BICA_SSH_HOST?.trim() ??
    existingLocal.sshHost ??
    (hosts.length === 1 ? hosts[0] : '');

  if (sshInitial === '' && hosts.length === 0) {
    console.log(
      dim(
        'No Host aliases found in ~/.ssh/config — enter user@hostname or an alias below.',
      ),
    );
  }

  if (sshInitial === '' && hosts.length > 1) {
    const picked = await prompts(
      {
        type: 'select',
        name: 'host',
        message:
          'Pick one SSH Host entry (from ~/.ssh/config) or choose manual entry',
        choices: [
          ...hosts.map((h) => ({ title: h, value: h })),
          {
            title: 'Different host — type in the next step',
            value: OTHER_HOST,
          },
          { title: 'Skip for now', value: SKIP_HOST },
        ],
        initial: 0,
      },
      PROMPT_OPTS,
    );

    if (picked.host === SKIP_HOST) {
      sshInitial = '';
    } else if (picked.host === OTHER_HOST) {
      sshInitial = '';
    } else if (typeof picked.host === 'string') {
      sshInitial = picked.host;
    }
  } else if (sshInitial === '' && hosts.length === 1) {
    sshInitial = hosts[0];
  }

  const sshAnswer = await prompts(
    {
      type: 'text',
      name: 'sshHost',
      message: SSH_HOST_TEXT_MESSAGE,
      initial: sshInitial,
    },
    PROMPT_OPTS,
  );

  const sshHost = (sshAnswer.sshHost ?? '').trim();

  const repoBasename = path.basename(repoRoot);
  // Namespaced by user: teammates sharing one remote login otherwise all default to the same
  // directory, where the lease refuses the second of them and, once the first finishes, their pushes
  // overwrite each other's trees.
  const defaultRemote = `~/code/${os.userInfo().username}/${repoBasename}`;

  if (scaffold.kind === 'rust') {
    console.log(
      warn(
        `Rust note: compiled binaries bake their absolute build path (CARGO_MANIFEST_DIR) for\n` +
          `asset/resource lookup. To run a pulled binary locally, this remote path must resolve to\n` +
          `the same absolute path as your local repo:\n  ${repoRoot}\n` +
          `The default below works only if the remote home/username matches; otherwise enter a path\n` +
          `that resolves identically on the remote.`,
      ),
    );
  }

  const pathAnswer = await prompts(
    {
      type: 'text',
      name: 'remotePath',
      message: 'Remote workspace path (directory on the SSH host)',
      initial: existingLocal.remotePath ?? defaultRemote,
    },
    PROMPT_OPTS,
  );

  const remotePathRaw = (pathAnswer.remotePath ?? '').trim();
  const remotePath = remotePathRaw.length > 0 ? remotePathRaw : defaultRemote;

  if (sshHost !== '') {
    // Over what is there, not instead of it: the file may already name other machines.
    writeLocalBicaSettings(repoRoot, { ...existingLocal, sshHost, remotePath });
    process.env.BICA_SSH_HOST = sshHost;
    process.env.BICA_REMOTE_PATH = remotePath;
    const ignored = ensureBicaIsGitignored(repoRoot);
    console.log(ok('Wrote .bica/local.yml with sshHost and remotePath.'));
    if (ignored === 'added') {
      console.log(ok('Added `.bica/` to .gitignore — it holds settings that are yours alone.'));
    } else if (ignored === 'failed') {
      console.log(
        warn(
          'Could not update .gitignore. Add `.bica/` to it yourself: it holds your ssh host and\n' +
            'remote path, which should not be committed.',
        ),
      );
    }
  } else {
    console.log(
      dim(
        'No SSH host saved. Set BICA_SSH_HOST or run `bica init` again from a TTY.',
      ),
    );
  }

  // Setup ends with a verdict rather than a prompt. Everything bica needs is invisible until it
  // fails, and it fails in the middle of a real command -- so the useful moment to find a missing
  // Mutagen or an ssh key that was never copied is here, while the person is still setting up.
  console.log();
  console.log(heading('Checking this machine and the remote'));
  const results = checkThisMachine();

  console.log();
  const nextRun =
    scaffold.kind === 'rust'
      ? `${dim('bica run cargo build')}   then   ${dim('bica run cargo nextest run')}`
      : `${dim('bica run pnpm install')}   then   ${dim('bica run pnpm test')}`;
  console.log(
    hasProblem(results)
      ? `${bold('Fix the above, then:')} ${nextRun}   ${dim('(re-check with `bica doctor`)')}`
      : `${bold('Next:')} ${nextRun}`,
  );
  console.log();
}

/**
 * If the repo has no Bica spec, run the wizard on TTY; otherwise throw with a clear message.
 */
export async function ensureBicaWorkspaceOrInteractiveSetup(
  subcommand: string,
): Promise<void> {
  let root: string;
  try {
    root = getGitRepoRoot();
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`${msg}\n(\`${subcommand}\` needs a Git checkout.)`);
  }

  if (findBicaSpecPath(root)) {
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      `No Bica workspace file found: ${path.join(root, BICA_SPEC_FILE)} does not exist. ` +
        `Create it, or run \`bica init\` from a TTY.` +
        copyFromMainHint(root),
    );
  }

  console.error(
    warn(`[bica] No ${BICA_SPEC_FILE} at ${root}. Starting interactive setup…`),
  );
  const hint = copyFromMainHint(root);
  if (hint !== '') {
    console.error(dim(hint.trim()));
  }
  console.error();
  await runSetupWizard(root);
  if (!findBicaSpecPath(root)) {
    throw new Error(
      `Setup incomplete — add ${BICA_SPEC_FILE} or run \`bica init\`.`,
    );
  }
}

/**
 * What to say when the config is missing from a linked worktree whose main checkout has it, or the
 * empty string. Both files are gitignored, so every new worktree starts without them.
 */
export function copyFromMainHint(root: string): string {
  const main = mainCheckoutOf(root);
  if (main === undefined || findBicaSpecPath(main) === null) {
    return '';
  }
  return (
    `\nThis is a linked worktree, and the main checkout at ${main} has one. ` +
    '`bica init --from-main` copies its bica.yml and .bica/local.yml here.'
  );
}

export interface CopiedConfig {
  copied: string[];
  /** Already present here, so left alone. */
  kept: string[];
  /** Not in the source checkout. */
  absent: string[];
}

/**
 * Copies `bica.yml` and `.bica/local.yml` from another checkout, never over a file that is already
 * there: a worktree that has been set up differently keeps its own.
 */
export function copyConfigFrom(source: string, root: string): CopiedConfig {
  const result: CopiedConfig = { copied: [], kept: [], absent: [] };
  const spec = findBicaSpecPath(source);
  const files = [
    spec?.displayName ?? BICA_SPEC_FILE,
    LOCAL_BICA_SETTINGS_RELATIVE,
  ];
  for (const rel of files) {
    const from = path.join(source, rel);
    const to = path.join(root, rel);
    if (!fs.existsSync(from)) {
      result.absent.push(rel);
    } else if (fs.existsSync(to)) {
      result.kept.push(rel);
    } else {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      result.copied.push(rel);
    }
  }
  if (result.copied.length > 0) {
    ensureBicaIsGitignored(root);
  }
  return result;
}

/** `bica init --from-main` or `--from <checkout>`: copy the setup instead of asking for it again. */
function copyInitSource(root: string, args: string[]): string | undefined {
  const i = args.findIndex((a) => a === '--from-main' || a === '--from');
  if (i === -1) {
    return undefined;
  }
  if (args[i] === '--from-main') {
    const main = mainCheckoutOf(root);
    if (main === undefined) {
      throw new Error(
        '`bica init --from-main` is for a linked git worktree, and this is not one. ' +
          'Use `bica init --from <checkout>` to copy from a specific checkout.',
      );
    }
    return main;
  }
  const given = args[i + 1];
  if (given === undefined || given.startsWith('-')) {
    throw new Error('usage: bica init --from <checkout>   (or --from-main)');
  }
  return path.resolve(given);
}

export async function cmdInit(args: string[] = []): Promise<void> {
  const root = getGitRepoRoot();
  const source = copyInitSource(root, args);
  if (source === undefined) {
    await runSetupWizard(root);
    return;
  }
  if (path.resolve(source) === path.resolve(root)) {
    throw new Error('`bica init --from` names this checkout; nothing to copy.');
  }
  const done = copyConfigFrom(source, root);
  for (const rel of done.copied) {
    console.error(`${ok('[bica]')} Copied ${rel} from ${source}.`);
  }
  for (const rel of done.kept) {
    console.error(dim(`[bica] ${rel} already exists here; left as it is.`));
  }
  for (const rel of done.absent) {
    console.error(warn(`[bica] ${source} has no ${rel}; nothing to copy.`));
  }
  if (done.copied.includes(LOCAL_BICA_SETTINGS_RELATIVE)) {
    console.error(
      dim(
        '[bica] local.yml names a remote path, so this checkout now uses the same remote workspace as ' +
          `${source}. Runs from the two take turns on it, and each run replaces what the other left. ` +
          'Edit remotePath in .bica/local.yml for a workspace of its own.',
      ),
    );
  }
  if (findBicaSpecPath(root) === null) {
    throw new Error(`Nothing to copy: ${source} has no ${BICA_SPEC_FILE} either.`);
  }
}
