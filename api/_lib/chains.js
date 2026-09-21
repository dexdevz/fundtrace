/**
 * Supported chains.
 *
 * Two families, and the difference between them runs deep enough that the
 * analyzers branch on it rather than pretending one shape fits both:
 *
 *   evm  - account addresses are 20 bytes of hex, history comes from Alchemy's
 *          indexed transfers API, and a funding chain is cheap to walk.
 *   svm  - Solana. Addresses are base58 public keys, there is no indexed
 *          transfer API, and history is reconstructed from signatures and
 *          per-transaction balance deltas one transaction at a time.
 *
 * Everything chain-specific that is not analysis logic lives here: the RPC
 * host, the explorer's URL shapes, the native asset, and what counts as a
 * valid address.
 */

const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;
// Base58 minus the ambiguous characters; a Solana public key is 32 bytes, which
// encodes to 43-44 characters, but curve points and older keys can be shorter.
const SVM_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const CHAINS = {
  robinhood: {
    id: 'robinhood',
    family: 'evm',
    label: 'Robinhood Chain',
    short: 'Robinhood',
    slug: 'robinhood-mainnet',
    nativeSymbol: 'ETH',
    explorer: 'https://robinhoodchain.blockscout.com',
    dexscreener: 'robinhood',
    // The wrapped native token carries the tradeable price for the gas asset.
    nativeToken: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
    // Robinhood Chain does not index internal transfers; the token analyzer
    // already reports what that costs, and the flag keeps it in one place.
    internalTransfers: false,
  },
  ethereum: {
    id: 'ethereum',
    family: 'evm',
    label: 'Ethereum',
    short: 'Ethereum',
    slug: 'eth-mainnet',
    nativeSymbol: 'ETH',
    explorer: 'https://etherscan.io',
    dexscreener: 'ethereum',
    // The wrapped native token carries the tradeable price for the gas asset.
    nativeToken: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    internalTransfers: true,
  },
  base: {
    id: 'base',
    family: 'evm',
    label: 'Base',
    short: 'Base',
    slug: 'base-mainnet',
    nativeSymbol: 'ETH',
    explorer: 'https://basescan.org',
    dexscreener: 'base',
    // The wrapped native token carries the tradeable price for the gas asset.
    nativeToken: '0x4200000000000000000000000000000000000006',
    internalTransfers: true,
  },
  arbitrum: {
    id: 'arbitrum',
    family: 'evm',
    label: 'Arbitrum One',
    short: 'Arbitrum',
    slug: 'arb-mainnet',
    nativeSymbol: 'ETH',
    explorer: 'https://arbiscan.io',
    dexscreener: 'arbitrum',
    // The wrapped native token carries the tradeable price for the gas asset.
    nativeToken: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
    internalTransfers: true,
  },
  solana: {
    id: 'solana',
    family: 'svm',
    label: 'Solana',
    short: 'Solana',
    slug: 'solana-mainnet',
    nativeSymbol: 'SOL',
    explorer: 'https://solscan.io',
    dexscreener: 'solana',
    // The wrapped native token carries the tradeable price for the gas asset.
    nativeToken: 'So11111111111111111111111111111111111111112',
    internalTransfers: false,
  },
};

export const DEFAULT_CHAIN = 'robinhood';

export function chainIds() {
  return Object.keys(CHAINS);
}

/** Never throws: an unknown id falls back to the default rather than 500ing. */
export function getChain(id) {
  return CHAINS[String(id || '').toLowerCase()] || CHAINS[DEFAULT_CHAIN];
}

export function isChain(id) {
  return Object.prototype.hasOwnProperty.call(CHAINS, String(id || '').toLowerCase());
}

/**
 * An operator can point any chain at their own node. Per-chain overrides win
 * over the blanket one, which in turn wins over Alchemy's public host.
 */
export function rpcUrlFor(chain, key) {
  const specific = process.env[`RPC_URL_${chain.id.toUpperCase()}`];
  if (specific) return specific;

  const legacy = process.env.ALCHEMY_RPC_URL || process.env.RPC_URL;
  if (legacy && chain.id === DEFAULT_CHAIN) {
    return (legacy.endsWith('/') ? legacy : `${legacy}/`) + key;
  }

  return `https://${chain.slug}.g.alchemy.com/v2/${key}`;
}

export function explorerFor(chain) {
  const override = process.env[`EXPLORER_URL_${chain.id.toUpperCase()}`];
  const legacy = chain.id === DEFAULT_CHAIN ? process.env.EXPLORER_URL : null;
  return (override || legacy || chain.explorer).replace(/\/$/, '');
}

/** Solscan and the EVM explorers disagree on every path, so build them here. */
export function explorerPaths(chain) {
  const base = explorerFor(chain);
  return chain.family === 'svm'
    ? { address: `${base}/account/`, tx: `${base}/tx/`, token: `${base}/token/` }
    : { address: `${base}/address/`, tx: `${base}/tx/`, token: `${base}/token/` };
}

export function isValidAddress(value, chain) {
  const text = String(value || '').trim();
  return chain?.family === 'svm' ? SVM_ADDRESS.test(text) : EVM_ADDRESS.test(text);
}

/**
 * EVM addresses are case-insensitive and stored lowercase throughout; base58 is
 * case-sensitive, so a Solana address is only ever trimmed.
 */
export function normalizeAddress(value, chain) {
  const text = String(value || '').trim();
  return chain?.family === 'svm' ? text : text.toLowerCase();
}

/** What the UI needs to render the chain picker, without leaking RPC hosts. */
export function publicChains() {
  return Object.values(CHAINS).map((chain) => ({
    id: chain.id,
    label: chain.label,
    short: chain.short,
    family: chain.family,
    nativeSymbol: chain.nativeSymbol,
    explorer: explorerFor(chain),
    // Token mode reads an ERC-20 ledger, which has no Solana equivalent here.
    modes: chain.family === 'svm' ? ['wallet', 'multi'] : ['wallet', 'multi', 'ca'],
  }));
}
