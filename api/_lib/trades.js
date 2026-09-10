/**
 * Per-trader trade accounting.
 *
 * Cost basis is reconstructed from what a wallet actually put on the wire. For
 * every transaction in which the wallet received the scanned token, whatever
 * else it *sent* in that same transaction is the purchase leg; for every
 * transaction in which it sent the token, whatever it *received* is the sale
 * leg. Anything it sent outside a purchase is a withdrawal to an exit wallet.
 *
 * Leg amounts are historical and exact. Prices are current, so USD figures for
 * a volatile quote asset are an approximation of the value at trade time - the
 * UI says so rather than pretending otherwise.
 */

import { assetTransfers } from './rpc.js';
import { valueLeg } from './prices.js';
import { isBurn, round } from './util.js';

// One page each way is plenty for a trading wallet and bounds the scan cost.
const PAGE_OPTS = { maxPages: 1, cap: 1000 };

async function safeTransfers(rpc, params) {
  try {
    const { items } = await assetTransfers(rpc, params, PAGE_OPTS);
    return items;
  } catch {
    return null;
  }
}

/**
 * Not every chain indexes internal transfers, and the ones that don't reject
 * the category outright. Probe once per scan rather than failing on every
 * wallet, since sale proceeds often arrive as an internal transfer from a
 * router where they are supported.
 */
export async function supportsInternalTransfers(rpc) {
  const result = await rpc.soft('alchemy_getAssetTransfers', [
    {
      fromBlock: '0x0',
      toBlock: 'latest',
      category: ['internal'],
      excludeZeroValue: true,
      maxCount: '0x1',
    },
  ]);
  return result !== null;
}

/**
 * Pull everything a wallet sent and received, so swap legs can be matched to
 * the token transfers by transaction hash. The two directions are fetched
 * independently: losing one must not silently blank out the other.
 */
export async function fetchWalletLegs(rpc, wallet, { internal = false } = {}) {
  const inbound = internal ? ['external', 'internal', 'erc20'] : ['external', 'erc20'];
  const [sent, received] = await Promise.all([
    safeTransfers(rpc, { fromAddress: wallet, category: ['external', 'erc20'], order: 'desc' }),
    safeTransfers(rpc, { toAddress: wallet, category: inbound, order: 'desc' }),
  ]);
  return { sent: sent || [], received: received || [] };
}

function legKey(transfer) {
  // Empty contract means the native gas token.
  return (transfer.rawContract?.address || '').toLowerCase();
}

