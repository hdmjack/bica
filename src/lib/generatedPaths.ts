import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { runRemoteScriptOverStdin } from './runRemote';

/**
 * Paths the remote must have before a command runs, because something on the remote produces them
 * rather than the sync delivering them.
 *
 * The case this exists for is narrow and was expensive to diagnose twice. A `postinstall` generates
 * files that are gitignored, so a fresh clone or a `git worktree` does not have them locally. Naming
 * them in `sync.ignore.paths` stops the mirror deleting the remote's copies — but that only protects
 * copies that already exist. On a workspace where they are simply absent, nothing puts them there:
 * the install fingerprint keys on the lockfile, a worktree does not change the lockfile, so the
 * install never runs and `postinstall` never runs with it.
 *
 * The result is a remote check failing with hundreds of errors that name real modules which really
 * are missing — indistinguishable from a genuine failure, and reported as one, by two separate people.
 * So the predicate here is deliberately not "did the lockfile change" but "is the output actually
 * there", checked on the machine that will run the command.
 *
 * Declared per repo because bica has no way to guess. From `bica.yml`:
 *
 *     generated:
 *       paths:
 *         - ui/src/icons/essentials/Icon*.tsx
 *
 * A pattern matching nothing counts as missing, which is the point, and is why a glob is a better
 * declaration than a single representative filename.
 */

/**
 * Whether an entry re-includes rather than declares — `!IconSpinner*.tsx` alongside `Icon*.tsx`.
 *
 * Generated output rarely fills a whole directory. Here the repo's own `.gitignore` reads
 * `Icon*.tsx` then `!IconSpinner*`, because one icon is hand-written and committed. A declaration
 * that could not say the same thing would sweep that file into the sync exclusion and make it
 * permanently unreachable on the remote — which is what happened, and cost a real typecheck error
 * naming a module that was never generated in the first place.
 */
export function isNegatedGeneratedPath(p: string): boolean {
  return p.trim().startsWith('!');
}

/**
 * Reject anything that would let a declared path escape the workspace or the argument.
 * A leading `!` is stripped for validation and preserved in the result.
 */
