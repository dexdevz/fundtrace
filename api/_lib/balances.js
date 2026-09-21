/**
 * Live balances.
 *
 * Everything else in FundTrace is reconstructed from history: what a wallet
 * received minus what it sent. This module asks the chain what a wallet holds
 * *now*, which is a different claim and frequently a different number - a
 * transfer history truncated at a page boundary produces a net-held figure that
 * the chain will happily contradict.
 *
 * Two families, one shape out:
 *   evm  alchemy_getTokenBalances + alchemy_getTokenMetadata (deduped)
 *   svm  getTokenAccountsByOwner against both token programs
 *
 * USD is optional and never invented: a holding whose token has no priced pool
 * carries a null value, and the totals say how much of the set they cover.
 */

import { pool } from './rpc.js';
import { resolvePrices } from './prices.js';
import { lower, round } from './util.js';

const ZERO_HEX = /^0x0*$/;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** Beyond this many distinct tokens the scan stops resolving names. */
const METADATA_CAP = 60;
const TOKENS_PER_WALLET = 40;

// ---------- Pure parsing ----------

/**
 * A raw integer amount scaled by its decimals.
 *
 * Done in BigInt up to the division so a balance larger than 2^53 keeps its
 * magnitude; the float only appears at the end, where it is a display number.
 */
export function toUnits(raw, decimals = 18) {
  try {
    const value = typeof raw === 'bigint' ? raw : BigInt(raw ?? 0);
    if (value === 0n) return 0;
    const places = BigInt(Math.max(0, Math.min(36, Number(decimals) || 0)));
    const base = 10n ** places;
    const whole = value / base;
    const fraction = value % base;
    return Number(whole) + Number(fraction) / Number(base);
  } catch {
    return 0;
  }
}

/** Non-zero ERC-20 positions from an alchemy_getTokenBalances result. */
export function parseEvmTokenBalances(result) {
  return (result?.tokenBalances || [])
    .filter((entry) => entry && !entry.error && entry.tokenBalance && !ZERO_HEX.test(entry.tokenBalance))
    .map((entry) => ({ contract: lower(entry.contractAddress), raw: entry.tokenBalance }));
}

/** Non-zero SPL positions from a getTokenAccountsByOwner result. */
export function parseSplAccounts(result) {
  const out = [];
  for (const entry of result?.value || []) {
    const info = entry?.account?.data?.parsed?.info;
    const amount = info?.tokenAmount;
    if (!info?.mint || !amount) continue;
    const units = amount.uiAmount ?? toUnits(amount.amount, amount.decimals);
    if (!units) continue;
    out.push({ contract: info.mint, raw: amount.amount, decimals: amount.decimals ?? 0, amount: units });
  }
  return out;
}

/**
 * Attach USD to one wallet's holdings and total it up.
 *
 * `pricedValue` is the share of the wallet's holdings that could be priced at
 * all - without it a portfolio of one priced token and nine unpriced ones looks
 * like a complete valuation.
 */
export function valueWallet(wallet, { prices, nativeUsd }) {
  const tokens = wallet.tokens.map((token) => {
    const price = prices?.get(lower(token.contract));
    const usd = price ? round(token.amount * price.usd, 2) : null;
    return { ...token, usd, priceUsd: price ? price.usd : null };
  });

  const tokenUsd = tokens.reduce((sum, token) => sum + (token.usd || 0), 0);
  const nativeValue = nativeUsd !== null && nativeUsd !== undefined && wallet.native !== null
    ? round(wallet.native * nativeUsd, 2)
    : null;
  const priced = tokens.filter((token) => token.usd !== null).length;

  return {
    ...wallet,
    tokens: tokens.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || b.amount - a.amount),
    tokenCount: tokens.length,
    pricedTokenCount: priced,
    nativeUsd: nativeValue,
    tokenUsd: tokens.length ? round(tokenUsd, 2) : 0,
    totalUsd: nativeValue === null && !priced ? null : round((nativeValue || 0) + tokenUsd, 2),
  };
}

/** One row per token across the whole set: who holds it and how much. */
export function aggregateHoldings(wallets) {
  const map = new Map();
  for (const wallet of wallets) {
    for (const token of wallet.tokens) {
      const entry = map.get(token.contract) || {
        contract: token.contract,
        symbol: token.symbol,
        decimals: token.decimals,
        amount: 0,
        usd: 0,
        priced: false,
        holders: [],
      };
      entry.amount += token.amount;
      if (token.usd !== null && token.usd !== undefined) {
        entry.usd += token.usd;
        entry.priced = true;
      }
      entry.symbol = entry.symbol || token.symbol;
      entry.holders.push({ address: wallet.address, amount: token.amount, usd: token.usd ?? null });
      map.set(token.contract, entry);
    }
  }

  return [...map.values()]
    .map((entry) => ({
      ...entry,
      amount: round(entry.amount, 9),
      usd: entry.priced ? round(entry.usd, 2) : null,
      holderCount: entry.holders.length,
      holders: entry.holders.sort((a, b) => b.amount - a.amount),
    }))
    .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || b.holderCount - a.holderCount);
}

