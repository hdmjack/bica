import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { markRunHere, runIsFromThisCheckout, unmarkRunHere } from './runsHere';

describe('telling this checkout\'s own run from another checkout\'s', () => {
  let repo = '';
  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bica runs here '));
  });
  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  const here = { hostname: () => 'laptop', alive: () => true };

  it('knows a run it was told about, on this machine, that is still going', () => {
    markRunHere(repo, 4242);
    expect(runIsFromThisCheckout(repo, { host: 'laptop', pid: 4242 }, here)).toBe(true);
  });

  it('does not claim a run from another checkout, which left no mark here', () => {
    expect(runIsFromThisCheckout(repo, { host: 'laptop', pid: 4242 }, here)).toBe(false);
  });

  it('does not claim a run with the same pid on another machine', () => {
    markRunHere(repo, 4242);
    expect(runIsFromThisCheckout(repo, { host: 'desktop', pid: 4242 }, here)).toBe(false);
  });

  it('does not believe a mark left by a run that was killed', () => {
    markRunHere(repo, 4242);
    expect(
      runIsFromThisCheckout(repo, { host: 'laptop', pid: 4242 }, { ...here, alive: () => false }),
    ).toBe(false);
  });

  it('forgets a run once it is over', () => {
    markRunHere(repo, 4242);
    unmarkRunHere(repo, 4242);
    expect(runIsFromThisCheckout(repo, { host: 'laptop', pid: 4242 }, here)).toBe(false);
  });

  it('answers no when the lease could not say who holds it', () => {
    expect(runIsFromThisCheckout(repo, null, here)).toBe(false);
  });
});
