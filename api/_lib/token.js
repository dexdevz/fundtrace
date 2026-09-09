/**
 * Contract mode: index every indexed ERC-20 transfer for a token, then derive
 * holders, traders, funding clusters and the bubblemap graph from that ledger.
 */

import { assetTransfers, pool } from './rpc.js';
import {
  ZERO,
  gini,
  hhi,
  hexToEth,
  hexToNumber,
  histogram,
  isBurn,
  lower,
  normalizeTransfer,
  pct,
  riskBand,
  riskScore,
  round,
} from './util.js';

const MAX_TRADERS = 40;
const MAX_HOLDERS = 150;
const SNIPER_BLOCK_WINDOW = 25;
const TIME_CLUSTER_SPAN = 60;

/** Build the per-wallet ledger from the raw transfer list in a single pass. */
function buildLedger(transfers, token) {
  const wallets = new Map();
  const ensure = (address) => {
    let entry = wallets.get(address);
    if (!entry) {
      entry = {
        address,
        balance: 0,
        inflow: 0,
        outflow: 0,
        inCount: 0,
        outCount: 0,
        firstBlock: Infinity,
        lastBlock: 0,
        firstTs: null,
        lastTs: null,
        counterparties: new Set(),
        received: [],
      };
      wallets.set(address, entry);
    }
    return entry;
  };

  let mint = null;
  let mintedSupply = 0;
  let burned = 0;

  for (const t of transfers) {
    const isMint = t.from === ZERO;
    if (isMint) {
      mintedSupply += t.value;
      if (!mint) mint = t;
    }
    if (isBurn(t.to) && !isMint) burned += t.value;

    if (t.to && t.to !== ZERO && t.to !== token) {
      const entry = ensure(t.to);
      entry.balance += t.value;
      entry.inflow += t.value;
      entry.inCount++;
      entry.counterparties.add(t.from);
      entry.firstBlock = Math.min(entry.firstBlock, t.block);
      entry.lastBlock = Math.max(entry.lastBlock, t.block);
      if (!entry.firstTs) entry.firstTs = t.ts;
      entry.lastTs = t.ts || entry.lastTs;
      if (entry.received.length < 8) {
        entry.received.push({ hash: t.hash, block: t.block, value: t.value, from: t.from });
      }
    }
    if (t.from && t.from !== ZERO && t.from !== token) {
      const entry = ensure(t.from);
      entry.balance -= t.value;
      entry.outflow += t.value;
      entry.outCount++;
      entry.counterparties.add(t.to);
      entry.firstBlock = Math.min(entry.firstBlock, t.block);
      entry.lastBlock = Math.max(entry.lastBlock, t.block);
      if (!entry.firstTs) entry.firstTs = t.ts;
      entry.lastTs = t.ts || entry.lastTs;
    }
  }

  return { wallets, mint, mintedSupply, burned };
}

/** First external credit into a wallet - the L1 funder used for clustering. */
async function firstFunding(rpc, address) {
  const result = await rpc.soft('alchemy_getAssetTransfers', [
    {
      fromBlock: '0x0',
      toBlock: 'latest',
      toAddress: address,
      category: ['external'],
      withMetadata: true,
      excludeZeroValue: true,
      maxCount: '0x5',
      order: 'asc',
    },
  ]);
  const hit = (result?.transfers || []).find((t) => t.from && lower(t.from) !== ZERO);
  return hit ? normalizeTransfer(hit) : null;
}

/**
 * Native value the wallet itself put on the wire when it received tokens.
 * Only counts when the wallet is `tx.from` - anything else is not provably theirs.
 */
async function verifiedNativeSpend(rpc, wallet, receipts) {
  let total = 0;
  let verifiedTxs = 0;
  const sample = receipts.slice(0, 4);
  const results = await pool(sample, 4, (receipt) =>
    rpc.soft('eth_getTransactionByHash', [receipt.hash])
  );
  for (const tx of results) {
    if (!tx) continue;
    if (lower(tx.from) !== wallet) continue;
    const value = hexToEth(tx.value);
    if (value > 0) {
      total += value;
      verifiedTxs++;
    }
  }
  return { nativeSpent: round(total, 8), verifiedTxs, sampledTxs: sample.length };
}