export function totalBalances(wallets) {
  const priced = wallets.filter((wallet) => wallet.totalUsd !== null);
  return {
    walletCount: wallets.length,
    native: round(wallets.reduce((sum, wallet) => sum + (wallet.native || 0), 0), 9),
    nativeUsd: priced.length ? round(wallets.reduce((sum, w) => sum + (w.nativeUsd || 0), 0), 2) : null,
    tokenUsd: priced.length ? round(wallets.reduce((sum, w) => sum + (w.tokenUsd || 0), 0), 2) : null,
    totalUsd: priced.length ? round(wallets.reduce((sum, w) => sum + (w.totalUsd || 0), 0), 2) : null,
    tokenCount: new Set(wallets.flatMap((wallet) => wallet.tokens.map((token) => token.contract))).size,
    pricedWallets: priced.length,
  };
}

// ---------- Fetching ----------

async function evmHoldings(rpc, addresses, natives) {
  const results = await pool(addresses, 6, async (address, index) => {
    if (rpc.deadline.expired(6000)) return { address, native: natives[index] ?? null, tokens: [], partial: true };
    const balances = await rpc.soft('alchemy_getTokenBalances', [address]);
    return {
      address,
      native: natives[index] ?? null,
      tokens: parseEvmTokenBalances(balances).slice(0, TOKENS_PER_WALLET),
      partial: !balances,
    };
  });

  // One metadata lookup per distinct token, not per holding.
  const contracts = [...new Set(results.flatMap((row) => row.tokens.map((token) => token.contract)))];
  const wanted = contracts.slice(0, METADATA_CAP);
  const metadata = new Map(
    await pool(wanted, 6, async (contract) => {
      if (rpc.deadline.expired(5000)) return [contract, null];
      return [contract, await rpc.soft('alchemy_getTokenMetadata', [contract])];
    })
  );

  return results.map((row) => ({
    ...row,
    tokens: row.tokens.map((token) => {
      const meta = metadata.get(token.contract);
      const decimals = Number.isFinite(meta?.decimals) ? meta.decimals : 18;
      return {
        contract: token.contract,
        symbol: meta?.symbol || `${token.contract.slice(0, 6)}..${token.contract.slice(-4)}`,
        name: meta?.name || null,
        decimals,
        // Without metadata the decimals are a guess, and the UI says so.
        assumedDecimals: !meta,
        amount: round(toUnits(token.raw, decimals), 9),
      };
    }),
  }));
}

async function svmHoldings(rpc, addresses) {
  return pool(addresses, 5, async (address) => {
    if (rpc.deadline.expired(6000)) return { address, native: null, tokens: [], partial: true };

    const [lamports, classic, token2022] = await Promise.all([
      rpc.soft('getBalance', [address]),
      rpc.soft('getTokenAccountsByOwner', [
        address,
        { programId: TOKEN_PROGRAM },
        { encoding: 'jsonParsed' },
      ]),
      // Token-2022 is a separate program; a wallet can hold both.
      rpc.deadline.expired(8000)
        ? Promise.resolve(null)
        : rpc.soft('getTokenAccountsByOwner', [
            address,
            { programId: TOKEN_2022_PROGRAM },
            { encoding: 'jsonParsed' },
          ]),
    ]);

    const tokens = [...parseSplAccounts(classic), ...parseSplAccounts(token2022)]
      .slice(0, TOKENS_PER_WALLET)
      .map((token) => ({
        contract: token.contract,
        symbol: `${token.contract.slice(0, 4)}..${token.contract.slice(-4)}`,
        name: null,
        decimals: token.decimals,
        assumedDecimals: false,
        amount: round(token.amount, 9),
      }));

    return {
      address,
      native: lamports?.value !== undefined ? round(lamports.value / 1e9, 9) : null,
      tokens,
      partial: !classic,
    };
  });
}

/**
 * Live balances for a set of wallets, priced where a quote exists.
 *
 * `natives` lets a caller hand over native balances it already fetched, so the
 * multi-wallet scan does not pay for eth_getBalance twice.
 */
export async function fetchBalances(rpc, addresses, { natives = [], priced = true } = {}) {
  const raw =
    rpc.family === 'svm'
      ? await svmHoldings(rpc, addresses)
      : await evmHoldings(rpc, addresses, natives);

  const contracts = [...new Set(raw.flatMap((row) => row.tokens.map((token) => token.contract)))];
  const pricing = priced
    ? await resolvePrices(contracts, rpc.deadline, rpc.chain)
    : { prices: new Map(), nativeUsd: null, source: 'disabled', asOf: null };

  const wallets = raw.map((row) =>
    valueWallet(row, { prices: pricing.prices, nativeUsd: pricing.nativeUsd })
  );

  return {
    chain: rpc.chain.id,
    nativeSymbol: rpc.chain.nativeSymbol,
    nativeUsd: pricing.nativeUsd,
    source: pricing.source,
    asOf: pricing.asOf,
    priced: !!pricing.prices.size,
    truncated: raw.some((row) => row.partial) || contracts.length > METADATA_CAP,
    wallets,
    tokens: aggregateHoldings(wallets),
    totals: totalBalances(wallets),
  };
}
