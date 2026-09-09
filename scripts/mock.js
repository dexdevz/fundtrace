/**
 * Deterministic synthetic scan results.
 *
 * Used by `node scripts/dev-server.js --mock` so the UI can be developed and
 * reviewed without an API key or Alchemy credits. The shapes here mirror the
 * real analyzers exactly - if one changes, change the other.
 */

const HEX = '0123456789abcdef';

/** Seeded PRNG so a given address always produces the same fixture. */
function rng(seed) {
  let value = 0;
  for (let i = 0; i < seed.length; i++) value = (value * 31 + seed.charCodeAt(i)) >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

function address(random) {
  let out = '0x';
  for (let i = 0; i < 40; i++) out += HEX[Math.floor(random() * 16)];
  return out;
}

function hash(random) {
  let out = '0x';
  for (let i = 0; i < 64; i++) out += HEX[Math.floor(random() * 16)];
  return out;
}

export function mockHealth() {
  return {
    ok: true,
    configured: true,
    blockHeight: 8_412_337,
    chainId: 42161,
    latencyMs: 42,
    rpcHost: 'robinhood-mainnet.g.alchemy.com',
    explorer: 'https://robinhoodchain.blockscout.com',
  };
}

export function mockAnalyze({ mode, address: target }) {
  if (!/^0x[a-fA-F0-9]{40}$/.test(target || '')) return { error: 'Invalid EVM address' };
  return mode === 'ca' ? mockToken(target) : mockWallet(target);
}

function timeline(random, buckets = 40, startBlock = 8_000_000) {
  const out = [];
  for (let i = 0; i < buckets; i++) {
    const block = startBlock + i * 260;
    out.push({
      block,
      blockEnd: block + 259,
      inValue: Number((random() ** 2.2 * 42).toFixed(4)),
      outValue: Number((random() ** 2.6 * 30).toFixed(4)),
      count: Math.floor(random() * 55),
      wallets: Math.floor(random() * 22),
    });
  }
  return out;
}

function mockWallet(target) {
  const random = rng(target);
  const chainAddrs = [address(random), address(random), address(random)];

  const chain = chainAddrs.map((funder, index) => ({
    depth: index + 1,
    wallet: index === 0 ? target : chainAddrs[index - 1],
    funder,
    value: Number((0.6 + random() * 4).toFixed(6)),
    asset: 'ETH',
    block: 8_010_000 + index * 1731,
    hash: hash(random),
    ts: Date.now() - (index + 1) * 86_400_000 * 6,
  }));

  const siblings = Array.from({ length: 7 }, () => ({
    address: address(random),
    value: Number((0.2 + random() * 2.4).toFixed(6)),
    txCount: 1 + Math.floor(random() * 4),
    firstBlock: 8_010_020 + Math.floor(random() * 90),
    firstTs: Date.now() - 86_400_000 * 5,
  }));

  const counterparties = Array.from({ length: 18 }, () => {
    const inValue = Number((random() * 22).toFixed(6));
    const outValue = Number((random() * 18).toFixed(6));
    return {
      address: address(random),
      inValue,
      outValue,
      net: Number((inValue - outValue).toFixed(6)),
      volume: Number((inValue + outValue).toFixed(6)),
      inCount: Math.floor(random() * 9),
      outCount: Math.floor(random() * 7),
      txCount: Math.floor(random() * 14) + 1,
      firstBlock: 8_020_000 + Math.floor(random() * 40_000),
      lastBlock: 8_090_000 + Math.floor(random() * 40_000),
      firstTs: Date.now() - 86_400_000 * 20,
      lastTs: Date.now() - 86_400_000 * 2,
      assets: ['ETH'],
      direction: random() > 0.6 ? 'both' : random() > 0.5 ? 'in' : 'out',
    };
  }).sort((a, b) => b.volume - a.volume);

  const transfers = Array.from({ length: 120 }, () => {
    const inbound = random() > 0.5;
    return {
      from: inbound ? address(random) : target,
      to: inbound ? target : address(random),
      value: Number((random() * 9).toFixed(6)),
      asset: random() > 0.7 ? 'HOOD' : 'ETH',
      category: random() > 0.7 ? 'erc20' : 'external',
      contract: random() > 0.7 ? address(random) : '',
      block: 8_020_000 + Math.floor(random() * 120_000),
      hash: hash(random),
      ts: Date.now() - Math.floor(random() * 86_400_000 * 40),
      direction: inbound ? 'in' : 'out',
    };
  }).sort((a, b) => a.block - b.block);

  const tokens = Array.from({ length: 6 }, () => {
    const inValue = Number((random() * 900_000).toFixed(2));
    const outValue = Number((random() * 600_000).toFixed(2));
    return {
      contract: address(random),
      symbol: ['HOOD', 'PEPE', 'WIF', 'BONK', 'MOG', 'TURBO'][Math.floor(random() * 6)],
      inValue,
      outValue,
      balance: Number((inValue - outValue).toFixed(2)),
      txCount: Math.floor(random() * 40) + 1,
      counterparties: Math.floor(random() * 12) + 1,
      firstBlock: 8_030_000 + Math.floor(random() * 60_000),
      lastBlock: 8_110_000 + Math.floor(random() * 30_000),
    };
  });

  const nodes = [
    { id: target, kind: 'target', label: 'TARGET', depth: 0, value: 42 },
    ...chain.map((hop) => ({
      id: hop.funder,
      kind: hop.depth === 1 ? 'l1' : hop.depth === 2 ? 'l2' : 'origin',
      label: `L${hop.depth}`,
      depth: hop.depth,
      value: hop.value,
    })),
    ...siblings.map((s) => ({ id: s.address, kind: 'sibling', label: 'SIBLING', depth: 2, value: s.value })),
    ...counterparties.slice(0, 12).map((c) => ({
      id: c.address,
      kind: c.direction === 'out' ? 'outflow' : 'inflow',
      label: c.direction.toUpperCase(),
      depth: 1,
      value: c.volume,
    })),
  ];

  const links = [
    ...chain.map((hop) => ({ source: hop.funder, target: hop.wallet, value: hop.value, kind: 'funding' })),
    ...siblings.map((s) => ({ source: chain[0].funder, target: s.address, value: s.value, kind: 'sibling' })),
    ...counterparties.slice(0, 12).map((c) => ({
      source: c.direction === 'out' ? target : c.address,
      target: c.direction === 'out' ? c.address : target,
      value: c.volume,
      kind: c.direction === 'out' ? 'outflow' : 'inflow',
    })),
  ];

  return {
    mode: 'wallet',
    address: target,
    scannedAt: Date.now(),
    truncated: false,
    summary: {
      nativeBalance: 12.482913,
      inValue: 184.2213,
      outValue: 171.7391,
      netFlow: 12.4822,
      txCount: transfers.length,
      nativeTxCount: 84,
      tokenTxCount: 36,
      inboundCount: 41,
      outboundCount: 43,
      counterpartyCount: counterparties.length,
      tokenCount: tokens.length,
      firstBlock: 8_010_000,
      lastBlock: 8_140_221,
      firstTs: Date.now() - 86_400_000 * 42,
      lastTs: Date.now() - 86_400_000,
      chainHead: 8_412_337,
      counterpartyConcentration: 0.612,
    },
    funding: {
      chain,
      origin: chain[chain.length - 1].funder,
      depthReached: chain.length,
      terminated: 'source-exhausted',
      l1Source: chain[0].funder,
      l2Source: chain[1].funder,
      firstFunding: {
        from: chain[0].funder,
        value: chain[0].value,
        asset: 'ETH',
        block: chain[0].block,
        hash: chain[0].hash,
        ts: chain[0].ts,
      },
    },
    siblings: { l1: siblings, l2: siblings.slice(0, 3), tightWindow: 84 },
    counterparties,
    tokens,
    transfers,
    timeline: timeline(random),
    graph: { nodes, links },
    risk: {
      score: 56,
      band: 'medium',
      flags: [
        {
          id: 'sibling-cluster',
          severity: 'high',
          label: '7 wallets share the direct funder',
          detail: 'A single source spraying many wallets is the standard bundling/sybil pattern.',
        },
        {
          id: 'deep-chain',
          severity: 'medium',
          label: 'Funding hops through 3 wallets',
          detail: 'Multi-hop funding is a common way to obscure the original source of capital.',
        },
      ],
    },
    explorer: 'https://robinhoodchain.blockscout.com',
    elapsedMs: 3120,
    rpcCalls: 84,
  };
}

function mockToken(target) {
  const random = rng(target);
  const supply = 1_000_000_000;
  const devAddr = address(random);
  const creator = address(random);

  const holders = Array.from({ length: 60 }, (_, index) => {
    const balance = Math.round((supply * 0.32) / (index + 1.6) ** 1.35);
    const inflow = Math.round(balance * (1 + random()));
    return {
      rank: index + 1,
      address: index === 0 ? devAddr : address(random),
      balance,
      share: Number(((balance / supply) * 100).toFixed(4)),
      inflow,
      outflow: inflow - balance,
      txCount: Math.floor(random() * 40) + 1,
      inCount: Math.floor(random() * 20) + 1,
      outCount: Math.floor(random() * 12),
      counterparties: Math.floor(random() * 15) + 1,
      firstBlock: 8_100_000 + Math.floor(random() * 900),
      lastBlock: 8_140_000 + Math.floor(random() * 900),
      firstTs: Date.now() - 86_400_000 * 12,
      lastTs: Date.now() - Math.floor(random() * 86_400_000 * 8),
      blocksSinceMint: Math.floor(random() * 400),
      tags: index === 0 ? ['deployer'] : random() > 0.75 ? ['early'] : random() > 0.85 ? ['diamond'] : [],
    };
  });

  const clusterSources = [address(random), address(random), address(random), address(random)];
  const traders = holders.slice(1, 31).map((holder, index) => {
    const source = clusterSources[index % (index < 14 ? 3 : 4)];
    return {
      address: holder.address,
      tokensIn: holder.inflow,
      tokensOut: holder.outflow,
      remaining: holder.balance,
      supplyShare: holder.share,
      soldShare: Number(((holder.outflow / Math.max(1, holder.inflow)) * 100).toFixed(2)),
      txCount: holder.txCount,
      counterparties: holder.counterparties,
      firstBlock: holder.firstBlock,
      lastBlock: holder.lastBlock,
      firstTs: holder.firstTs,
      blocksSinceMint: holder.blocksSinceMint,
      sniper: holder.blocksSinceMint < 25,
      nativeSpent: Number((random() * 6).toFixed(6)),
      nativeVerifiedTxs: 1 + Math.floor(random() * 3),
      nativeSampledTxs: 4,
      funding: { from: source, value: Number((random() * 3).toFixed(6)), block: 8_099_000 + index * 3, hash: hash(random) },
      depth2: { from: clusterSources[0], value: Number((random() * 9).toFixed(6)), block: 8_090_000, hash: hash(random) },
      clusters: [],
      timeCluster: null,
      investedUsd: null,
      currentValueUsd: null,
      pnlUsd: null,
      pnlPct: null,
    };
  });

  const clusters = clusterSources
    .map((source, index) => {
      const wallets = traders.filter((t) => t.funding.from === source).map((t) => t.address);
      return {
        id: `L1-${index + 1}`,
        level: 'L1',
        source,
        wallets,
        size: wallets.length,
        colorIndex: index,
      };
    })
    .filter((cluster) => cluster.size > 1)
    .sort((a, b) => b.size - a.size)
    .map((cluster, index) => ({ ...cluster, id: `L1-${index + 1}`, colorIndex: index }));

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

  const timeClusters = clusters.slice(0, 2).map((cluster, index) => ({
    id: `T${index + 1}`,
    source: cluster.source,
    spanBlocks: 12 + index * 9,
    size: cluster.size,
    startBlock: 8_099_000,
    wallets: cluster.wallets,
  }));
  for (const group of timeClusters) {
    for (const wallet of group.wallets) {
      const trader = traders.find((t) => t.address === wallet);
      if (trader) trader.timeCluster = group.id;
    }
  }

  const clusterByWallet = new Map();
  for (const cluster of clusters) {
    for (const wallet of cluster.wallets) if (!clusterByWallet.has(wallet)) clusterByWallet.set(wallet, cluster);
  }

  const nodes = holders.slice(0, 55).map((holder) => {
    const cluster = clusterByWallet.get(holder.address);
    const trader = traders.find((t) => t.address === holder.address);
    return {
      id: holder.address,
      rank: holder.rank,
      balance: holder.balance,
      share: holder.share,
      inflow: holder.inflow,
      outflow: holder.outflow,
      txCount: holder.txCount,
      firstBlock: holder.firstBlock,
      kind: holder.address === devAddr ? 'dev' : 'holder',
      cluster: cluster?.id || null,
      clusterColor: cluster?.colorIndex ?? null,
      timeCluster: trader?.timeCluster || null,
      sniper: !!trader?.sniper,
      tags: holder.tags,
    };
  });

  const links = [];
  for (let i = 0; i < 150; i++) {
    const a = nodes[Math.floor(random() * nodes.length)];
    const b = nodes[Math.floor(random() * nodes.length)];
    if (!a || !b || a.id === b.id) continue;
    links.push({
      source: a.id,
      target: b.id,
      value: Math.round(random() * supply * 0.004),
      count: 1 + Math.floor(random() * 4),
      lastBlock: 8_120_000,
      share: Number((random() * 0.4).toFixed(4)),
    });
  }

  const transfers = Array.from({ length: 200 }, () => ({
    from: nodes[Math.floor(random() * nodes.length)].id,
    to: nodes[Math.floor(random() * nodes.length)].id,
    value: Math.round(random() * supply * 0.003),
    asset: 'MOCK',
    category: 'erc20',
    contract: target,
    block: 8_100_000 + Math.floor(random() * 45_000),
    hash: hash(random),
    ts: Date.now() - Math.floor(random() * 86_400_000 * 12),
    share: Number((random() * 0.3).toFixed(4)),
  })).sort((a, b) => b.block - a.block);

  return {
    mode: 'ca',
    address: target,
    scannedAt: Date.now(),
    meta: { name: 'Mock Hood Token', symbol: 'MOCK', decimals: 18, logo: null },
    supply: { minted: supply, burned: 12_000_000, circulating: supply - 12_000_000, mintBlock: 8_099_800 },
    stats: {
      transferCount: 4218,
      truncated: true,
      uniqueWallets: 812,
      holderCount: 466,
      top10Share: 61.42,
      top50Share: 88.19,
      hhi: 942.4,
      gini: 0.784,
      burned: 12_000_000,
      burnedShare: 1.2,
      snipers: traders.filter((t) => t.sniper).length,
      clusteredWallets: new Set(clusters.flatMap((c) => c.wallets)).size,
      chainHead: 8_412_337,
    },
    dev: {
      mintRecipient: devAddr,
      firstMintAmount: supply,
      mintedTotal: supply,
      devReceived: supply,
      mintBlock: 8_099_800,
      mintTs: Date.now() - 86_400_000 * 13,
      txHash: hash(random),
      creator,
      devHolding: holders[0].balance,
      devHoldingShare: holders[0].share,
      devSold: supply - holders[0].balance,
      devSoldShare: Number((((supply - holders[0].balance) / supply) * 100).toFixed(3)),
      mintCount: 1,
    },
    holders,
    traders,
    clusters,
    timeClusters,
    bubblemap: { nodes, links },
    timeline: timeline(random, 48, 8_099_000),
    transfers,
    risk: {
      score: 72,
      band: 'high',
      flags: [
        {
          id: 'top10-extreme',
          severity: 'high',
          label: 'Top 10 wallets hold 61.4%',
          detail: 'Ownership is concentrated enough that a handful of wallets control the float.',
        },
        {
          id: 'bundle-cluster',
          severity: 'high',
          label: `${clusters[0]?.size || 0} wallets share one funder (L1)`,
          detail: 'These wallets were all financed from the same address before trading.',
        },
        {
          id: 'snipers',
          severity: 'medium',
          label: 'Wallets entered within 25 blocks of the mint',
          detail: 'Early entries this close to launch are usually automated.',
        },
      ],
    },
    explorer: 'https://robinhoodchain.blockscout.com',
    elapsedMs: 8420,
    rpcCalls: 213,
  };
}
