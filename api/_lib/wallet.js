/**
 * Wallet mode: trace where a wallet's money came from, where it went, and which
 * other wallets share its funding ancestry.
 */

import { assetTransfers } from './rpc.js';
import {
  ZERO,
  gini,
  hexToEth,
  hexToNumber,
  histogram,
  isBurn,
  lower,
  normalizeTransfer,
  riskBand,
  riskScore,
  round,
} from './util.js';

const NATIVE = ['external'];
const TOKENS = ['erc20'];
const MAX_DEPTH = 4;

/** First non-null external credit into an address - i.e. who funded it. */
export async function firstFunding(rpc, address) {
  const result = await rpc.soft('alchemy_getAssetTransfers', [
    {
      fromBlock: '0x0',
      toBlock: 'latest',
      toAddress: lower(address),
      category: NATIVE,
      withMetadata: true,
      excludeZeroValue: true,
      maxCount: '0x5',
      order: 'asc',
    },
  ]);
  const transfers = result?.transfers || [];
  const hit = transfers.find((t) => t.from && lower(t.from) !== ZERO);
  return hit ? normalizeTransfer(hit) : null;
}

/**
 * Walk backwards up the funding graph until we hit a wallet with no traceable
 * external credit, a repeat (cycle), or the depth/time budget.
 */
export async function traceFundingChain(rpc, address, maxDepth = MAX_DEPTH) {
  const chain = [];
  const seen = new Set([lower(address)]);
  let cursor = lower(address);

  for (let depth = 1; depth <= maxDepth; depth++) {
    if (rpc.deadline.expired(6000)) break;
    const funding = await firstFunding(rpc, cursor);
    if (!funding || !funding.from || seen.has(funding.from)) break;
    chain.push({
      depth,
      wallet: cursor,
      funder: funding.from,
      value: funding.value,
      asset: funding.asset || 'ETH',
      block: funding.block,
      hash: funding.hash,
      ts: funding.ts,
    });
    seen.add(funding.from);
    cursor = funding.from;
  }

  return {
    chain,
    origin: chain.length ? chain[chain.length - 1].funder : null,
    depthReached: chain.length,
    terminated: chain.length < maxDepth ? 'source-exhausted' : 'depth-limit',
  };
}

/** Other wallets funded by the same L1/L2 source - the "linked wallets" view. */
async function siblingsOf(rpc, source, exclude, limit = 40) {
  if (!source) return [];
  const { items } = await assetTransfers(
    rpc,
    { fromAddress: source, category: NATIVE, maxCount: '0x64', order: 'asc' },
    { maxPages: 2, cap: 400 }
  );
  const byWallet = new Map();
  for (const raw of items) {
    const t = normalizeTransfer(raw);
    if (!t.to || t.to === exclude || isBurn(t.to)) continue;
    const entry = byWallet.get(t.to) || {
      address: t.to,
      value: 0,
      txCount: 0,
      firstBlock: t.block,
      firstTs: t.ts,
    };
    entry.value += t.value;
    entry.txCount++;
    if (t.block && t.block < entry.firstBlock) {
      entry.firstBlock = t.block;
      entry.firstTs = t.ts;
    }
    byWallet.set(t.to, entry);
  }
  return [...byWallet.values()]
    .sort((a, b) => a.firstBlock - b.firstBlock)
    .slice(0, limit)
    .map((entry) => ({ ...entry, value: round(entry.value, 6) }));
}