export function validateGeneratedPath(p: string): string {
  const raw = p.trim();
  const negated = raw.startsWith('!');
  const t = raw.slice(negated ? 1 : 0).trim();
  if (t === '') {
    throw new Error('generated.paths entries must be non-empty');
  }
  if (t.startsWith('/') || t.startsWith('~')) {
    throw new Error(
      `generated.paths entries must be relative to the workspace (got ${JSON.stringify(p)})`,
    );
  }
  if (t.split('/').includes('..')) {
    throw new Error(
      `generated.paths entries must not contain ".." (got ${JSON.stringify(p)})`,
    );
  }
  // The pattern reaches the remote inside a single-quoted `find -path` argument, so a stray quote
  // would end that argument and everything after it would be shell. Refusing the characters outright
  // is a smaller thing to be sure of than escaping them correctly, and a generated path has no
  // legitimate use for any of them.
  if (/[\s'"`$;&|<>()\\]/.test(t)) {
    throw new Error(
      `generated.paths entries may contain only path characters and the globs * ? [ ] ` +
        `(got ${JSON.stringify(p)})`,
    );
  }
  return negated ? `!${t}` : t;
}

/**
 * The script that reports which declared paths are absent, one per line.
 *
 * Matching is done by `find`, not by the shell, and this is the whole reason the function looks the
 * way it does. The first version interpolated the pattern unquoted so the shell would expand it,
 * which works under `sh` — an unmatched glob is left as a literal — and fails under `zsh`, where an
 * unmatched glob is a *fatal error*. bica's remote login shell defaults to `zsh`, so the probe
 * aborted with `no matches found` and reported nothing missing, in exactly the case it exists to
 * detect. The unit tests ran `/bin/sh` and passed throughout.
 *
 * Handing the pattern to `find -path` as a single-quoted argument removes the shell from the
 * matching entirely, so the behaviour no longer depends on which shell the remote happens to use.
 * `-print -quit` stops at the first hit, so a directory of thousands is not walked to answer a
 * yes/no question.
 */
export function buildGeneratedProbeScript(
  workspacePath: string,
  paths: readonly string[],
): string {
  const negations = paths
    .filter((p) => isNegatedGeneratedPath(p))
    .map((p) => validateGeneratedPath(p).slice(1));
  // Applied to every positive check, not just skipped. A negation re-includes a file that the
  // positive pattern also matches -- `IconSpinner.tsx` against `Icon*.tsx` -- so without excluding it
  // here its mere presence makes the whole declaration look satisfied, and the generated files it was
  // standing in for are never noticed as missing. Observed: the committed spinner alone convinced the
  // probe that 346 absent icons were present.
  const excludeTerms = negations.map((n) => `! -path './${n}'`).join(' ');

  const lines = [`cd ${workspacePath} 2>/dev/null || exit 0`];
  for (const raw of paths) {
    if (isNegatedGeneratedPath(raw)) {
      continue;
    }
    const p = validateGeneratedPath(raw);
    const find = `find . -path './${p}'${excludeTerms === '' ? '' : ` ${excludeTerms}`} -print -quit 2>/dev/null`;
    lines.push(`if [ -z "$(${find})" ]; then printf '%s\n' '${p}'; fi`);
  }
  return `${lines.join('\n')}\nexit 0\n`;
}

/** Parse the probe's stdout into the list of missing declarations. */
export function parseMissing(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

/**
 * Which declared paths the remote workspace is missing. Empty when there is nothing declared, so the
 * feature costs one ssh round trip only for repos that opt in.
 *
 * A probe that fails to run reports nothing missing rather than guessing. Forcing an install because
 * a connection blipped would be a worse failure than the one this prevents.
 */
export function remoteMissingGeneratedPaths(
  sshHost: string,
  workspacePath: string,
  paths: readonly string[],
): string[] {
  if (paths.length === 0) {
    return [];
  }
  const r = runRemoteScriptOverStdin(
    sshHost,
    buildGeneratedProbeScript(workspacePath, paths),
  );
  if (r.status !== 0) {
    return [];
  }
  return parseMissing(r.stdout);
}

/**
 * One digest of the files the generated output is made from, as they stand in the local tree.
 *
 * Presence alone cannot see a stale set. `Icon*.tsx` matched the icons generated last week, so when
 * master added two SVGs without touching the lockfile the probe was satisfied, nothing reran the
 * generator, and typecheck failed on the two components that were never made. Declaring the inputs
 * lets the remote record what it last generated from, and a different digest reruns the command.
 *
 * Listed by git, so the patterns are git pathspec globs (`*` stays within a directory, `**` crosses
 * them) and a negation excludes. Untracked files count, because a new SVG is an input before it is
 * committed; ignored ones do not. Null when nothing matches or git cannot list them: a digest of
 * nothing would record an empty set as generated, and a guess is worse than no check.
 */
export function localGeneratedInputsDigest(
  repoRoot: string,
  inputs: readonly string[],
): string | null {
  if (inputs.length === 0) {
    return null;
  }
  const pathspecs = inputs.map((raw) => {
    const p = validateGeneratedPath(raw);
    return isNegatedGeneratedPath(p)
      ? `:(glob,exclude)${p.slice(1)}`
      : `:(glob)${p}`;
  });
  const listed = spawnSync(
    'git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      ...pathspecs,
    ],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.status !== 0) {
    return null;
  }
  const files = [
    ...new Set(listed.stdout.split('\0').filter((f) => f !== '')),
  ].sort();
  const hash = crypto.createHash('sha256');
  let hashed = 0;
  for (const file of files) {
    let content: Buffer;
    try {
      content = fs.readFileSync(path.join(repoRoot, file));
    } catch {
      // Tracked but deleted in the working tree: not an input any more.
      continue;
    }
    hash.update(
      `${file}\0${crypto.createHash('sha256').update(content).digest('hex')}\n`,
    );
    hashed += 1;
  }
  return hashed === 0 ? null : hash.digest('hex');
}

/**
 * A path the pattern would match, for asking git whether such a file would be ignored.
 *
 * `git check-ignore` answers for a path that does not exist, from the rules alone, which is what is
 * needed: the whole question is about a tree where the generated files are not there. Null when the
 * pattern has a character class, which cannot be turned into one path without guessing, so that the
 * caller keeps the declaration instead.
 */
export function samplePathForGeneratedPattern(pattern: string): string | null {
  if (pattern.includes('[')) {
    return null;
  }
  return pattern.replace(/\*+/g, 'bicaprobe').replace(/\?/g, 'x');
}

/** Whether git, in this checkout, would ignore a file at `rel`: true, false, or null when it cannot say. */
function gitWouldIgnore(repoRoot: string, rel: string): boolean | null {
  const asked = spawnSync('git', ['check-ignore', '-q', '--', rel], {
    cwd: repoRoot,
    stdio: ['ignore', 'ignore', 'ignore'],
    shell: false,
  });
  if (asked.error !== undefined) {
    return null;
  }
  if (asked.status === 0) {
    return true;
  }
  return asked.status === 1 ? false : null;
}

/**
 * Split declared generated paths into those that are still generated output in this checkout and
 * those that no longer are.
 *
 * `generated.paths` protects remote-owned files from the mirroring sync. That protection is only
 * right while the files are, in this tree, output: ignored by git and so never part of it. A branch
 * that moves the generator removes the `.gitignore` rule along with the folder, and a declaration
 * copied from another checkout (`bica init --from-main`) keeps naming the old place. The sync then
 * left the remote's files in a folder the local tree does not have, and typecheck failed on them
 * with errors that named nothing in the branch under test -- twice, in two reports, on 364 files.
 *
 * Asked of git rather than of the disk, because the disk is exactly what is missing: a fresh clone has
 * no generated files either, and those must stay protected or the live session deletes them as fast
 * as the repair produces them. Git's answer comes from the rules, so it is the same either way.
 *
 * Anything git cannot answer, and any pattern that cannot be sampled, is kept: the old behaviour
 * is the safe one when there is nothing to base a change on.
 */
export function partitionGeneratedPaths(
  repoRoot: string,
  paths: readonly string[],
): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  const positives = paths.filter((p) => !isNegatedGeneratedPath(p));
  for (const p of positives) {
    const sample = samplePathForGeneratedPattern(p);
    if (sample === null) {
      kept.push(p);
      continue;
    }
    // A rule written `dir/` ignores what is inside `dir`, not a path named `dir` that does not
    // exist as a directory, so a plain path is also asked about as a folder holding something.
    const asFile = gitWouldIgnore(repoRoot, sample);
    const asFolder =
      asFile === true ? true : gitWouldIgnore(repoRoot, `${sample}/bicaprobe`);
    if (asFile === null || asFolder === null) {
      kept.push(p);
    } else if (asFile || asFolder) {
      kept.push(p);
    } else {
      dropped.push(p);
    }
  }
  // A re-include only means something next to the declaration it carves out of.
  const negations = paths.filter((p) => isNegatedGeneratedPath(p));
  return { kept: kept.length > 0 ? [...kept, ...negations] : kept, dropped };
}
