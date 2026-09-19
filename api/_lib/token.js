/**
 * Contract mode: index every indexed ERC-20 transfer for a token, then derive
 * holders, traders, funding clusters and the bubblemap graph from that ledger.
 */

import { assetTransfers, pool } from './rpc.js';
import { resolvePrices } from './prices.js';
import {
  classifyLegs,
  fetchWalletLegs,
  rollup,
  supportsInternalTransfers,
  valueTrader,
} from './trades.js';
import {
  ZERO,
  gini,
  hhi,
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

const MAX_TRADERS = 30;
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
        inHashes: new Set(),
        outHashes: new Set(),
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
      if (entry.inHashes.size < 400) entry.inHashes.add(t.hash);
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
      if (entry.outHashes.size < 400) entry.outHashes.add(t.hash);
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

  // The same wallet set often surfaces at both depths - one funder, and that
  // funder's own funder. Reporting both would double-count the group, so merge
  // identical membership and keep the shallower (more direct) source as primary.
  const candidates = [...groups.values()]
    .filter((group) => group.wallets.size > 1)
    .map((group) => ({ ...group, wallets: [...group.wallets] }))
    .sort(
      (a, b) =>
        b.wallets.length - a.wallets.length || (a.level === 'L1' ? -1 : 1) - (b.level === 'L1' ? -1 : 1)
    );

  const merged = new Map();
  for (const group of candidates) {
    const key = [...group.wallets].sort().join(',');
    const existing = merged.get(key);
    if (existing) {
      existing.alsoSources.push({ level: group.level, source: group.source });
      continue;
    }
    merged.set(key, { ...group, alsoSources: [] });
  }

  const clusters = [...merged.values()].map((group, index) => ({
    id: `C${index + 1}`,
    level: group.level,
    source: group.source,
    alsoSources: group.alsoSources,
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

/**
 * Cumulative PNL by funding cluster, by funding source, and by exit wallet.
 *
 * A cluster's PNL is the sum of its members'. A funding source's is the sum of
 * every wallet it financed - including sources that funded only one wallet, so
 * a single large backer is not hidden. An exit wallet did not necessarily trade
 * itself, so it carries the USD it received plus the PNL of the wallets that
 * paid it, labelled as attributed rather than earned.
 */
function buildPnlRollups(traders, clusters, nativeUsd) {
  const byAddress = new Map(traders.map((t) => [t.address, t]));

  const clusterPnl = clusters
    .map((cluster) => {
      const members = cluster.wallets.map((w) => byAddress.get(w)).filter(Boolean);
      return {
        id: cluster.id,
        level: cluster.level,
        source: cluster.source,
        size: cluster.size,
        colorIndex: cluster.colorIndex,
        wallets: cluster.wallets,
        ...rollup(members),
      };
    })
    .sort((a, b) => Math.abs(b.pnlUsd || 0) - Math.abs(a.pnlUsd || 0));

  const funderGroups = new Map();
  for (const trader of traders) {
    const source = trader.funding?.from;
    if (!source) continue;
    if (!funderGroups.has(source)) funderGroups.set(source, []);
    funderGroups.get(source).push(trader);
  }

  const funderPnl = [...funderGroups.entries()]
    .map(([address, members]) => ({
      address,
      wallets: members.map((m) => m.address),
      fundedUsd:
        nativeUsd === null
          ? null
          : round(members.reduce((sum, m) => sum + (m.funding?.value || 0), 0) * nativeUsd, 2),
      fundedNative: round(
        members.reduce((sum, m) => sum + (m.funding?.value || 0), 0),
        8
      ),
      clusterIds: [...new Set(members.flatMap((m) => (m.clusters || []).map((c) => c.id)))],
      ...rollup(members),
    }))
    .sort((a, b) => Math.abs(b.pnlUsd || 0) - Math.abs(a.pnlUsd || 0));

  const exitGroups = new Map();
  for (const trader of traders) {
    for (const exit of trader.exits || []) {
      const entry = exitGroups.get(exit.address) || {
        address: exit.address,
        receivedUsd: 0,
        priced: 0,
        txCount: 0,
        lastBlock: 0,
        from: [],
      };
      if (exit.usd !== null) {
        entry.receivedUsd += exit.usd;
        entry.priced++;
      }
      entry.txCount += exit.txCount;
      entry.lastBlock = Math.max(entry.lastBlock, exit.lastBlock);
      entry.from.push(trader);
      exitGroups.set(exit.address, entry);
    }
  }

  const exitPnl = [...exitGroups.values()]
    .map((entry) => {
      const feeders = entry.from;
      const totals = rollup(feeders);
      return {
        address: entry.address,
        receivedUsd: entry.priced ? round(entry.receivedUsd, 2) : null,
        txCount: entry.txCount,
        lastBlock: entry.lastBlock || null,
        sourceWallets: feeders.map((t) => t.address),
        sourceCount: feeders.length,
        // The exit wallet did not trade; this is the PNL of the wallets paying it.
        attributedPnlUsd: totals.pnlUsd,
        attributedInvestedUsd: totals.investedUsd,
      };
    })
    .sort((a, b) => (b.receivedUsd || 0) - (a.receivedUsd || 0))
    .slice(0, 60);

  return { clusterPnl, funderPnl, exitPnl, overall: rollup(traders) };
}

/**
 * Start-to-end fund-flow graph for the top traders.
 *
 * Four ordered lanes - origin source, direct funder, trader, exit wallet - so
 * one screen reads left to right as "where the money came from, who traded it,
 * where it went". Links carry USD so the picture is quantitative, not just
 * topological.
 */
function buildFlowGraph({ traders, clusters, nativeUsd, tokenSymbol, limit = 14, exitLimit = 12 }) {
  const top = traders.slice(0, limit);

  // Keep only the largest exits overall. The flow graph is for reading the
  // shape of the movement in one view; the PNL tab carries every exit wallet.
  const exitTotals = new Map();
  for (const trader of top) {
    for (const exit of trader.exits || []) {
      exitTotals.set(exit.address, (exitTotals.get(exit.address) || 0) + (exit.usd || 0));
    }
  }
  const keptExits = new Set(
    [...exitTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, exitLimit)
      .map(([address]) => address)
  );
  const hiddenExits = exitTotals.size - keptExits.size;
  const nodes = new Map();
  const links = [];

  const clusterOf = new Map();
  for (const cluster of clusters) {
    for (const wallet of cluster.wallets) {
      if (!clusterOf.has(wallet)) clusterOf.set(wallet, cluster);
    }
  }

  const addNode = (id, lane, extra = {}) => {
    if (!id) return null;
    const existing = nodes.get(id);
    if (existing) {
      // A wallet can be both a funder and a trader; keep the earliest lane.
      existing.lane = Math.min(existing.lane, lane);
      Object.assign(existing, { ...extra, lane: existing.lane });
      return existing;
    }
    const node = { id, lane, ...extra };
    nodes.set(id, node);
    return node;
  };

  const nativeUsdOf = (value) => (nativeUsd === null || !value ? null : round(value * nativeUsd, 2));

  for (const trader of top) {
    const cluster = clusterOf.get(trader.address) || null;

    addNode(trader.address, 2, {
      kind: 'trader',
      label: cluster ? cluster.id : 'TRADER',
      cluster: cluster?.id || null,
      clusterColor: cluster?.colorIndex ?? null,
      investedUsd: trader.investedUsd,
      realizedUsd: trader.realizedUsd,
      currentValueUsd: trader.currentValueUsd,
      pnlUsd: trader.pnlUsd,
      pnlPct: trader.pnlPct,
      tokensIn: trader.tokensIn,
      tokensOut: trader.tokensOut,
      remaining: trader.remaining,
      withdrawnUsd: trader.withdrawnUsd,
      sniper: trader.sniper,
      timeCluster: trader.timeCluster,
      symbol: tokenSymbol,
    });

    const funder = trader.funding?.from || null;
    const origin = trader.depth2?.from || null;

    if (funder) {
      addNode(funder, 1, {
        kind: 'funder',
        label: 'FUNDER',
        cluster: cluster?.id || null,
        clusterColor: cluster?.colorIndex ?? null,
      });
      links.push({
        source: funder,
        target: trader.address,
        kind: 'funding',
        native: trader.funding.value,
        usd: nativeUsdOf(trader.funding.value),
        block: trader.funding.block,
      });
    }

    if (origin && funder && origin !== funder) {
      addNode(origin, 0, { kind: 'origin', label: 'ORIGIN' });
      links.push({
        source: origin,
        target: funder,
        kind: 'origin',
        native: trader.depth2.value,
        usd: nativeUsdOf(trader.depth2.value),
        block: trader.depth2.block,
      });
    }

    for (const exit of trader.exits || []) {
      if (!keptExits.has(exit.address)) continue;
      addNode(exit.address, 3, { kind: 'exit', label: 'EXIT' });
      links.push({
        source: trader.address,
        target: exit.address,
        kind: 'exit',
        usd: exit.usd,
        txCount: exit.txCount,
        block: exit.lastBlock,
      });
    }
  }

  // Roll up USD onto exit and funder nodes so each lane totals correctly.
  for (const node of nodes.values()) {
    if (node.kind === 'exit') {
      const incoming = links.filter((l) => l.target === node.id);
      const priced = incoming.filter((l) => l.usd !== null);
      node.receivedUsd = priced.length ? round(priced.reduce((s, l) => s + l.usd, 0), 2) : null;
      node.sourceCount = new Set(incoming.map((l) => l.source)).size;
      const payers = top.filter((t) => (t.exits || []).some((e) => e.address === node.id));
      const totals = rollup(payers);
      node.attributedPnlUsd = totals.pnlUsd;
      node.tokensOut = totals.tokensOut;
    }
    if (node.kind === 'funder' || node.kind === 'origin') {
      const outgoing = links.filter((l) => l.source === node.id);
      const priced = outgoing.filter((l) => l.usd !== null);
      node.fundedUsd = priced.length ? round(priced.reduce((s, l) => s + l.usd, 0), 2) : null;
      node.fundedCount = new Set(outgoing.map((l) => l.target)).size;
      const funded = top.filter((t) => t.funding?.from === node.id || t.depth2?.from === node.id);
      const totals = rollup(funded);
      node.attributedPnlUsd = totals.pnlUsd;
      node.tokensIn = totals.tokensIn;
      node.tokensOut = totals.tokensOut;
      node.withdrawnUsd = totals.withdrawnUsd;
      node.cluster = clusterOf.get(funded[0]?.address)?.id || null;
    }
  }

  // Dedupe links that repeat across traders sharing a funder.
  const merged = new Map();
  for (const link of links) {
    const key = `${link.source}>${link.target}>${link.kind}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...link });
      continue;
    }
    existing.usd = existing.usd === null && link.usd === null ? null : (existing.usd || 0) + (link.usd || 0);
    existing.native = (existing.native || 0) + (link.native || 0);
    existing.txCount = (existing.txCount || 0) + (link.txCount || 0);
  }

  return {
    nodes: [...nodes.values()],
    links: [...merged.values()].map((l) => ({
      ...l,
      usd: l.usd === null ? null : round(l.usd, 2),
      native: l.native ? round(l.native, 8) : null,
    })),
    lanes: ['Origin source', 'Direct funder', 'Trader', 'Exit wallet'],
    tradersShown: top.length,
    tradersTotal: traders.length,
    hiddenExits: Math.max(0, hiddenExits),
  };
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

function buildRisk({ stats, dev, clusters, timeClusters, snipers, supply, pnl }) {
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

  const topCluster = pnl?.clusterPnl?.[0];
  if (topCluster && topCluster.pnlUsd !== null && topCluster.pnlUsd > 0 && topCluster.size >= 3) {
    flags.push({
      id: 'cluster-profit',
      severity: 'high',
      label: `Cluster ${topCluster.id} is up $${Math.round(topCluster.pnlUsd).toLocaleString()} across ${topCluster.size} wallets`,
      detail: 'A coordinated group of wallets is profitable on this token as a bloc.',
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

  // One probe, not one failure per wallet.
  const internalSupported = await supportsInternalTransfers(rpc);

  // Pull each candidate's funding source and its full transfer legs in one pass.
  const traders = await pool(candidates, 6, async (wallet) => {
    const [funding, legs] = await Promise.all([
      firstFunding(rpc, wallet.address),
      rpc.deadline.expired(14000)
        ? Promise.resolve({ sent: [], received: [] })
        : fetchWalletLegs(rpc, wallet.address, { internal: internalSupported }),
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
      _legs: legs,
      _ledger: wallet,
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

  // ---- Pricing and PNL -------------------------------------------------
  //
  // Classify every trader's legs first so we know which assets need a quote,
  // then price them all in one batched call, then value the legs.

  const classified = new Map();
  const assetsToPrice = new Set([token]);

  for (const trader of traders) {
    const legs = classifyLegs({
      sent: trader._legs.sent,
      received: trader._legs.received,
      inHashes: trader._ledger.inHashes,
      outHashes: trader._ledger.outHashes,
      token,
      wallet: trader.address,
      pools: new Set(),
      sinceBlock: trader.firstBlock || 0,
    });
    classified.set(trader.address, legs);
    for (const asset of legs.assets) if (asset) assetsToPrice.add(asset);
  }

  const pricing = await resolvePrices([...assetsToPrice], rpc.deadline, rpc.chain);
  const tokenPrice = pricing.prices.get(token) || null;
  const tokenUsd = tokenPrice?.usd ?? null;

  // Re-classify now that pool addresses are known, so a swap counterparty is
  // never mistaken for a wallet the trader withdrew to.
  for (const trader of traders) {
    const legs = classifyLegs({
      sent: trader._legs.sent,
      received: trader._legs.received,
      inHashes: trader._ledger.inHashes,
      outHashes: trader._ledger.outHashes,
      token,
      wallet: trader.address,
      pools: pricing.pools,
      sinceBlock: trader.firstBlock || 0,
    });
    Object.assign(
      trader,
      valueTrader({
        legs,
        remaining: trader.remaining,
        tokensOut: trader.tokensOut,
        tokenUsd,
        prices: pricing.prices,
        nativeUsd: pricing.nativeUsd,
      })
    );
    delete trader._legs;
    delete trader._ledger;
  }

  // Biggest capital deployed first, then the wallets that look coordinated.
  traders.sort(
    (a, b) =>
      (b.investedUsd || 0) - (a.investedUsd || 0) ||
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

  // ---- Separate real exit wallets from market infrastructure ------------
  //
  // DexScreener returns a Uniswap v4 pool *id* rather than an address, so the
  // pool manager is invisible to the price-side filter and would otherwise be
  // counted as the biggest "exit wallet" on the token - turning swap inflow
  // into a headline extraction figure. Contracts are not wallets anyone
  // extracts value to, so ask the chain which destinations have code.
  const exitAddresses = [
    ...new Set(traders.flatMap((trader) => (trader.exits || []).map((exit) => exit.address))),
  ].slice(0, 60);

  const codes = await pool(exitAddresses, 8, async (address) => {
    if (rpc.deadline.expired(5000)) return [address, null];
    const code = await rpc.soft('eth_getCode', [address, 'latest']);
    return [address, code];
  });
  const contracts = new Set(
    codes.filter(([, code]) => typeof code === 'string' && code.length > 2).map(([address]) => address)
  );

  for (const trader of traders) {
    const all = trader.exits || [];
    trader.exits = all.filter((exit) => !contracts.has(exit.address));
    // Value routed through contracts (swaps, bridges) is movement, not a
    // withdrawal to somebody's wallet - keep it, but keep it separate.
    trader.routedUsd =
      all
        .filter((exit) => contracts.has(exit.address))
        .reduce((sum, exit) => sum + (exit.usd || 0), 0) || null;
    trader.withdrawnUsd = trader.exits.reduce((sum, exit) => sum + (exit.usd || 0), 0) || null;
  }

  const pnl = buildPnlRollups(traders, clusters, pricing.nativeUsd);
  const flow = buildFlowGraph({
    traders,
    clusters,
    nativeUsd: pricing.nativeUsd,
    tokenSymbol: meta.symbol || 'TOKEN',
  });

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
    chain: rpc.chain.id,
    family: 'evm',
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
    flow,
    pnl,
    pricing: {
      source: pricing.source,
      asOf: pricing.asOf,
      chain: pricing.chain,
      nativeSymbol: pricing.nativeSymbol,
      nativeUsd: pricing.nativeUsd,
      internalTransfers: internalSupported,
      contractDestinations: contracts.size,
      tokenUsd,
      tokenLiquidityUsd: tokenPrice?.liquidityUsd ?? null,
      tokenDex: tokenPrice?.dex ?? null,
      tokenPriceChange24h: tokenPrice?.priceChange24h ?? null,
      tokenVolume24h: tokenPrice?.volume24h ?? null,
      tokenFdv: tokenPrice?.fdv ?? null,
      pricedAssets: pricing.prices.size,
    },
    timeline,
    transfers: transfers
      .slice(-500)
      .reverse()
      .map((t) => ({ ...t, value: round(t.value, 8), share: pct(t.value, supply) })),
    risk: buildRisk({ stats, dev, clusters, timeClusters, snipers, supply, pnl }),
    rpcCalls: rpc.calls,
  };
}