/** Group traders that share an L1 or L2 funding source. */
function buildClusters(traders) {
  const groups = new Map();
  const push = (level, source, address) => {
    if (!source) return;
    const key = `${level}:${source}`;
    const group = groups.get(key) || { level, source, wallets: new Set() };
    group.wallets.add(address);
    groups.set(key, group);
  };

  for (const trader of traders) {
    push('L1', trader.funding?.from, trader.address);
    push('L2', trader.depth2?.from, trader.address);
  }

  const clusters = [...groups.values()]
    .filter((group) => group.wallets.size > 1)
    .map((group) => ({ ...group, wallets: [...group.wallets] }))
    .sort((a, b) => b.wallets.length - a.wallets.length)
    .map((group, index) => ({
      id: `${group.level}-${index + 1}`,
      level: group.level,
      source: group.source,
      wallets: group.wallets,
      size: group.wallets.length,
      // Rank, not a hash: the bubblemap paints the three largest clusters with
      // the three validated slots, so the badge colour must follow the same
      // ordering or the legend and the map disagree.
      colorIndex: index,
    }));

  for (const trader of traders) {
    trader.clusters = clusters
      .filter((cluster) => cluster.wallets.includes(trader.address))
      .map((cluster) => ({
        id: cluster.id,
        level: cluster.level,
        source: cluster.source,
        size: cluster.size,
        colorIndex: cluster.colorIndex,
      }));
  }

  return clusters;
}

/** Wallets funded from the same source inside a tight block window. */
function buildTimeClusters(traders, clusters) {
  const timeClusters = [];
  for (const cluster of clusters.filter((c) => c.level === 'L1')) {
    const members = traders
      .filter((t) => t.funding?.from === cluster.source && t.funding?.block)
      .sort((a, b) => a.funding.block - b.funding.block);
    if (members.length < 2) continue;
    const span = members[members.length - 1].funding.block - members[0].funding.block;
    if (span > TIME_CLUSTER_SPAN) continue;
    const id = `T${timeClusters.length + 1}`;
    timeClusters.push({
      id,
      source: cluster.source,
      spanBlocks: span,
      size: members.length,
      startBlock: members[0].funding.block,
      wallets: members.map((m) => m.address),
    });
    for (const member of members) member.timeCluster = id;
  }
  return timeClusters;
}

function buildBubblemap({ holders, traders, clusters, transfers, dev, supply }) {
  const clusterByWallet = new Map();
  for (const cluster of clusters) {
    for (const wallet of cluster.wallets) {
      if (!clusterByWallet.has(wallet)) clusterByWallet.set(wallet, cluster);
    }
  }
  const traderByAddress = new Map(traders.map((t) => [t.address, t]));

  const nodes = holders.slice(0, 80).map((holder) => {
    const cluster = clusterByWallet.get(holder.address);
    const trader = traderByAddress.get(holder.address);
    const tags = [...holder.tags];
    return {
      id: holder.address,
      rank: holder.rank,
      balance: holder.balance,
      share: holder.share,
      inflow: holder.inflow,
      outflow: holder.outflow,
      txCount: holder.txCount,
      firstBlock: holder.firstBlock,
      kind: holder.address === dev?.mintRecipient ? 'dev' : holder.address === dev?.creator ? 'creator' : 'holder',
      cluster: cluster?.id || null,
      clusterColor: cluster?.colorIndex ?? null,
      timeCluster: trader?.timeCluster || null,
      sniper: !!trader?.sniper,
      tags,
    };
  });

  const known = new Set(nodes.map((n) => n.id));

  // Collapse repeated wallet-to-wallet transfers into weighted edges.
  const edgeMap = new Map();
  for (const t of transfers) {
    if (!known.has(t.from) || !known.has(t.to) || t.from === t.to) continue;
    const key = `${t.from}>${t.to}`;
    const edge = edgeMap.get(key) || { source: t.from, target: t.to, value: 0, count: 0, lastBlock: 0 };
    edge.value += t.value;
    edge.count++;
    edge.lastBlock = Math.max(edge.lastBlock, t.block);
    edgeMap.set(key, edge);
  }

  const links = [...edgeMap.values()]
    .sort((a, b) => b.value - a.value)
    .slice(0, 400)
    .map((edge) => ({
      ...edge,
      value: round(edge.value, 6),
      share: pct(edge.value, supply || 0),
    }));

  return { nodes, links };
}

