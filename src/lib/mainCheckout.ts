import * as path from 'node:path';

import { resolveGitLayout } from './gitLayout';
import type { GitRunner } from './gitLayout';

/**
 * The main checkout, when `repoRoot` is a linked `git worktree` of it; otherwise undefined.
 *
 * `bica.yml` and `.bica/local.yml` are gitignored, so a worktree is created without either and the
 * main checkout is the one place a person's setup is known to exist. Found from the same two answers
 * git gives to tell a worktree from a clone (see `gitLayout.ts`): the shared git directory sits
 * inside the main checkout. A bare repository, whose shared directory is not named `.git`, has no
 * main checkout to point at.
 */
export function mainCheckoutOf(
  repoRoot: string,
  run?: GitRunner,
): string | undefined {
  const layout = resolveGitLayout(repoRoot, run);
  if (layout.kind !== 'worktree' || path.basename(layout.commonDir) !== '.git') {
    return undefined;
  }
  return path.dirname(layout.commonDir);
}