function legAmount(transfer) {
  const n = Number(transfer.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Split a wallet's transfers into purchase legs, sale legs and withdrawals.
 * `inHashes` / `outHashes` are the transactions where the wallet received or
 * sent the scanned token.
 */
export function classifyLegs({
  sent,
  received,
  inHashes,
  outHashes,
  token,
  wallet,
  pools,
  sinceBlock = 0,
}) {
  const buyLegs = new Map();
  const sellLegs = new Map();
  const exits = new Map();
  const assets = new Set();

  for (const transfer of sent) {
    const contract = legKey(transfer);
    const amount = legAmount(transfer);
    if (!amount || contract === token) continue;
    const hash = transfer.hash;

    if (inHashes.has(hash)) {
      // Sent alongside receiving the token: this is what the wallet paid.
      buyLegs.set(contract, (buyLegs.get(contract) || 0) + amount);
      assets.add(contract);
      continue;
    }
    if (outHashes.has(hash)) continue; // sale plumbing, not a withdrawal

    // Only movement from the point this wallet first touched the token counts
    // as an exit. Without this, a wallet's entire unrelated history lands in
    // the "where did the money go" answer.
    const block = Number(BigInt(transfer.blockNum || '0x0')) || 0;
    if (sinceBlock && block < sinceBlock) continue;

    const to = (transfer.to || '').toLowerCase();
    if (!to || to === wallet || isBurn(to) || pools.has(to)) continue;
    const entry = exits.get(to) || { address: to, assets: new Map(), txCount: 0, lastBlock: 0 };
    entry.assets.set(contract, (entry.assets.get(contract) || 0) + amount);
    entry.txCount++;
    entry.lastBlock = Math.max(entry.lastBlock, block);
    exits.set(to, entry);
    assets.add(contract);
  }

  for (const transfer of received) {
    const contract = legKey(transfer);
    const amount = legAmount(transfer);
    if (!amount || contract === token) continue;
    if (!outHashes.has(transfer.hash)) continue;
    // Received alongside sending the token: these are the sale proceeds.
    sellLegs.set(contract, (sellLegs.get(contract) || 0) + amount);
    assets.add(contract);
  }

  return { buyLegs, sellLegs, exits, assets };
}

function sumLegs(legs, prices, nativeUsd) {
  let usd = 0;
  let priced = 0;
  let total = 0;
  for (const [contract, amount] of legs) {
    total++;
    const value = valueLeg({ contract, amount, prices, nativeUsd });
    if (value !== null) {
      usd += value;
      priced++;
    }
  }
  return { usd: total ? usd : 0, priced, total };
}

/**
 * Turn classified legs into USD figures.
 *
 * `pnl = realized + current value of what is still held - invested`. When no
 * leg could be priced the whole result is null rather than a misleading zero.
 */
export function valueTrader({ legs, remaining, tokensOut = 0, tokenUsd, prices, nativeUsd }) {
  const buy = sumLegs(legs.buyLegs, prices, nativeUsd);
  const sell = sumLegs(legs.sellLegs, prices, nativeUsd);

  const investedUsd = buy.priced ? round(buy.usd, 2) : null;
  const realizedUsd = sell.priced ? round(sell.usd, 2) : null;
  const currentValueUsd = tokenUsd === null ? null : round(Math.max(0, remaining) * tokenUsd, 2);

  // If the wallet sent tokens out but no sale leg could be priced, its proceeds
  // are unknown - and treating unknown as zero would report a wallet that sold
  // at a profit as a total loss. Report nothing instead, and say why.
  const soldWithoutProceeds = tokensOut > 0 && sell.priced === 0;

  let pnlUsd = null;
  let pnlPct = null;
  let pnlBasis = 'unpriced-entry';

  if (investedUsd === null) {
    pnlBasis = 'unpriced-entry';
  } else if (soldWithoutProceeds) {
    pnlBasis = 'proceeds-unknown';
  } else if (realizedUsd !== null || currentValueUsd !== null) {
    pnlUsd = round((realizedUsd || 0) + (currentValueUsd || 0) - investedUsd, 2);
    if (investedUsd > 0) pnlPct = round((pnlUsd / investedUsd) * 100, 2);
    pnlBasis = 'complete';
  }

  const exits = [...legs.exits.values()]
    .map((entry) => {
      let usd = 0;
      let priced = 0;
      for (const [contract, amount] of entry.assets) {
        const value = valueLeg({ contract, amount, prices, nativeUsd });
        if (value !== null) {
          usd += value;
          priced++;
        }
      }
      return {
        address: entry.address,
        usd: priced ? round(usd, 2) : null,
        txCount: entry.txCount,
        lastBlock: entry.lastBlock,
      };
    })
    .filter((entry) => entry.usd === null || entry.usd > 0)
    .sort((a, b) => (b.usd || 0) - (a.usd || 0))
    .slice(0, 8);

  return {
    investedUsd,
    realizedUsd,
    currentValueUsd,
    pnlUsd,
    pnlPct,
    pnlBasis,
    pricedBuyLegs: buy.priced,
    totalBuyLegs: buy.total,
    pricedSellLegs: sell.priced,
    totalSellLegs: sell.total,
    exits,
    withdrawnUsd: exits.reduce((sum, e) => sum + (e.usd || 0), 0) || null,
  };
}

/**
 * Sum a group of traders.
 *
 * Token amounts and withdrawals come straight from the ledger, so they are
 * always reported. USD valuation of the position is separate and can be null,
 * because a chain that hides sale proceeds cannot support a PNL figure - and
 * "how many tokens did this group move" is still worth knowing when it can't.
 */
export function rollup(traders) {
  const totals = {
    walletCount: traders.length,
    tokensIn: 0,
    tokensOut: 0,
    remaining: 0,
    withdrawnUsd: 0,
    withdrawnPriced: 0,
    investedUsd: 0,
    realizedUsd: 0,
    currentValueUsd: 0,
    pnlUsd: 0,
    priced: 0,
    realizedPriced: 0,
    winners: 0,
    losers: 0,
  };

  for (const trader of traders) {
    // Ledger facts, always known.
    totals.tokensIn += trader.tokensIn || 0;
    totals.tokensOut += trader.tokensOut || 0;
    totals.remaining += trader.remaining || 0;
    if (trader.withdrawnUsd !== null && trader.withdrawnUsd !== undefined) {
      totals.withdrawnUsd += trader.withdrawnUsd;
      totals.withdrawnPriced++;
    }

    if (trader.pnlUsd === null || trader.pnlUsd === undefined) continue;
    totals.priced++;
    totals.investedUsd += trader.investedUsd || 0;
    if (trader.realizedUsd !== null && trader.realizedUsd !== undefined) {
      totals.realizedUsd += trader.realizedUsd;
      totals.realizedPriced++;
    }
    totals.currentValueUsd += trader.currentValueUsd || 0;
    totals.pnlUsd += trader.pnlUsd;
    if (trader.pnlUsd > 0) totals.winners++;
    else if (trader.pnlUsd < 0) totals.losers++;
  }

  const ledger = {
    tokensIn: round(totals.tokensIn, 6),
    tokensOut: round(totals.tokensOut, 6),
    remaining: round(totals.remaining, 6),
    withdrawnUsd: totals.withdrawnPriced ? round(totals.withdrawnUsd, 2) : null,
  };

  if (!totals.priced) {
    return {
      ...totals,
      ...ledger,
      investedUsd: null,
      realizedUsd: null,
      currentValueUsd: null,
      pnlUsd: null,
      pnlPct: null,
    };
  }

  return {
    ...totals,
    ...ledger,
    investedUsd: round(totals.investedUsd, 2),
    // No priced sale anywhere means proceeds are unknown, not zero.
    realizedUsd: totals.realizedPriced ? round(totals.realizedUsd, 2) : null,
    currentValueUsd: round(totals.currentValueUsd, 2),
    pnlUsd: round(totals.pnlUsd, 2),
    pnlPct: totals.investedUsd > 0 ? round((totals.pnlUsd / totals.investedUsd) * 100, 2) : null,
  };
}
