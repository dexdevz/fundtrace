/**
 * Deterministic synthetic scan results.
 *
 * Used by `node scripts/dev-server.js --mock` so the UI can be developed and
 * reviewed without an API key or Alchemy credits. The shapes here mirror the
 * real analyzers exactly - if one changes, change the other.
 */

import { composeMulti } from '../api/_lib/multi.js';
import { explorerFor, explorerPaths, getChain, publicChains } from '../api/_lib/chains.js';
import { newTraceId } from '../api/_lib/trace.js';

const HEX = '0123456789abcdef';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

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

export function mockHealth(chainId = 'robinhood') {
  const chain = getChain(chainId);
  const svm = chain.family === 'svm';

  // MOCK_DOWN_CHAINS=solana reproduces a chain the key does not serve, which is
  // the failure the real deployment hits first on a newly added chain.
  const down = (process.env.MOCK_DOWN_CHAINS || '').split(',').map((id) => id.trim());
  if (down.includes(chain.id)) {
    return {
      ok: false,
      configured: true,
      code: 'KEY_REJECTED',
      error: `${chain.label} rejected the API key. One key only serves the networks its provider app has enabled - enable ${chain.label} on that app, or set RPC_URL_${chain.id.toUpperCase()} to an endpoint that serves it.`,
      detail: 'The RPC host rejected the request (HTTP 401): Must be authenticated!',
      chain: chain.id,
      chainLabel: chain.label,
      family: chain.family,
      nativeSymbol: chain.nativeSymbol,
      rpcHost: `${chain.slug}.g.alchemy.com`,
      explorer: explorerFor(chain),
      explorerPaths: explorerPaths(chain),
      chains: publicChains(),
      history: { enabled: true },
      latencyMs: 120,
    };
  }

  return {
    ok: true,
    configured: true,
    chain: chain.id,
    chainLabel: chain.label,
    family: chain.family,
    nativeSymbol: chain.nativeSymbol,
    blockHeight: svm ? 296_412_337 : 8_412_337,
    blockLabel: svm ? 'slot' : 'block',
    chainId: svm ? null : 42161,
    latencyMs: 42,
    rpcHost: `${chain.slug}.g.alchemy.com`,
    explorer: explorerFor(chain),
    explorerPaths: explorerPaths(chain),
    chains: publicChains(),
    history: { enabled: true },
  };
}

/**
 * Live-balance fixture. Deliberately mixed: a couple of priced tokens, one with
 * no pool at all, and one wallet holding nothing but the native asset - the
 * three cases the Balances tab has to render differently.
 */