function buildRisk({ stats, dev, clusters, timeClusters, snipers, supply }) {
  const flags = [];

  if (stats.top10Share !== null && stats.top10Share >= 80) {
    flags.push({
      id: 'top10-extreme',
      severity: 'high',
      label: `Top 10 wallets hold ${stats.top10Share.toFixed(1)}%`,
      detail: 'Ownership is concentrated enough that a handful of wallets control the float.',
    });
  } else if (stats.top10Share !== null && stats.top10Share >= 50) {
    flags.push({
      id: 'top10-high',
      severity: 'medium',
      label: `Top 10 wallets hold ${stats.top10Share.toFixed(1)}%`,
      detail: 'Above-average concentration in the top holders.',
    });
  }

  if (dev?.devHoldingShare !== null && dev?.devHoldingShare >= 20) {
    flags.push({
      id: 'dev-heavy',
      severity: 'high',
      label: `Deployer still holds ${dev.devHoldingShare.toFixed(1)}%`,
      detail: 'A large deployer position remains unsold.',
    });
  }
  if (dev?.devSoldShare !== null && dev?.devSoldShare >= 50) {
    flags.push({
      id: 'dev-sold',
      severity: 'high',
      label: `Deployer moved out ${dev.devSoldShare.toFixed(1)}% of what it received`,
      detail: 'Most of the supply the deployer wallet received has since left it.',
    });
  }

  const biggest = clusters[0];
  if (biggest && biggest.size >= 5) {
    flags.push({
      id: 'bundle-cluster',
      severity: 'high',
      label: `${biggest.size} wallets share one funder (${biggest.level})`,
      detail: 'These wallets were all financed from the same address before trading.',
    });
  } else if (biggest && biggest.size >= 3) {
    flags.push({
      id: 'small-cluster',
      severity: 'medium',
      label: `${biggest.size} wallets share one funder (${biggest.level})`,
      detail: 'A small funded group is trading this token together.',
    });
  }

  if (timeClusters.length) {
    const tightest = timeClusters.reduce((a, b) => (a.spanBlocks <= b.spanBlocks ? a : b));
    flags.push({
      id: 'timing-cluster',
      severity: 'high',
      label: `${tightest.size} wallets funded within ${tightest.spanBlocks} blocks`,
      detail: 'Scripted, near-simultaneous funding of multiple trading wallets.',
    });
  }

  if (snipers >= 3) {
    flags.push({
      id: 'snipers',
      severity: 'medium',
      label: `${snipers} wallets entered within ${SNIPER_BLOCK_WINDOW} blocks of the mint`,
      detail: 'Early entries this close to launch are usually automated.',
    });
  }

  if (!supply) {
    flags.push({
      id: 'no-mint',
      severity: 'low',
      label: 'No mint transfer indexed',
      detail: 'Supply share percentages are unavailable without an observed mint.',
    });
  }

  const score = riskScore(flags);
  return { flags, score, band: riskBand(score) };
}