function aggregateCounterparties(transfers, self) {
  const map = new Map();
  for (const t of transfers) {
    const isOut = t.from === self;
    const other = isOut ? t.to : t.from;
    if (!other || other === self) continue;
    const entry = map.get(other) || {
      address: other,
      inValue: 0,
      outValue: 0,
      inCount: 0,
      outCount: 0,
      firstBlock: t.block,
      lastBlock: t.block,
      firstTs: t.ts,
      lastTs: t.ts,
      assets: new Set(),
    };
    if (isOut) {
      entry.outValue += t.value;
      entry.outCount++;
    } else {
      entry.inValue += t.value;
      entry.inCount++;
    }
    if (t.asset) entry.assets.add(t.asset);
    if (t.block < entry.firstBlock) {
      entry.firstBlock = t.block;
      entry.firstTs = t.ts;
    }
    if (t.block > entry.lastBlock) {
      entry.lastBlock = t.block;
      entry.lastTs = t.ts;
    }
    map.set(other, entry);
  }

  return [...map.values()]
    .map((entry) => ({
      address: entry.address,
      inValue: round(entry.inValue, 6),
      outValue: round(entry.outValue, 6),
      net: round(entry.inValue - entry.outValue, 6),
      volume: round(entry.inValue + entry.outValue, 6),
      inCount: entry.inCount,
      outCount: entry.outCount,
      txCount: entry.inCount + entry.outCount,
      firstBlock: entry.firstBlock,
      lastBlock: entry.lastBlock,
      firstTs: entry.firstTs,
      lastTs: entry.lastTs,
      assets: [...entry.assets],
      direction: entry.inCount && entry.outCount ? 'both' : entry.inCount ? 'in' : 'out',
    }))
    .sort((a, b) => b.volume - a.volume);
}

function aggregateTokens(transfers, self) {
  const map = new Map();
  for (const t of transfers) {
    if (t.category !== 'erc20' || !t.contract) continue;
    const entry = map.get(t.contract) || {
      contract: t.contract,
      symbol: t.asset || '?',
      inValue: 0,
      outValue: 0,
      txCount: 0,
      firstBlock: t.block,
      lastBlock: t.block,
      counterparties: new Set(),
    };
    if (t.to === self) entry.inValue += t.value;
    if (t.from === self) entry.outValue += t.value;
    entry.txCount++;
    entry.counterparties.add(t.from === self ? t.to : t.from);
    entry.firstBlock = Math.min(entry.firstBlock, t.block);
    entry.lastBlock = Math.max(entry.lastBlock, t.block);
    map.set(t.contract, entry);
  }
  return [...map.values()]
    .map((entry) => ({
      contract: entry.contract,
      symbol: entry.symbol,
      inValue: round(entry.inValue, 6),
      outValue: round(entry.outValue, 6),
      balance: round(entry.inValue - entry.outValue, 6),
      txCount: entry.txCount,
      counterparties: entry.counterparties.size,
      firstBlock: entry.firstBlock,
      lastBlock: entry.lastBlock,
    }))
    .sort((a, b) => b.txCount - a.txCount);
}

function buildRisk({ funding, siblings, summary }) {
  const flags = [];

  if (!funding.chain.length) {
    flags.push({
      id: 'no-funding',
      severity: 'low',
      label: 'No external funding found',
      detail: 'This wallet has no indexed inbound native transfer to trace back from.',
    });
  }
  if (funding.depthReached >= 3) {
    flags.push({
      id: 'deep-chain',
      severity: 'medium',
      label: `Funding hops through ${funding.depthReached} wallets`,
      detail: 'Multi-hop funding is a common way to obscure the original source of capital.',
    });
  }
  if (siblings.l1.length >= 5) {
    flags.push({
      id: 'sibling-cluster',
      severity: 'high',
      label: `${siblings.l1.length} wallets share the direct funder`,
      detail: 'A single source spraying many wallets is the standard bundling/sybil pattern.',
    });
  } else if (siblings.l1.length >= 2) {
    flags.push({
      id: 'sibling-pair',
      severity: 'medium',
      label: `${siblings.l1.length} sibling wallets from the same funder`,
      detail: 'These wallets were funded by the same address and may be operated together.',
    });
  }
  if (siblings.tightWindow !== null && siblings.tightWindow !== undefined) {
    flags.push({
      id: 'time-cluster',
      severity: 'high',
      label: `Sibling wallets funded within ${siblings.tightWindow} blocks`,
      detail: 'Near-simultaneous funding of sibling wallets indicates scripted distribution.',
    });
  }
  if (summary.counterpartyCount === 1 && summary.txCount > 3) {
    flags.push({
      id: 'single-counterparty',
      severity: 'medium',
      label: 'Interacts with a single counterparty',
      detail: 'All observed value movement is with one address - typical of a relay wallet.',
    });
  }
  if (summary.txCount > 0 && summary.outValue > 0 && summary.netFlow <= 0.000001) {
    flags.push({
      id: 'pass-through',
      severity: 'medium',
      label: 'Pass-through wallet',
      detail: 'Almost everything received has been forwarded on, leaving no meaningful balance.',
    });
  }

  const score = riskScore(flags);
  return { flags, score, band: riskBand(score) };
}

