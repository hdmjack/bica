import ms from 'ms';

/** Human-readable length of a duration given in milliseconds. */
export function describeDuration(millis) {
  if (!Number.isFinite(millis)) {
    throw new TypeError('millis must be a finite number');
  }
  return ms(millis, { long: true });
}