export async function analyzeToken(rpc, contract) {
  const token = lower(contract);

  const [metaRaw, transferPage, blockHex] = await Promise.all([
    rpc.soft('alchemy_getTokenMetadata', [token]),
    assetTransfers(rpc, { category: ['erc20'], contractAddresses: [token] }, { maxPages: 6, cap: 6000 }),
    rpc.soft('eth_blockNumber', []),
  ]);

  const transfers = transferPage.items.map(normalizeTransfer);
  if (!transfers.length) {
    throw Object.assign(
      new Error('No ERC-20 transfers were found for this contract on Robinhood Chain.'),
      { status: 404 }
    );
  }

  const meta = {
    name: metaRaw?.name || null,
    symbol: metaRaw?.symbol || null,
    decimals: metaRaw?.decimals ?? null,
    logo: metaRaw?.logo || null,
  };

  const { wallets, mint, mintedSupply, burned } = buildLedger(transfers, token);
  const supply = mintedSupply || 0;
  const mintBlock = mint?.block || 0;

  // Deployer / mint attribution.
  let dev = null;
  if (mint) {
    const tx = await rpc.soft('eth_getTransactionByHash', [mint.hash]);
    const creator = lower(tx?.from || '');
    const recipientLedger = wallets.get(mint.to);
    const devHolding = recipientLedger ? Math.max(0, recipientLedger.balance) : 0;
    const devOut = recipientLedger ? recipientLedger.outflow : 0;
    // Everything the recipient ever received, not just the first mint. Tokens
    // that mint repeatedly (a wrapped-asset contract, say) would otherwise
    // report a sell-through far above 100%.
    const devReceived = recipientLedger ? recipientLedger.inflow : 0;
    const soldShare = pct(devOut, devReceived);
    dev = {
      mintRecipient: mint.to,
      firstMintAmount: round(mint.value, 6),
      mintedTotal: round(supply, 6),
      mintBlock,
      mintTs: mint.ts,
      txHash: mint.hash,
      creator: creator || null,
      devReceived: round(devReceived, 6),
      devHolding: round(devHolding, 6),
      devHoldingShare: pct(devHolding, supply),
      devSold: round(devOut, 6),
      devSoldShare: soldShare === null ? null : round(Math.min(100, soldShare), 3),
      mintCount: transfers.filter((t) => t.from === ZERO).length,
    };
  }

  const positive = [...wallets.values()].filter((w) => w.balance > 0.000000001);
  const ranked = positive.sort((a, b) => b.balance - a.balance);

  const holders = ranked.slice(0, MAX_HOLDERS).map((wallet, index) => {
    const tags = [];
    if (wallet.address === dev?.mintRecipient) tags.push('deployer');
    if (wallet.address === dev?.creator) tags.push('creator');
    if (isBurn(wallet.address)) tags.push('burn');
    if (mintBlock && wallet.firstBlock && wallet.firstBlock - mintBlock <= SNIPER_BLOCK_WINDOW) {
      tags.push('early');
    }
    if (wallet.outCount === 0 && wallet.inCount > 0) tags.push('diamond');
    if (wallet.balance > 0 && wallet.outflow > wallet.inflow * 0.9) tags.push('distributor');
    return {
      rank: index + 1,
      address: wallet.address,
      balance: round(wallet.balance, 6),
      share: pct(wallet.balance, supply),
      inflow: round(wallet.inflow, 6),
      outflow: round(wallet.outflow, 6),
      txCount: wallet.inCount + wallet.outCount,
      inCount: wallet.inCount,
      outCount: wallet.outCount,
      counterparties: wallet.counterparties.size,
      firstBlock: Number.isFinite(wallet.firstBlock) ? wallet.firstBlock : null,
      lastBlock: wallet.lastBlock || null,
      firstTs: wallet.firstTs,
      lastTs: wallet.lastTs,
      blocksSinceMint:
        mintBlock && Number.isFinite(wallet.firstBlock) ? wallet.firstBlock - mintBlock : null,
      tags,
    };
  });

  // Trader candidates: real participants, excluding the token itself and the deployer path.
  const candidates = [...wallets.values()]
    .filter(
      (wallet) =>
        wallet.inflow > 0 &&
        wallet.address !== token &&
        wallet.address !== dev?.mintRecipient &&
        wallet.address !== dev?.creator &&
        !isBurn(wallet.address)
    )
    .sort((a, b) => b.inflow + b.outflow - (a.inflow + a.outflow))
    .slice(0, MAX_TRADERS);

  const traders = await pool(candidates, 6, async (wallet) => {
    const [funding, spend] = await Promise.all([
      firstFunding(rpc, wallet.address),
      rpc.deadline.expired(12000)
        ? Promise.resolve({ nativeSpent: 0, verifiedTxs: 0, sampledTxs: 0 })
        : verifiedNativeSpend(rpc, wallet.address, wallet.received),
    ]);
    const held = Math.max(0, wallet.balance);
    const soldShare = wallet.inflow > 0 ? (wallet.outflow / wallet.inflow) * 100 : null;
    return {
      address: wallet.address,
      tokensIn: round(wallet.inflow, 6),
      tokensOut: round(wallet.outflow, 6),
      remaining: round(held, 6),
      supplyShare: pct(held, supply),
      soldShare: soldShare === null ? null : round(Math.min(100, soldShare), 2),
      txCount: wallet.inCount + wallet.outCount,
      counterparties: wallet.counterparties.size,
      firstBlock: Number.isFinite(wallet.firstBlock) ? wallet.firstBlock : null,
      lastBlock: wallet.lastBlock || null,
      firstTs: wallet.firstTs,
      blocksSinceMint:
        mintBlock && Number.isFinite(wallet.firstBlock) ? wallet.firstBlock - mintBlock : null,
      sniper:
        !!mintBlock &&
        Number.isFinite(wallet.firstBlock) &&
        wallet.firstBlock - mintBlock <= SNIPER_BLOCK_WINDOW,
      nativeSpent: spend.nativeSpent,
      nativeVerifiedTxs: spend.verifiedTxs,
      nativeSampledTxs: spend.sampledTxs,
      funding: funding
        ? {
            from: funding.from,
            value: round(funding.value, 8),
            block: funding.block,
            hash: funding.hash,
            ts: funding.ts,
          }
        : null,
      clusters: [],
      timeCluster: null,
      // USD-denominated fields stay null until a verifiable quote source exists.
      investedUsd: null,
      currentValueUsd: null,
      pnlUsd: null,
      pnlPct: null,
    };
  });

  // Depth-2: dedupe funders so shared sources cost one lookup, not one per trader.
  const funders = [...new Set(traders.map((t) => t.funding?.from).filter(Boolean))];
  const parents = await pool(funders, 6, async (funder) => {
    if (rpc.deadline.expired(8000)) return [funder, null];
    const parent = await firstFunding(rpc, funder);
    return [
      funder,
      parent
        ? { from: parent.from, value: round(parent.value, 8), block: parent.block, hash: parent.hash }
        : null,
    ];
  });
  const parentMap = new Map(parents);
  for (const trader of traders) {
    trader.depth2 = trader.funding?.from ? parentMap.get(trader.funding.from) || null : null;
  }

  const clusters = buildClusters(traders);
  const timeClusters = buildTimeClusters(traders, clusters);
  traders.sort(
    (a, b) =>
      b.nativeSpent - a.nativeSpent ||
      (b.clusters?.length || 0) - (a.clusters?.length || 0) ||
      b.tokensIn - a.tokensIn
  );

  const shares = holders.map((h) => h.share || 0);
  const top10Share = shares.slice(0, 10).reduce((sum, share) => sum + share, 0);
  const top50Share = shares.slice(0, 50).reduce((sum, share) => sum + share, 0);
  const uniqueWallets = wallets.size;
  const snipers = traders.filter((t) => t.sniper).length;

  const stats = {
    transferCount: transfers.length,
    truncated: transferPage.truncated,
    uniqueWallets,
    holderCount: positive.length,
    top10Share: supply ? round(Math.min(100, top10Share), 3) : null,
    top50Share: supply ? round(Math.min(100, top50Share), 3) : null,
    hhi: hhi(shares),
    gini: gini(ranked.map((w) => w.balance)),
    burned: round(burned, 6),
    burnedShare: pct(burned, supply),
    snipers,
    clusteredWallets: new Set(clusters.flatMap((c) => c.wallets)).size,
    chainHead: blockHex ? hexToNumber(blockHex) : null,
  };

  const bubblemap = buildBubblemap({ holders, traders, clusters, transfers, dev, supply });

  const timeline = histogram(
    transfers.map((t) => ({
      block: t.block,
      value: t.value,
      direction: 'in',
      wallet: t.to,
    })),
    48
  );

  return {
    mode: 'ca',
    address: token,
    scannedAt: Date.now(),
    meta,
    supply: {
      minted: round(supply, 6),
      burned: round(burned, 6),
      circulating: round(Math.max(0, supply - burned), 6),
      mintBlock: mintBlock || null,
    },
    stats,
    dev,
    holders,
    traders,
    clusters,
    timeClusters,
    bubblemap,
    timeline,
    transfers: transfers
      .slice(-500)
      .reverse()
      .map((t) => ({ ...t, value: round(t.value, 8), share: pct(t.value, supply) })),
    risk: buildRisk({ stats, dev, clusters, timeClusters, snipers, supply }),
    rpcCalls: rpc.calls,
  };
}
