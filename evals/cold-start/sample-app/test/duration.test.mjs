import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeDuration } from '../src/duration.mjs';

test('describes minutes', () => {
  assert.equal(describeDuration(120_000), '2 minutes');
});

test('rejects what is not a number', () => {
  assert.throws(() => describeDuration(Number.NaN), TypeError);
});