export async function analyzeWallet(rpc, address, { depth = MAX_DEPTH } = {}) {
  const self = lower(address);

  const [inboundNative, outboundNative, inboundTokens, outboundTokens, balanceHex, blockHex] =
    await Promise.all([
      assetTransfers(rpc, { toAddress: self, category: NATIVE }, { maxPages: 4, cap: 2000 }),
      assetTransfers(rpc, { fromAddress: self, category: NATIVE }, { maxPages: 4, cap: 2000 }),
      assetTransfers(rpc, { toAddress: self, category: TOKENS }, { maxPages: 3, cap: 1500 }),
      assetTransfers(rpc, { fromAddress: self, category: TOKENS }, { maxPages: 3, cap: 1500 }),
      rpc.soft('eth_getBalance', [self, 'latest']),
      rpc.soft('eth_blockNumber', []),
    ]);

  const truncated =
    inboundNative.truncated ||
    outboundNative.truncated ||
    inboundTokens.truncated ||
    outboundTokens.truncated;

  const native = [
    ...inboundNative.items.map(normalizeTransfer),
    ...outboundNative.items.map(normalizeTransfer),
  ];
  const tokens = [
    ...inboundTokens.items.map(normalizeTransfer),
    ...outboundTokens.items.map(normalizeTransfer),
  ];
  const all = [...native, ...tokens].sort((a, b) => a.block - b.block);

  const funding = await traceFundingChain(rpc, self, depth);
  const l1Source = funding.chain[0]?.funder || null;
  const l2Source = funding.chain[1]?.funder || null;

  const [l1Siblings, l2Siblings] = await Promise.all([
    siblingsOf(rpc, l1Source, self),
    rpc.deadline.expired(9000) ? Promise.resolve([]) : siblingsOf(rpc, l2Source, self, 24),
  ]);

  // A tight funding window across siblings is the strongest bundling signal we have.
  const siblingBlocks = l1Siblings.map((s) => s.firstBlock).filter(Boolean);
  const ownFundingBlock = funding.chain[0]?.block || 0;
  const window = [...siblingBlocks, ownFundingBlock].filter(Boolean);
  const span = window.length > 1 ? Math.max(...window) - Math.min(...window) : null;
  const tightWindow = span !== null && span <= 200 && l1Siblings.length >= 2 ? span : null;

  const counterparties = aggregateCounterparties(native, self);
  const tokenPositions = aggregateTokens(tokens, self);

  const inValue = native.filter((t) => t.to === self).reduce((s, t) => s + t.value, 0);
  const outValue = native.filter((t) => t.from === self).reduce((s, t) => s + t.value, 0);
  const blocks = all.map((t) => t.block).filter(Boolean);

  const summary = {
    nativeBalance: balanceHex ? round(hexToEth(balanceHex), 8) : null,
    inValue: round(inValue, 6),
    outValue: round(outValue, 6),
    netFlow: round(inValue - outValue, 6),
    txCount: all.length,
    nativeTxCount: native.length,
    tokenTxCount: tokens.length,
    inboundCount: native.filter((t) => t.to === self).length,
    outboundCount: native.filter((t) => t.from === self).length,
    counterpartyCount: counterparties.length,
    tokenCount: tokenPositions.length,
    firstBlock: blocks.length ? Math.min(...blocks) : null,
    lastBlock: blocks.length ? Math.max(...blocks) : null,
    firstTs: all.find((t) => t.ts)?.ts || null,
    lastTs: [...all].reverse().find((t) => t.ts)?.ts || null,
    // Indexed transfers are read oldest first, so the first one really is the
    // first - unlike Solana, where age can only ever be a lower bound.
    firstTsExact: !truncated,
    chainHead: blockHex ? hexToNumber(blockHex) : null,
    counterpartyConcentration: gini(counterparties.map((c) => c.volume)),
  };

  // Funding-graph payload for the trace visualisation.
  const candidateNodes = [
    { id: self, kind: 'target', label: 'TARGET', depth: 0, value: summary.inValue },
    ...funding.chain.map((hop) => ({
      id: hop.funder,
      kind: hop.depth === 1 ? 'l1' : hop.depth === 2 ? 'l2' : 'origin',
      label: `L${hop.depth}`,
      depth: hop.depth,
      value: hop.value,
    })),
    ...l1Siblings.slice(0, 18).map((s) => ({
      id: s.address,
      kind: 'sibling',
      label: 'SIBLING',
      depth: 2,
      value: s.value,
    })),
    ...counterparties.slice(0, 14).map((c) => ({
      id: c.address,
      kind: c.direction === 'out' ? 'outflow' : 'inflow',
      label: c.direction.toUpperCase(),
      depth: 1,
      value: c.volume,
    })),
  ];

  const seenNodes = new Set();
  const nodes = candidateNodes.filter((node) => {
    if (!node.id || seenNodes.has(node.id)) return false;
    seenNodes.add(node.id);
    return true;
  });

  const candidateLinks = [
    ...funding.chain.map((hop) => ({
      source: hop.funder,
      target: hop.wallet,
      value: hop.value,
      kind: 'funding',
      hash: hop.hash,
      block: hop.block,
    })),
    ...l1Siblings.slice(0, 18).map((s) => ({
      source: l1Source,
      target: s.address,
      value: s.value,
      kind: 'sibling',
      block: s.firstBlock,
    })),
    ...counterparties.slice(0, 14).map((c) => ({
      source: c.direction === 'out' ? self : c.address,
      target: c.direction === 'out' ? c.address : self,
      value: c.volume,
      kind: c.direction === 'out' ? 'outflow' : 'inflow',
      block: c.lastBlock,
    })),
  ];
  const links = candidateLinks.filter(
    (link) =>
      link.source &&
      link.target &&
      link.source !== link.target &&
      seenNodes.has(link.source) &&
      seenNodes.has(link.target)
  );

  const siblings = { l1: l1Siblings, l2: l2Siblings, tightWindow };

  return {
    mode: 'wallet',
    chain: rpc.chain.id,
    family: 'evm',
    address: self,
    scannedAt: Date.now(),
    truncated,
    summary,
    funding: {
      ...funding,
      l1Source,
      l2Source,
      firstFunding: funding.chain[0]
        ? {
            from: funding.chain[0].funder,
            value: funding.chain[0].value,
            asset: funding.chain[0].asset,
            block: funding.chain[0].block,
            hash: funding.chain[0].hash,
            ts: funding.chain[0].ts,
          }
        : null,
    },
    siblings,
    counterparties: counterparties.slice(0, 150),
    tokens: tokenPositions.slice(0, 100),
    transfers: all.slice(-400).map((t) => ({
      ...t,
      direction: t.from === self ? 'out' : 'in',
      value: round(t.value, 8),
    })),
    timeline: histogram(
      all.map((t) => ({
        block: t.block,
        value: t.value,
        direction: t.from === self ? 'out' : 'in',
        wallet: t.from === self ? t.to : t.from,
      }))
    ),
    graph: { nodes, links },
    risk: buildRisk({ funding, siblings, summary }),
    rpcCalls: rpc.calls,
  };
}
