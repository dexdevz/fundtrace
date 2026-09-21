/**
 * USD price resolution.
 *
 * DexScreener is the only public source found that indexes Robinhood Chain, and
 * it needs no credentials. Everything here fails soft: when a price cannot be
 * resolved the field stays null and the UI shows a dash, because a wrong number
 * is worse than no number in a forensics tool.
 */

import { lower } from './util.js';

const DEX_BASE = 'https://api.dexscreener.com/tokens/v1';
const BATCH_SIZE = 30; // DexScreener's documented per-request address cap
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';

export function priceConfig(chain = null) {
  return {
    enabled: (process.env.PRICE_SOURCE || 'dexscreener').toLowerCase() !== 'none',
    // DexScreener's slug follows the scanned chain unless an operator pins it.
    chain: process.env.DEXSCREENER_CHAIN || chain?.dexscreener || 'robinhood',
    // The gas token's wrapped form carries the tradeable price, and which one
    // that is depends on the chain.
    nativeToken: lower(process.env.NATIVE_PRICE_TOKEN || chain?.nativeToken || WETH),
    nativeSymbol: process.env.NATIVE_SYMBOL || chain?.nativeSymbol || 'ETH',
  };
}

function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function fetchBatch(chain, addresses, deadline) {
  const url = `${DEX_BASE}/${encodeURIComponent(chain)}/${addresses.join(',')}`;
  const controller = new AbortController();
  const budget = Math.max(2000, Math.min(9000, deadline ? deadline.left() : 9000));
  const timer = setTimeout(() => controller.abort(), budget);
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const body = await response.json();
    return Array.isArray(body) ? body : body?.pairs || [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve USD prices for a set of token contracts.
 *
 * A token can trade in several pools; the deepest one is the least
 * manipulable, so liquidity decides which quote wins.
 */
export async function resolvePrices(addresses, deadline, chain = null) {
  const config = priceConfig(chain);
  const prices = new Map();
  // Every pool address we see, so the analyzers can tell a market from a wallet.
  const pools = new Set();
  const empty = {
    prices,
    pools,
    nativeUsd: null,
    source: null,
    asOf: null,
    chain: config.chain,
    nativeSymbol: config.nativeSymbol,
  };

  if (!config.enabled) return { ...empty, source: 'disabled' };

  const wanted = [...new Set([...addresses.map(lower).filter(Boolean), config.nativeToken])];
  if (!wanted.length) return empty;

  const batches = await Promise.all(
    chunk(wanted, BATCH_SIZE).map((group) => fetchBatch(config.chain, group, deadline))
  );

  for (const pair of batches.flat()) {
    if (pair?.pairAddress) pools.add(lower(pair.pairAddress));
    const address = lower(pair?.baseToken?.address);
    const usd = Number(pair?.priceUsd);
    if (!address || !Number.isFinite(usd) || usd <= 0) continue;
    const liquidity = Number(pair?.liquidity?.usd) || 0;
    const existing = prices.get(address);
    if (existing && existing.liquidityUsd >= liquidity) continue;
    prices.set(address, {
      usd,
      liquidityUsd: liquidity,
      dex: pair.dexId || null,
      pairAddress: lower(pair.pairAddress || ''),
      quoteSymbol: pair?.quoteToken?.symbol || null,
      priceChange24h: Number(pair?.priceChange?.h24 ?? NaN) || null,
      volume24h: Number(pair?.volume?.h24 ?? NaN) || null,
      fdv: Number(pair?.fdv ?? NaN) || null,
    });
  }

  const nativeUsd = prices.get(config.nativeToken)?.usd ?? null;

  return {
    prices,
    pools,
    nativeUsd,
    source: prices.size ? 'dexscreener' : null,
    asOf: prices.size ? Date.now() : null,
    chain: config.chain,
    nativeSymbol: config.nativeSymbol,
  };
}

/**
 * Value one leg of a swap in USD.
 * `contract` empty means the native gas token.
 */
export function valueLeg({ contract, amount, prices, nativeUsd }) {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  if (!contract) return nativeUsd === null ? null : amount * nativeUsd;
  const price = prices.get(lower(contract));
  return price ? amount * price.usd : null;
}
