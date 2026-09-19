/**
 * Wallet list parsing for multi-wallet mode.
 *
 * Deliberately forgiving: the same helpers back the row inputs, the paste box
 * and the CSV upload, so an address pasted with quotes, a trailing comma, a
 * checksum casing or a whole spreadsheet column all arrive the same way. Pure
 * functions only - no DOM - so they can be unit tested under node.
 */

/**
 * Address rules per chain family.
 *
 * EVM: word-bounded so a 32-byte tx hash never yields its first 20 bytes.
 * SVM: base58 (no 0, O, I, l), and the neighbour lookarounds stop an 88-char
 * signature from donating a 44-character slice of itself as an "address".
 */
const RULES = {
  evm: {
    one: /^0x[a-fA-F0-9]{40}$/,
    many: /\b0x[a-fA-F0-9]{40}\b/g,
    normalize: (value) => value.toLowerCase(),
  },
  svm: {
    one: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
    many: /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/g,
    // base58 is case-sensitive: lowercasing a Solana address destroys it.
    normalize: (value) => value,
  },
};

function rules(family) {
  return RULES[family] || RULES.evm;
}

export function isAddress(value, family = 'evm') {
  return rules(family).one.test(String(value || '').trim());
}

export function normalizeAddress(value, family = 'evm') {
  return rules(family).normalize(String(value || '').trim());
}

/** Every address embedded anywhere in a blob of text, in order. */
export function extractAddresses(text, family = 'evm') {
  const rule = rules(family);
  return (String(text ?? '').match(rule.many) || []).map(rule.normalize);
}

function unique(addresses) {
  const seen = new Set();
  const out = [];
  for (const address of addresses) {
    if (seen.has(address)) continue;
    seen.add(address);
    out.push(address);
  }
  return out;
}

function tokenize(text) {
  return String(text ?? '')
    .split(/[\s,;|]+/)
    .map((token) => token.replace(/^["'`]+|["'`,]+$/g, '').trim())
    .filter(Boolean);
}

/**
 * Parse a pasted list: one address per line, comma separated, or both.
 * Anything that is not an address is reported back so the user can fix it
 * rather than silently losing a wallet to a typo.
 */
export function parseWalletList(text, family = 'evm') {
  const found = [];
  const invalid = [];

  for (const token of tokenize(text)) {
    if (isAddress(token, family)) {
      found.push(normalizeAddress(token, family));
      continue;
    }
    const embedded = extractAddresses(token, family);
    if (embedded.length) found.push(...embedded);
    else invalid.push(token);
  }

  const addresses = unique(found);
  return { addresses, invalid, duplicates: found.length - addresses.length };
}

/**
 * Parse an uploaded CSV. Any cell in any column may hold the address, so the
 * whole file is scanned; headers and label columns are counted as skipped
 * rather than reported as errors.
 */
export function parseWalletCsv(text, family = 'evm') {
  const found = extractAddresses(text, family);
  const addresses = unique(found);
  const cells = tokenize(text).length;
  return {
    addresses,
    duplicates: found.length - addresses.length,
    skipped: Math.max(0, cells - found.length),
  };
}

/** Merge new addresses into the current list, keeping order and uniqueness. */
export function mergeWallets(current, incoming, { limit = Infinity, family = 'evm' } = {}) {
  const normalize = (value) => normalizeAddress(value, family);
  const existing = new Set(current.map(normalize).filter(Boolean));
  const list = [...current];
  let added = 0;
  let duplicates = 0;
  let dropped = 0;

  for (const raw of incoming) {
    const address = normalize(raw);
    if (!address) continue;
    if (existing.has(address)) {
      duplicates++;
      continue;
    }
    if (list.filter((entry) => normalize(entry)).length >= limit) {
      dropped++;
      continue;
    }
    existing.add(address);
    list.push(address);
    added++;
  }

  return { list, added, duplicates, dropped };
}

/** Validity breakdown for the current rows, used to drive the CTA and hints. */
export function summarizeWallets(rows, family = 'evm') {
  const filled = rows.map((value) => normalizeAddress(value, family)).filter(Boolean);
  const valid = [];
  const invalid = [];
  const duplicates = [];
  const seen = new Set();

  for (const entry of filled) {
    if (!isAddress(entry, family)) {
      invalid.push(entry);
      continue;
    }
    if (seen.has(entry)) {
      duplicates.push(entry);
      continue;
    }
    seen.add(entry);
    valid.push(entry);
  }

  return { valid, invalid, duplicates, empty: rows.length - filled.length };
}