function mockBalances(wallets, chainCfg, random, make) {
  const catalogue = [
    { symbol: 'USDC', decimals: 6, price: 1 },
    { symbol: 'WIF', decimals: 9, price: 2.41 },
    { symbol: 'BONK', decimals: 5, price: 0.000031 },
    { symbol: 'NOPOOL', decimals: 18, price: null },
  ].map((token) => ({ ...token, contract: make() }));

  const nativeUsd = chainCfg.family === 'svm' ? 168.42 : 3120.55;

  const priced = wallets.map((wallet, index) => {
    const native = wallet.summary.nativeBalance ?? 0;
    // Every third wallet holds only the native asset.
    const held = index % 3 === 1 ? [] : catalogue.slice(0, 2 + (index % 3));
    const tokens = held.map((token) => {
      const amount = Number((random() * (token.price === null ? 5_000 : 900 / (token.price || 1))).toFixed(6));
      return {
        contract: token.contract,
        symbol: token.symbol,
        name: token.symbol,
        decimals: token.decimals,
        assumedDecimals: false,
        amount,
        priceUsd: token.price,
        usd: token.price === null ? null : Number((amount * token.price).toFixed(2)),
      };
    });
    const tokenUsd = tokens.reduce((sum, token) => sum + (token.usd || 0), 0);
    const nativeValue = Number((native * nativeUsd).toFixed(2));
    return {
      address: wallet.address,
      native,
      tokens: tokens.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1)),
      tokenCount: tokens.length,
      pricedTokenCount: tokens.filter((token) => token.usd !== null).length,
      nativeUsd: nativeValue,
      tokenUsd: Number(tokenUsd.toFixed(2)),
      totalUsd: Number((nativeValue + tokenUsd).toFixed(2)),
      partial: false,
    };
  });

  const tokenMap = new Map();
  for (const wallet of priced) {
    for (const token of wallet.tokens) {
      const entry = tokenMap.get(token.contract) || {
        contract: token.contract,
        symbol: token.symbol,
        decimals: token.decimals,
        amount: 0,
        usd: 0,
        priced: token.usd !== null,
        holders: [],
      };
      entry.amount += token.amount;
      if (token.usd !== null) entry.usd += token.usd;
      entry.holders.push({ address: wallet.address, amount: token.amount, usd: token.usd });
      tokenMap.set(token.contract, entry);
    }
  }

  return {
    chain: chainCfg.id,
    nativeSymbol: chainCfg.nativeSymbol,
    nativeUsd,
    source: 'dexscreener',
    asOf: Date.now(),
    priced: true,
    truncated: false,
    wallets: priced,
    tokens: [...tokenMap.values()]
      .map((entry) => ({
        ...entry,
        amount: Number(entry.amount.toFixed(6)),
        usd: entry.priced ? Number(entry.usd.toFixed(2)) : null,
        holderCount: entry.holders.length,
      }))
      .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1)),
    totals: {
      walletCount: priced.length,
      native: Number(priced.reduce((sum, w) => sum + (w.native || 0), 0).toFixed(9)),
      nativeUsd: Number(priced.reduce((sum, w) => sum + w.nativeUsd, 0).toFixed(2)),
      tokenUsd: Number(priced.reduce((sum, w) => sum + w.tokenUsd, 0).toFixed(2)),
      totalUsd: Number(priced.reduce((sum, w) => sum + w.totalUsd, 0).toFixed(2)),
      tokenCount: tokenMap.size,
      pricedWallets: priced.length,
    },
  };
}

/**
 * In-memory scan history for `--mock`, so the trace id and the history drawer
 * can be developed without a Postgres. It is deliberately not persistent.
 */
const memory = [];

export function rememberScan(payload) {
  memory.unshift({
    trace_id: payload.traceId,
    mode: payload.mode,
    chain: payload.chain,
    family: payload.family,
    address: payload.mode === 'multi' ? null : payload.address,
    wallet_count: payload.mode === 'multi' ? payload.summary?.walletCount : 1,
    group_count: payload.mode === 'multi' ? payload.summary?.groupCount : null,
    pair_count: payload.mode === 'multi' ? payload.summary?.pairCount : null,
    risk_score: payload.risk?.score ?? null,
    risk_band: payload.risk?.band ?? null,
    truncated: !!payload.truncated,
    created_at: new Date().toISOString(),
    payload,
  });
  memory.length = Math.min(memory.length, 40);
}

export function mockScanList({ chain, address, limit } = {}) {
  return memory
    .filter((row) => (chain ? row.chain === chain : true))
    .filter((row) =>
      address
        ? row.address === address ||
          (row.payload.wallets || []).some((wallet) => wallet.address === address)
        : true
    )
    .slice(0, Math.max(1, Math.min(100, Number(limit) || 20)))
    .map(({ payload, ...summary }) => summary);
}

export function mockScanGet(traceId) {
  const row = memory.find((entry) => entry.trace_id === traceId);
  return row ? { ...row.payload, storedAt: row.created_at } : null;
}

/** Solana fixtures need base58 keys, not hex. */
function solAddress(random) {
  let out = '';
  for (let i = 0; i < 44; i++) out += BASE58[Math.floor(random() * BASE58.length)];
  return out;
}

export function mockAnalyze({ mode, address: target, addresses, chain: chainId = 'robinhood' }) {
  const chain = getChain(chainId);
  const svm = chain.family === 'svm';
  const valid = (value) =>
    svm ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value || '') : /^0x[a-fA-F0-9]{40}$/.test(value || '');
  const normalize = (value) => (svm ? String(value || '').trim() : String(value || '').toLowerCase());

  if (mode === 'ca' && svm) {
    return { error: 'Contract mode reads an ERC-20 ledger, which Solana does not have.' };
  }

  const stamp = (payload) => ({
    ...payload,
    chain: chain.id,
    chainLabel: chain.label,
    family: chain.family,
    nativeSymbol: chain.nativeSymbol,
    traceId: newTraceId(),
    explorer: explorerFor(chain),
    explorerPaths: explorerPaths(chain),
    elapsedMs: payload.elapsedMs || 1500,
  });

  if (mode === 'multi') {
    const list = [...new Set((addresses || []).map(normalize))];
    if (list.length < 2 || list.some((a) => !valid(a))) {
      return { error: `Multi-wallet mode needs at least two valid ${svm ? 'Solana' : 'EVM'} addresses.` };
    }
    return stamp(mockMulti(list, chain));
  }
  if (!valid(normalize(target))) return { error: `Invalid ${svm ? 'Solana' : 'EVM'} address` };
  return stamp(mode === 'ca' ? mockToken(normalize(target)) : mockWallet(normalize(target), chain));
}

