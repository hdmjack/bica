/**
 * `bica hosts`: the machines this checkout can run on, and the way to add one.
 *
 * `.bica/local.yml` can be edited by hand, but a second machine is exactly the kind of setting that
 * gets written from memory of the format and then silently means something else. This writes it,
 * and it takes its answers as arguments: there is no prompt, so an agent can use it.
 */
import { addHost, listHosts } from './hostSettings';
import {
  HOST_NAME_PATTERN,
  LOCAL_BICA_SETTINGS_RELATIVE,
  readLocalBicaSettings,
  writeLocalBicaSettings,
} from './localBicaSettings';
import { ensureBicaIsGitignored } from './lib/gitignore';
import {
  canonicalRemoteWorkspacePath,
  defaultRemoteWorkspacePath,
  getGitRepoRoot,
} from './syncProject';
import { dim, ok } from './terminalStyle';

const USAGE =
  'usage: bica hosts\n' +
  '       bica hosts add <name> [--ssh-host <destination>] [--remote-path <path>]\n' +
  '       bica hosts remove <name>';

function takeOption(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i === -1) {
    return undefined;
  }
  const value = args[i + 1];
  if (value === undefined || value.startsWith('-')) {
    throw new Error(`${flag} needs a value.\n${USAGE}`);
  }
  args.splice(i, 2);
  return value;
}

/** The table `bica hosts` prints, kept apart from the printing so it can be tested. */
export function describeHosts(repoRoot: string): string {
  const hosts = listHosts(repoRoot);
  if (hosts.length === 0) {
    return (
      'No host is set up for this checkout.\n' +
      'Add one with `bica hosts add <name>`, where <name> is something `ssh <name>` reaches.'
    );
  }
  const fallbackPath = defaultRemoteWorkspacePath(repoRoot);
  const width = Math.max(...hosts.map((h) => h.name.length));
  const lines = hosts.map((h) => {
    const target = `${h.sshHost}:${h.remotePath ?? fallbackPath}`;
    const notes = [
      h.isDefault ? 'default' : `bica --host ${h.name} run …`,
      ...(h.inheritedFrom === undefined ? [] : [`from the main checkout at ${h.inheritedFrom}`]),
    ];
    return `  ${h.name.padEnd(width)}  ${target}  ${dim(`(${notes.join('; ')})`)}`;
  });
  return lines.join('\n');
}

function removeHost(repoRoot: string, name: string): void {
  const own = readLocalBicaSettings(repoRoot);
  if (own.hosts?.[name] === undefined) {
    throw new Error(
      own.sshHost === name
        ? `${name} is this checkout's default host, set by \`sshHost\` in ${LOCAL_BICA_SETTINGS_RELATIVE}. ` +
          'Edit that line to change the default.'
        : `No host named ${JSON.stringify(name)} in this checkout's ${LOCAL_BICA_SETTINGS_RELATIVE}. ` +
          'A host listed as coming from the main checkout is removed there.',
    );
  }
  writeLocalBicaSettings(repoRoot, {
    ...own,
    hosts: Object.fromEntries(Object.entries(own.hosts).filter(([n]) => n !== name)),
  });
}

export function cmdHosts(tail: string[]): void {
  const repoRoot = getGitRepoRoot();
  const args = [...tail];
  const action = args.shift();

  if (action === undefined) {
    process.stdout.write(`${describeHosts(repoRoot)}\n`);
    return;
  }

  if (action === 'add') {
    const sshHost = takeOption(args, '--ssh-host');
    // `--remote-path ~/code/x` reaches here with the `~` already expanded by the local shell, to a
    // home directory the remote may not have. Folded back, as it is for BICA_REMOTE_PATH.
    const givenPath = takeOption(args, '--remote-path');
    const remotePath =
      givenPath === undefined ? undefined : canonicalRemoteWorkspacePath(givenPath);
    const name = args.shift();
    if (name === undefined || args.length > 0) {
      throw new Error(USAGE);
    }
    const made = addHost(repoRoot, name, { sshHost, remotePath });
    // The file now holds an ssh host, which is the thing that must not be committed.
    ensureBicaIsGitignored(repoRoot);
    process.stderr.write(
      made === 'default'
        ? `${ok('[bica]')} ${name} is now this checkout's host. Check it with \`bica doctor\`.\n`
        : `${ok('[bica]')} Added ${name}. Use it for one command with \`bica --host ${name} run …\`, ` +
            `and check it with \`bica --host ${name} doctor\`.\n`,
    );
    process.stdout.write(`${describeHosts(repoRoot)}\n`);
    return;
  }

  if (action === 'remove') {
    const name = args.shift();
    if (name === undefined || args.length > 0 || !HOST_NAME_PATTERN.test(name)) {
      throw new Error(USAGE);
    }
    removeHost(repoRoot, name);
    process.stderr.write(`${ok('[bica]')} Removed ${name}.\n`);
    return;
  }

  throw new Error(USAGE);
}
