/**
 * Trace IDs.
 *
 * Every scan gets one, whether or not a database is configured: it is what the
 * response, the logs and a stored row all agree on. The id is time-sortable, so
 * listing history in order is an index scan and an id read aloud carries its own
 * rough timestamp - and it is long enough that guessing one is not a way in.
 */

import { randomBytes } from 'node:crypto';

const PREFIX = 'ft';

export function newTraceId(at = Date.now()) {
  const stamp = at.toString(36).padStart(9, '0');
  const noise = randomBytes(6).toString('hex');
  return `${PREFIX}_${stamp}_${noise}`;
}

const TRACE_ID = /^ft_[0-9a-z]{9,}_[0-9a-f]{12}$/;

export function isTraceId(value) {
  return TRACE_ID.test(String(value || ''));
}

/** The millisecond the id was minted, or null if it is not one of ours. */
export function traceTime(value) {
  if (!isTraceId(value)) return null;
  const stamp = String(value).split('_')[1];
  const ms = parseInt(stamp, 36);
  return Number.isFinite(ms) ? ms : null;
}
