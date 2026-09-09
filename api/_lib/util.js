/** Shared value coercion + scoring helpers for the analyzers. */

export const ZERO = '0x0000000000000000000000000000000000000000';

const DEAD_ADDRESSES = new Set([
  ZERO,
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000001',
]);

export function isAddress(value) {
  return /^0x[a-fA-F0-9]{40}$/.test(value || '');
}

export function lower(value) {
  return (value || '').toLowerCase();
}

export function isBurn(address) {
  return DEAD_ADDRESSES.has(lower(address));
}

export function hexToNumber(hex) {
  try {
    return Number(BigInt(hex || '0x0'));
  } catch {
    return 0;
  }
}

export function hexToEth(hex) {
  try {
    return Number(BigInt(hex || '0x0')) / 1e18;
  } catch {
    return 0;
  }
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Alchemy returns ISO metadata timestamps; normalise to epoch ms or null. */
function transferTimestamp(transfer) {
  const raw = transfer?.metadata?.blockTimestamp;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeTransfer(transfer) {
  return {
    from: lower(transfer.from),
    to: lower(transfer.to),
    value: num(transfer.value),
    asset: transfer.asset || null,
    category: transfer.category || null,
    contract: lower(transfer.rawContract?.address || ''),
    block: hexToNumber(transfer.blockNum),
    hash: transfer.hash,
    ts: transferTimestamp(transfer),
  };
}

/** Herfindahl-Hirschman index over ownership shares, expressed 0-10000. */
export function hhi(shares) {
  return round(shares.reduce((sum, share) => sum + share * share, 0), 2);
}

/** Gini coefficient over a balance distribution (0 = equal, 1 = one owner). */
export function gini(values) {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
  const n = sorted.length;
  if (n < 2) return n === 1 ? 1 : 0;
  const total = sorted.reduce((sum, v) => sum + v, 0);
  if (total <= 0) return 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) weighted += (i + 1) * sorted[i];
  return round((2 * weighted) / (n * total) - (n + 1) / n, 4);
}

export function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function pct(part, whole) {
  if (!whole) return null;
  return round((part / whole) * 100, 4);
}

/** Bucket a block range into `buckets` slots for the activity timeline chart. */
export function histogram(events, buckets = 40) {
  const blocks = events.map((e) => e.block).filter((b) => b > 0);
  if (!blocks.length) return [];
  const min = Math.min(...blocks);
  const max = Math.max(...blocks);
  const span = Math.max(1, max - min);
  const width = span / buckets;
  const slots = Array.from({ length: buckets }, (_, i) => ({
    block: Math.round(min + i * width),
    blockEnd: Math.round(min + (i + 1) * width),
    inValue: 0,
    outValue: 0,
    count: 0,
    wallets: new Set(),
  }));

  for (const event of events) {
    if (!event.block) continue;
    const index = Math.min(buckets - 1, Math.floor((event.block - min) / width));
    const slot = slots[index];
    slot.count++;
    if (event.direction === 'out') slot.outValue += event.value;
    else slot.inValue += event.value;
    if (event.wallet) slot.wallets.add(event.wallet);
  }

  return slots.map((slot) => ({
    block: slot.block,
    blockEnd: slot.blockEnd,
    inValue: round(slot.inValue, 6),
    outValue: round(slot.outValue, 6),
    count: slot.count,
    wallets: slot.wallets.size,
  }));
}

export function riskScore(flags) {
  const weights = { high: 28, medium: 14, low: 6 };
  const total = flags.reduce((sum, flag) => sum + (weights[flag.severity] || 0), 0);
  return Math.min(100, total);
}

export function riskBand(score) {
  if (score >= 60) return 'high';
  if (score >= 30) return 'medium';
  if (score > 0) return 'low';
  return 'clean';
}