/**
 * Multi-wallet fixture. The synthetic wallets are deliberately entangled - a
 * shared funder, one direct transfer and a shared counterparty - and then run
 * through the real relationship builder, so the mock cannot drift from the API.
 */
function mockMulti(list, chain = getChain('robinhood')) {
  const random = rng(list.join(''));
  const make = chain.family === 'svm' ? () => solAddress(random) : () => address(random);
  const sharedFunder = make();
  const deepFunder = make();
  const sharedCounterparty = make();

  const wallets = list.map((self, index) => {
    // Two out of every three wallets come off the same funder and share a
    // counterparty; every third is wired to its own addresses so the fixture
    // carries unlinked wallets too.
    const lone = index % 3 === 2;
    const l1 = lone ? make() : sharedFunder;
    const l2 = lone ? make() : deepFunder;
    const counterparties = [
      {
        address: lone ? make() : sharedCounterparty,
        inValue: Number((random() * 4).toFixed(6)),
        outValue: Number((random() * 3).toFixed(6)),
        volume: Number((random() * 7).toFixed(6)),
        inCount: 1,
        outCount: 2,
        txCount: 3,
        firstBlock: 8_030_000 + index * 40,
        lastBlock: 8_090_000 + index * 40,
        firstTs: Date.now() - 86_400_000 * 12,
        lastTs: Date.now() - 86_400_000 * 2,
        assets: ['ETH'],
      },
      ...Array.from({ length: 4 }, () => ({
        address: make(),
        inValue: Number((random() * 9).toFixed(6)),
        outValue: Number((random() * 6).toFixed(6)),
        volume: Number((random() * 15).toFixed(6)),
        inCount: 2,
        outCount: 1,
        txCount: 3,
        firstBlock: 8_040_000,
        lastBlock: 8_120_000,
        firstTs: Date.now() - 86_400_000 * 9,
        lastTs: Date.now() - 86_400_000,
        assets: ['ETH'],
      })),
    ];

    // Wallet 0 pays wallet 1 directly.
    if (index === 0 && list[1]) {
      counterparties.push({
        address: list[1],
        inValue: 0,
        outValue: 2.5,
        volume: 2.5,
        inCount: 0,
        outCount: 1,
        txCount: 1,
        firstBlock: 8_051_200,
        lastBlock: 8_051_200,
        firstTs: Date.now() - 86_400_000 * 6,
        lastTs: Date.now() - 86_400_000 * 6,
        assets: ['ETH'],
      });
    }
    if (index === 1) {
      counterparties.push({
        address: list[0],
        inValue: 2.5,
        outValue: 0,
        volume: 2.5,
        inCount: 1,
        outCount: 0,
        txCount: 1,
        firstBlock: 8_051_200,
        lastBlock: 8_051_200,
        firstTs: Date.now() - 86_400_000 * 6,
        lastTs: Date.now() - 86_400_000 * 6,
        assets: ['ETH'],
      });
    }

    return {
      address: self,
      partial: false,
      counterparties,
      funders: [
        {
          depth: 1,
          address: l1,
          value: Number((0.5 + random() * 3).toFixed(6)),
          asset: 'ETH',
          block: 8_010_000 + index * 37,
          hash: hash(random),
          ts: Date.now() - 86_400_000 * 30,
        },
        {
          depth: 2,
          address: l2,
          value: Number((4 + random() * 30).toFixed(6)),
          asset: 'ETH',
          block: 8_000_400,
          hash: hash(random),
          ts: Date.now() - 86_400_000 * 45,
        },
      ],
      summary: {
        nativeBalance: Number((random() * 14).toFixed(6)),
        inValue: Number((random() * 120).toFixed(6)),
        outValue: Number((random() * 110).toFixed(6)),
        netFlow: Number((random() * 10 - 5).toFixed(6)),
        txCount: 20 + Math.floor(random() * 90),
        counterpartyCount: counterparties.length,
        firstBlock: 8_010_000 + index * 37,
        lastBlock: 8_130_000,
        // A spread of ages: a set where every wallet is the same age is itself
        // a finding, so the fixture must be able to show both.
        firstTs: Date.now() - 86_400_000 * (index % 3 === 2 ? 420 + index * 9 : 30 + index),
        lastTs: Date.now() - 86_400_000,
        firstTsExact: chain.family !== 'svm',
      },
    };
  });

  return {
    ...composeMulti(wallets, { requested: list.length }),
    balances: mockBalances(wallets, chain, random, make),
    explorer: 'https://robinhoodchain.blockscout.com',
    elapsedMs: 1200 + Math.floor(random() * 2500),
    rpcCalls: list.length * 6,
    rpcErrors: 0,
  };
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

function mockWallet(target, chainCfg = getChain('robinhood')) {
  const random = rng(target);
  const make = chainCfg.family === 'svm' ? () => solAddress(random) : () => address(random);
  const chainAddrs = [make(), make(), make()];

  const svm = chainCfg.family === 'svm';
  const baseBlock = svm ? 296_000_000 : 8_010_000;
  const chain = chainAddrs.map((funder, index) => ({
    depth: index + 1,
    wallet: index === 0 ? target : chainAddrs[index - 1],
    funder,
    value: Number((0.6 + random() * 4).toFixed(6)),
    asset: chainCfg.nativeSymbol,
    block: baseBlock + index * 1731,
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
      firstBlock: baseBlock + 10_000 + Math.floor(random() * 40_000),
      lastBlock: baseBlock + 80_000 + Math.floor(random() * 40_000),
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
      asset: random() > 0.7 ? (svm ? 'BONK' : 'HOOD') : chainCfg.nativeSymbol,
      category: random() > 0.7 ? (svm ? 'spl' : 'erc20') : svm ? 'native' : 'external',
      contract: random() > 0.7 ? make() : '',
      block: baseBlock + 10_000 + Math.floor(random() * 120_000),
      hash: hash(random),
      ts: Date.now() - Math.floor(random() * 86_400_000 * 40),
      direction: inbound ? 'in' : 'out',
    };
  }).sort((a, b) => a.block - b.block);

  const tokens = Array.from({ length: 6 }, () => {
    const inValue = Number((random() * 900_000).toFixed(2));
    const outValue = Number((random() * 600_000).toFixed(2));
    return {
      contract: make(),
      symbol: ['HOOD', 'PEPE', 'WIF', 'BONK', 'MOG', 'TURBO'][Math.floor(random() * 6)],
      inValue,
      outValue,
      balance: Number((inValue - outValue).toFixed(2)),
      txCount: Math.floor(random() * 40) + 1,
      counterparties: Math.floor(random() * 12) + 1,
      firstBlock: baseBlock + 20_000 + Math.floor(random() * 60_000),
      lastBlock: baseBlock + 100_000 + Math.floor(random() * 30_000),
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
    truncated: svm,
    summary: {
      firstTsExact: !svm,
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

/** Mirrors the shape valueTrader returns on the server. */
function tradeUsd(random, holder) {
  const investedUsd = Number((200 + random() * 9000).toFixed(2));
  const realizedUsd = Number((random() * investedUsd * 1.8).toFixed(2));
  const currentValueUsd = Number((holder.balance * 0.0000042).toFixed(2));
  const pnlUsd = Number((realizedUsd + currentValueUsd - investedUsd).toFixed(2));
  const exits = Array.from({ length: Math.floor(random() * 3) }, () => ({
    address: address(random),
    usd: Number((random() * realizedUsd).toFixed(2)),
    txCount: 1 + Math.floor(random() * 4),
    lastBlock: 8_130_000 + Math.floor(random() * 900),
  }));
  return {
    investedUsd,
    realizedUsd,
    currentValueUsd,
    pnlUsd,
    pnlPct: Number(((pnlUsd / investedUsd) * 100).toFixed(2)),
    pnlBasis: 'complete',
    pricedBuyLegs: 1 + Math.floor(random() * 2),
    totalBuyLegs: 2,
    pricedSellLegs: Math.floor(random() * 2),
    totalSellLegs: 2,
    exits,
    withdrawnUsd: exits.reduce((sum, e) => sum + e.usd, 0) || null,
  };
}


/** Cheap stand-ins for the server's rollup() and buildFlowGraph(). */
function mockRollup(traders) {
  const priced = traders.filter((t) => t.pnlUsd !== null);
  if (!priced.length) {
    return { walletCount: traders.length, priced: 0, realizedPriced: 0, tokensIn: 0, tokensOut: 0, remaining: 0, withdrawnUsd: null, investedUsd: null, realizedUsd: null, currentValueUsd: null, pnlUsd: null, pnlPct: null, winners: 0, losers: 0 };
  }
  const sum = (key) => Number(priced.reduce((a, t) => a + (t[key] || 0), 0).toFixed(2));
  const sumAll = (key) => Number(traders.reduce((a, t) => a + (t[key] || 0), 0).toFixed(6));
  const investedUsd = sum('investedUsd');
  const pnlUsd = sum('pnlUsd');
  return {
    walletCount: traders.length,
    priced: priced.length,
    realizedPriced: priced.length,
    tokensIn: sumAll('tokensIn'),
    tokensOut: sumAll('tokensOut'),
    remaining: sumAll('remaining'),
    withdrawnUsd: sum('withdrawnUsd'),
    investedUsd,
    realizedUsd: sum('realizedUsd'),
    currentValueUsd: sum('currentValueUsd'),
    pnlUsd,
    pnlPct: investedUsd ? Number(((pnlUsd / investedUsd) * 100).toFixed(2)) : null,
    winners: priced.filter((t) => t.pnlUsd > 0).length,
    losers: priced.filter((t) => t.pnlUsd < 0).length,
  };
}

function mockPnl(traders, clusters) {
  const byAddress = new Map(traders.map((t) => [t.address, t]));
  const clusterPnl = clusters.map((c) => ({
    ...c,
    ...mockRollup(c.wallets.map((w) => byAddress.get(w)).filter(Boolean)),
  }));

  const funders = new Map();
  for (const t of traders) {
    const key = t.funding.from;
    if (!funders.has(key)) funders.set(key, []);
    funders.get(key).push(t);
  }
  const funderPnl = [...funders.entries()].map(([address, members]) => {
    const fundedNative = Number(members.reduce((a, m) => a + m.funding.value, 0).toFixed(8));
    return {
      address,
      wallets: members.map((m) => m.address),
      fundedNative,
      fundedUsd: Number((fundedNative * 2460.55).toFixed(2)),
      clusterIds: [...new Set(members.flatMap((m) => m.clusters.map((c) => c.id)))],
      ...mockRollup(members),
    };
  });

  const exits = new Map();
  for (const t of traders) {
    for (const e of t.exits) {
      const entry = exits.get(e.address) || { address: e.address, receivedUsd: 0, txCount: 0, lastBlock: 0, from: [] };
      entry.receivedUsd += e.usd;
      entry.txCount += e.txCount;
      entry.lastBlock = Math.max(entry.lastBlock, e.lastBlock);
      entry.from.push(t);
      exits.set(e.address, entry);
    }
  }
  const exitPnl = [...exits.values()].map((entry) => {
    const totals = mockRollup(entry.from);
    return {
      address: entry.address,
      receivedUsd: Number(entry.receivedUsd.toFixed(2)),
      txCount: entry.txCount,
      lastBlock: entry.lastBlock,
      sourceWallets: entry.from.map((t) => t.address),
      sourceCount: entry.from.length,
      attributedPnlUsd: totals.pnlUsd,
      attributedInvestedUsd: totals.investedUsd,
    };
  }).sort((a, b) => b.receivedUsd - a.receivedUsd);

  return { clusterPnl, funderPnl, exitPnl, overall: mockRollup(traders) };
}

function mockFlow(traders, clusters) {
  const top = traders.slice(0, 14);
  const keptExits = new Set([...new Set(top.flatMap((t) => t.exits.map((e) => e.address)))].slice(0, 12));
  const clusterOf = new Map();
  for (const c of clusters) for (const w of c.wallets) if (!clusterOf.has(w)) clusterOf.set(w, c);

  const nodes = new Map();
  const links = [];
  const add = (id, lane, extra) => {
    if (!nodes.has(id)) nodes.set(id, { id, lane, ...extra });
    return nodes.get(id);
  };

  for (const t of top) {
    const c = clusterOf.get(t.address) || null;
    add(t.address, 2, {
      kind: 'trader',
      label: c ? c.id : 'TRADER',
      cluster: c?.id || null,
      clusterColor: c?.colorIndex ?? null,
      investedUsd: t.investedUsd,
      realizedUsd: t.realizedUsd,
      currentValueUsd: t.currentValueUsd,
      pnlUsd: t.pnlUsd,
      pnlPct: t.pnlPct,
      tokensIn: t.tokensIn,
      tokensOut: t.tokensOut,
      remaining: t.remaining,
      withdrawnUsd: t.withdrawnUsd,
      sniper: t.sniper,
      timeCluster: t.timeCluster,
      symbol: 'MOCK',
    });
    add(t.funding.from, 1, { kind: 'funder', label: 'FUNDER', cluster: c?.id || null });
    links.push({ source: t.funding.from, target: t.address, kind: 'funding', native: t.funding.value, usd: Number((t.funding.value * 2460.55).toFixed(2)), block: t.funding.block });
    if (t.depth2.from !== t.funding.from) {
      add(t.depth2.from, 0, { kind: 'origin', label: 'ORIGIN' });
      links.push({ source: t.depth2.from, target: t.funding.from, kind: 'origin', native: t.depth2.value, usd: Number((t.depth2.value * 2460.55).toFixed(2)), block: t.depth2.block });
    }
    for (const e of t.exits) {
      if (!keptExits.has(e.address)) continue;
      add(e.address, 3, { kind: 'exit', label: 'EXIT' });
      links.push({ source: t.address, target: e.address, kind: 'exit', usd: e.usd, txCount: e.txCount, block: e.lastBlock });
    }
  }

  for (const n of nodes.values()) {
    if (n.kind === 'exit') {
      const incoming = links.filter((l) => l.target === n.id);
      n.receivedUsd = Number(incoming.reduce((a, l) => a + (l.usd || 0), 0).toFixed(2));
      n.sourceCount = new Set(incoming.map((l) => l.source)).size;
      n.attributedPnlUsd = mockRollup(top.filter((t) => t.exits.some((e) => e.address === n.id))).pnlUsd;
    } else if (n.kind !== 'trader') {
      const outgoing = links.filter((l) => l.source === n.id);
      n.fundedUsd = Number(outgoing.reduce((a, l) => a + (l.usd || 0), 0).toFixed(2));
      n.fundedCount = new Set(outgoing.map((l) => l.target)).size;
      n.attributedPnlUsd = mockRollup(top.filter((t) => t.funding.from === n.id || t.depth2.from === n.id)).pnlUsd;
    }
  }

  return {
    nodes: [...nodes.values()],
    links: links.filter((l) => nodes.has(l.source) && nodes.has(l.target)),
    lanes: ['Origin source', 'Direct funder', 'Trader', 'Exit wallet'],
    tradersShown: top.length,
    tradersTotal: traders.length,
    hiddenExits: 0,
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
      funding: { from: source, value: Number((random() * 3).toFixed(6)), block: 8_099_000 + index * 3, hash: hash(random) },
      depth2: { from: clusterSources[0], value: Number((random() * 9).toFixed(6)), block: 8_090_000, hash: hash(random) },
      clusters: [],
      timeCluster: null,
      ...tradeUsd(random, holder),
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
    .map((cluster, index) => ({ ...cluster, id: `C${index + 1}`, alsoSources: [], colorIndex: index }));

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
    flow: mockFlow(traders, clusters),
    pnl: mockPnl(traders, clusters),
    pricing: {
      source: 'dexscreener',
      asOf: Date.now(),
      chain: 'robinhood',
      nativeSymbol: 'ETH',
      nativeUsd: 2460.55,
      internalTransfers: false,
      tokenUsd: 0.0000042,
      tokenLiquidityUsd: 112068,
      tokenDex: 'uniswap',
      tokenPriceChange24h: -12.4,
      tokenVolume24h: 486210,
      tokenFdv: 4200,
      pricedAssets: 4,
    },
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
