/** Display formatting. Everything user-facing goes through here. */

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export function shortAddress(address, size = 6) {
  if (!address) return '-';
  if (address.length <= size * 2 + 3) return address;
  return `${address.slice(0, size)}...${address.slice(-4)}`;
}

export function shortHash(hash) {
  if (!hash) return '-';
  return `${hash.slice(0, 10)}...${hash.slice(-6)}`;
}

/** Compact for magnitude, precise for small values. */
export function amount(value, maxDigits = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (abs < 0.0001) return n.toExponential(2);
  return n.toLocaleString(undefined, { maximumFractionDigits: maxDigits });
}

export function exact(value, digits = 8) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  return n.toLocaleString(undefined, { maximumFractionDigits: digits });
}

export function percent(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '-';
  return `${Number(value).toFixed(digits)}%`;
}

export function integer(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  return n.toLocaleString();
}

export function blockNumber(value) {
  if (!value && value !== 0) return '-';
  return `#${Number(value).toLocaleString()}`;
}

export function timestamp(ms) {
  if (!ms) return '-';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function relativeTime(ms) {
  if (!ms) return '-';
  const diff = Date.now() - ms;
  const units = [
    ['year', 31536000000],
    ['month', 2592000000],
    ['day', 86400000],
    ['hour', 3600000],
    ['minute', 60000],
  ];
  for (const [unit, size] of units) {
    if (Math.abs(diff) >= size) {
      const n = Math.round(diff / size);
      return `${n}${unit[0]} ago`;
    }
  }
  return 'just now';
}

export function duration(ms) {
  if (!ms && ms !== 0) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** USD is only ever rendered when a verified quote exists; otherwise show the dash. */
export function usd(value) {
  if (value === null || value === undefined) return '-';
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  return `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

export function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
  );
}

export function isValidAddress(value) {
  return /^0x[a-fA-F0-9]{40}$/.test((value || '').trim());
}
