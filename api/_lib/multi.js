/**
 * Multi-wallet mode: trace a set of wallets together and surface how they are
 * related to each other.
 *
 * Every wallet is traced two levels back up its funding chain (direct funder,
 * then that funder's funder) and its counterparties are indexed. The relations
 * between the submitted wallets are then derived from those two facts alone:
 *
 *   direct            wallet A moved value to wallet B
 *   funder            A is B's funder, one or two hops up
 *   shared-funder     A and B were financed by the same address
 *   shared-counterparty  A and B both transacted with the same third address
 *
 * All four are two-levels-deep statements: nothing here claims a link that
 * needs a third hop to explain.
 */

import { assetTransfers, pool } from './rpc.js';
import { fetchBalances } from './balances.js';
import { loadSvmWalletRecord } from './solana.js';
import { traceFundingChain } from './wallet.js';
import { hexToEth, isBurn, lower, normalizeTransfer, riskBand, riskScore, round } from './util.js';

const CATEGORIES = ['external', 'erc20'];

export const MAX_WALLETS = Number(process.env.MULTI_MAX_WALLETS || 50);
/** Past this many wallets a scan indexes one page each, so all of them fit. */
const WIDE_SET = 25;
const FUND_DEPTH = 2;
const TIGHT_WINDOW_BLOCKS = 200;
const BRIDGE_LIMIT = 60;
const EVIDENCE_SAMPLE = 6;

/** Relation weights. The strongest relation on a pair sets its strength. */
const STRENGTH = {
  'funder-1': 95,
  'funder-2': 78,
  direct: 90,
  'shared-funder-1-1': 85,
  'shared-funder-1-2': 62,
  'shared-funder-2-2': 48,
  'shared-counterparty': 22,
};

// ---------- Fetching ----------

/**
 * Everything one wallet contributes to the relationship graph.
 *
 * The two families reach the same record by very different routes - indexed
 * transfers on EVM, sampled transactions on Solana - and everything downstream
 * of here is chain-agnostic because of it.
 */
async function loadWallet(rpc, address, { pages = 2, cap = 800, sample } = {}) {
  if (rpc.family === 'svm') return loadSvmWalletRecord(rpc, address, { sample });
  return loadEvmWallet(rpc, address, { pages, cap });
}

async function loadEvmWallet(rpc, address, { pages = 2, cap = 800 } = {}) {
  const self = lower(address);

  // Out of budget: report the wallet as untraced rather than as a wallet with
  // no relationships, which would read as a finding it never earned.
  if (rpc.deadline.expired(8000)) {
    return {
      address: self,
      partial: true,
      skipped: true,
      counterparties: [],
      funders: [],
      summary: emptySummary(),
    };
  }

  const [inbound, outbound, balanceHex] = await Promise.all([
    assetTransfers(rpc, { toAddress: self, category: CATEGORIES }, { maxPages: pages, cap }),
    assetTransfers(rpc, { fromAddress: self, category: CATEGORIES }, { maxPages: pages, cap }),
    rpc.soft('eth_getBalance', [self, 'latest']),
  ]);

  const transfers = [
    ...inbound.items.map(normalizeTransfer),
    ...outbound.items.map(normalizeTransfer),
  ].sort((a, b) => a.block - b.block);

  const funding = await traceFundingChain(rpc, self, FUND_DEPTH);

  const counterparties = aggregate(transfers, self);
  const blocks = transfers.map((t) => t.block).filter(Boolean);
  const inValue = transfers.filter((t) => t.to === self).reduce((sum, t) => sum + t.value, 0);
  const outValue = transfers.filter((t) => t.from === self).reduce((sum, t) => sum + t.value, 0);

  return {
    address: self,
    partial: inbound.truncated || outbound.truncated,
    counterparties,
    funders: funding.chain.map((hop) => ({
      depth: hop.depth,
      address: hop.funder,
      value: hop.value,
      asset: hop.asset,
      block: hop.block,
      hash: hop.hash,
      ts: hop.ts,
    })),
    summary: {
      nativeBalance: balanceHex ? round(hexToEth(balanceHex), 8) : null,
      inValue: round(inValue, 6),
      outValue: round(outValue, 6),
      netFlow: round(inValue - outValue, 6),
      txCount: transfers.length,
      counterpartyCount: counterparties.length,
      firstBlock: blocks.length ? Math.min(...blocks) : null,
      lastBlock: blocks.length ? Math.max(...blocks) : null,
      firstTs: transfers.find((t) => t.ts)?.ts || null,
      lastTs: [...transfers].reverse().find((t) => t.ts)?.ts || null,
      firstTsExact: !(inbound.truncated || outbound.truncated),
    },
  };
}

function emptySummary() {
  return {
    nativeBalance: null,
    inValue: 0,
    outValue: 0,
    netFlow: 0,
    txCount: 0,
    counterpartyCount: 0,
    firstBlock: null,
    lastBlock: null,
    firstTs: null,
    lastTs: null,
    firstTsExact: false,
  };
}

/** Per-counterparty totals, in both directions, for one wallet. */
function aggregate(transfers, self) {
  const map = new Map();
  for (const t of transfers) {
    const isOut = t.from === self;
    const other = isOut ? t.to : t.from;
    if (!other || other === self || isBurn(other)) continue;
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
    if (t.block && t.block < entry.firstBlock) {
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
      ...entry,
      inValue: round(entry.inValue, 6),
      outValue: round(entry.outValue, 6),
      volume: round(entry.inValue + entry.outValue, 6),
      txCount: entry.inCount + entry.outCount,
      assets: [...entry.assets],
    }))
    .sort((a, b) => b.volume - a.volume);
}

// ---------- Relationships ----------

/**
 * Derive every relationship between the submitted wallets.
 *
 * Pure: takes the loaded wallet records, returns pairs, shared funders, shared
 * counterparties and the connected groups. Exported for the unit tests.
 */
export function buildRelations(wallets) {
  const seeds = new Set(wallets.map((w) => w.address));
  const cpIndex = wallets.map((w) => new Map(w.counterparties.map((c) => [c.address, c])));

  const pairs = [];

  for (let i = 0; i < wallets.length; i++) {
    for (let j = i + 1; j < wallets.length; j++) {
      const a = wallets[i];
      const b = wallets[j];
      const relations = [];

      // 1. Direct value movement between the two submitted wallets. Both sides
      //    index the same transfers, so take whichever side saw more of them:
      //    when one wallet's history was truncated the other still carries it.
      const edgeA = cpIndex[i].get(b.address);
      const edgeB = cpIndex[j].get(a.address);
      if (edgeA || edgeB) {
        const aToB = Math.max(edgeA?.outValue || 0, edgeB?.inValue || 0);
        const bToA = Math.max(edgeA?.inValue || 0, edgeB?.outValue || 0);
        const blocks = [edgeA?.firstBlock, edgeB?.firstBlock, edgeA?.lastBlock, edgeB?.lastBlock].filter(
          Boolean
        );
        relations.push({
          type: 'direct',
          key: 'direct',
          label:
            aToB && bToA ? 'Traded value both ways' : aToB ? 'Sent value to' : 'Received value from',
          aToB: round(aToB, 6),
          bToA: round(bToA, 6),
          txCount: Math.max(edgeA?.txCount || 0, edgeB?.txCount || 0),
          firstBlock: blocks.length ? Math.min(...blocks) : null,
          lastBlock: blocks.length ? Math.max(...blocks) : null,
          assets: [...new Set([...(edgeA?.assets || []), ...(edgeB?.assets || [])])],
        });
      }

      // 2. One wallet financed the other, one or two hops up.
      for (const [funded, funder] of [
        [b, a],
        [a, b],
      ]) {
        const hop = funded.funders.find((f) => f.address === funder.address);
        if (!hop) continue;
        relations.push({
          type: 'funder',
          key: `funder-${hop.depth}`,
          depth: hop.depth,
          funder: funder.address,
          funded: funded.address,
          label:
            hop.depth === 1
              ? `${short(funder.address)} directly funded ${short(funded.address)}`
              : `${short(funder.address)} funded ${short(funded.address)} through one hop`,
          value: hop.value,
          asset: hop.asset,
          block: hop.block,
          hash: hop.hash,
        });
      }

      // 3. Same funding source, at either level.
      const shared = [];
      for (const fa of a.funders) {
        for (const fb of b.funders) {
          if (fa.address !== fb.address) continue;
          if (fa.address === a.address || fa.address === b.address) continue;
          shared.push({ source: fa.address, aDepth: fa.depth, bDepth: fb.depth, aHop: fa, bHop: fb });
        }
      }
      // One shared ancestor can match at several depth pairs - keep the shallowest.
      const bestBySource = new Map();
      for (const hit of shared) {
        const existing = bestBySource.get(hit.source);
        if (!existing || hit.aDepth + hit.bDepth < existing.aDepth + existing.bDepth) {
          bestBySource.set(hit.source, hit);
        }
      }
      for (const hit of bestBySource.values()) {
        const levels = [hit.aDepth, hit.bDepth].sort();
        const blocks = [hit.aHop.block, hit.bHop.block].filter(Boolean);
        const spanBlocks = blocks.length === 2 ? Math.abs(blocks[0] - blocks[1]) : null;
        relations.push({
          type: 'shared-funder',
          key: `shared-funder-${levels[0]}-${levels[1]}`,
          source: hit.source,
          aDepth: hit.aDepth,
          bDepth: hit.bDepth,
          label: `Both funded by ${short(hit.source)} (L${hit.aDepth}/L${hit.bDepth})`,
          spanBlocks,
          tight: spanBlocks !== null && spanBlocks <= TIGHT_WINDOW_BLOCKS,
        });
      }

      // 4. A third address both wallets moved value with. Funders already
      //    reported above are not repeated here.
      const claimed = new Set([
        ...bestBySource.keys(),
        ...a.funders.map((f) => f.address),
        ...b.funders.map((f) => f.address),
      ]);
      const commonRaw = [];
      for (const [address, ca] of cpIndex[i]) {
        if (address === b.address || seeds.has(address) || claimed.has(address)) continue;
        const cb = cpIndex[j].get(address);
        if (!cb) continue;
        commonRaw.push({
          address,
          volume: round(ca.volume + cb.volume, 6),
          aTxCount: ca.txCount,
          bTxCount: cb.txCount,
        });
      }
      const common = commonRaw.sort((x, y) => y.volume - x.volume);
      if (common.length) {
        relations.push({
          type: 'shared-counterparty',
          key: 'shared-counterparty',
          count: common.length,
          label: `${common.length} shared counterpart${common.length === 1 ? 'y' : 'ies'}`,
          addresses: common.slice(0, EVIDENCE_SAMPLE).map((c) => c.address),
          volume: round(
            common.reduce((sum, c) => sum + c.volume, 0),
            6
          ),
        });
      }

      if (!relations.length) continue;

      let strength = Math.max(...relations.map((r) => STRENGTH[r.key] || 10));
      if (relations.some((r) => r.type === 'shared-counterparty')) {
        const hit = relations.find((r) => r.type === 'shared-counterparty');
        strength = Math.max(strength, Math.min(55, STRENGTH['shared-counterparty'] + 8 * (hit.count - 1)));
      }
      strength = Math.min(100, strength + 5 * (relations.length - 1));

      const order = ['funder', 'direct', 'shared-funder', 'shared-counterparty'];
      const primary = [...relations].sort(
        (x, y) => (STRENGTH[y.key] || 0) - (STRENGTH[x.key] || 0) || order.indexOf(x.type) - order.indexOf(y.type)
      )[0];

      pairs.push({
        a: a.address,
        b: b.address,
        relations,
        types: [...new Set(relations.map((r) => r.type))],
        primary: primary.type,
        summary: primary.label,
        strength,
      });
    }
  }

  pairs.sort((x, y) => y.strength - x.strength);

  return {
    pairs,
    sharedFunders: groupFunders(wallets),
    bridges: groupBridges(wallets, seeds),
    groups: groupWallets(wallets, pairs),
  };
}

/** Funding sources that financed more than one of the submitted wallets. */
function groupFunders(wallets) {
  const map = new Map();
  for (const wallet of wallets) {
    for (const hop of wallet.funders) {
      const entry = map.get(hop.address) || { address: hop.address, wallets: [] };
      // A source reached at both depths counts once, at the shallower depth.
      const existing = entry.wallets.find((w) => w.address === wallet.address);
      if (existing) {
        if (hop.depth < existing.depth) {
          Object.assign(existing, {
            depth: hop.depth,
            value: hop.value,
            asset: hop.asset,
            block: hop.block,
            hash: hop.hash,
            ts: hop.ts,
          });
        }
        continue;
      }
      entry.wallets.push({
        address: wallet.address,
        depth: hop.depth,
        value: hop.value,
        asset: hop.asset,
        block: hop.block,
        hash: hop.hash,
        ts: hop.ts,
      });
      map.set(hop.address, entry);
    }
  }

  return [...map.values()]
    .filter((entry) => entry.wallets.length > 1)
    .map((entry) => {
      const depths = new Set(entry.wallets.map((w) => w.depth));
      const blocks = entry.wallets.map((w) => w.block).filter(Boolean);
      const spanBlocks = blocks.length > 1 ? Math.max(...blocks) - Math.min(...blocks) : null;
      return {
        address: entry.address,
        level: depths.size > 1 ? 'mixed' : `L${[...depths][0]}`,
        size: entry.wallets.length,
        wallets: entry.wallets.sort((a, b) => (a.block || 0) - (b.block || 0)),
        value: round(
          entry.wallets.reduce((sum, w) => sum + (w.value || 0), 0),
          6
        ),
        firstBlock: blocks.length ? Math.min(...blocks) : null,
        spanBlocks,
        tight: spanBlocks !== null && spanBlocks <= TIGHT_WINDOW_BLOCKS,
      };
    })
    .sort((a, b) => b.size - a.size || (a.firstBlock || 0) - (b.firstBlock || 0));
}

/** Third addresses that more than one submitted wallet transacted with. */
function groupBridges(wallets, seeds) {
  const map = new Map();
  for (const wallet of wallets) {
    const funders = new Set(wallet.funders.map((f) => f.address));
    for (const cp of wallet.counterparties) {
      if (seeds.has(cp.address) || funders.has(cp.address)) continue;
      const entry = map.get(cp.address) || { address: cp.address, wallets: [], volume: 0, txCount: 0 };
      entry.wallets.push({
        address: wallet.address,
        inValue: cp.inValue,
        outValue: cp.outValue,
        txCount: cp.txCount,
      });
      entry.volume += cp.volume;
      entry.txCount += cp.txCount;
      map.set(cp.address, entry);
    }
  }
  return [...map.values()]
    .filter((entry) => entry.wallets.length > 1)
    .map((entry) => ({ ...entry, size: entry.wallets.length, volume: round(entry.volume, 6) }))
    .sort((a, b) => b.size - a.size || b.volume - a.volume)
    .slice(0, BRIDGE_LIMIT);
}

/** Connected components over the relationship graph - the wallet groups. */
function groupWallets(wallets, pairs) {
  const parent = new Map(wallets.map((w) => [w.address, w.address]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const union = (x, y) => {
    const rx = find(x);
    const ry = find(y);
    if (rx !== ry) parent.set(rx, ry);
  };

  for (const pair of pairs) union(pair.a, pair.b);

  const members = new Map();
  for (const wallet of wallets) {
    const root = find(wallet.address);
    if (!members.has(root)) members.set(root, []);
    members.get(root).push(wallet.address);
  }

  return [...members.values()]
    .filter((group) => group.length > 1)
    .sort((a, b) => b.length - a.length)
    .map((group, index) => {
      const set = new Set(group);
      const inner = pairs.filter((p) => set.has(p.a) && set.has(p.b));
      const sources = new Set();
      for (const pair of inner) {
        for (const relation of pair.relations) {
          if (relation.type === 'shared-funder') sources.add(relation.source);
          if (relation.type === 'funder') sources.add(relation.funder);
        }
      }
      return {
        id: `G${index + 1}`,
        colorIndex: index,
        size: group.length,
        wallets: group,
        pairCount: inner.length,
        types: [...new Set(inner.flatMap((p) => p.types))],
        sources: [...sources],
        strength: inner.length ? Math.round(inner.reduce((s, p) => s + p.strength, 0) / inner.length) : 0,
      };
    });
}

function short(address) {
  return address ? `${address.slice(0, 6)}...${address.slice(-4)}` : '-';
}

// ---------- Graph ----------

function buildGraph({ wallets, pairs, sharedFunders, bridges, groups }) {
  const groupOf = new Map();
  for (const group of groups) for (const wallet of group.wallets) groupOf.set(wallet, group);

  const nodes = [];
  const seen = new Set();
  const add = (node) => {
    if (!node.id || seen.has(node.id)) return;
    seen.add(node.id);
    nodes.push(node);
  };

  for (const wallet of wallets) {
    const group = groupOf.get(wallet.address);
    add({
      id: wallet.address,
      kind: 'seed',
      label: group ? group.id : 'SOLO',
      group: group?.id || null,
      colorIndex: group?.colorIndex ?? null,
      value: wallet.summary.inValue,
      txCount: wallet.summary.txCount,
    });
  }

  const links = [];

  for (const wallet of wallets) {
    for (const hop of wallet.funders) {
      if (!seen.has(hop.address)) {
        add({
          id: hop.address,
          kind: hop.depth === 1 ? 'funder' : 'origin',
          label: `L${hop.depth}`,
          depth: hop.depth,
          value: hop.value,
        });
      }
      links.push({
        source: hop.address,
        target: wallet.address,
        kind: 'funding',
        depth: hop.depth,
        value: hop.value,
        block: hop.block,
        hash: hop.hash,
      });
    }
  }

  for (const pair of pairs) {
    const direct = pair.relations.find((r) => r.type === 'direct');
    if (!direct) continue;
    if (direct.aToB) {
      links.push({ source: pair.a, target: pair.b, kind: 'direct', value: direct.aToB, block: direct.lastBlock });
    }
    if (direct.bToA) {
      links.push({ source: pair.b, target: pair.a, kind: 'direct', value: direct.bToA, block: direct.lastBlock });
    }
  }

  for (const bridge of bridges.slice(0, 14)) {
    add({ id: bridge.address, kind: 'bridge', label: 'SHARED', value: bridge.volume, size: bridge.size });
    for (const member of bridge.wallets) {
      links.push({
        source: member.address,
        target: bridge.address,
        kind: 'bridge',
        value: member.outValue + member.inValue,
      });
    }
  }

  const filtered = links.filter(
    (link) => link.source && link.target && link.source !== link.target && seen.has(link.source) && seen.has(link.target)
  );

  return { nodes, links: filtered, sharedFunderCount: sharedFunders.length };
}

// ---------- Signals ----------

function buildRisk({ wallets, pairs, sharedFunders, groups, bridges }) {
  const flags = [];
  const linked = new Set(pairs.flatMap((p) => [p.a, p.b]));
  const biggestFunder = sharedFunders[0];
  const tight = sharedFunders.filter((f) => f.tight);

  if (biggestFunder && biggestFunder.size >= 4) {
    flags.push({
      id: 'one-source',
      severity: 'high',
      label: `${biggestFunder.size} of the traced wallets share one funding source`,
      detail: `${biggestFunder.address} financed ${biggestFunder.size} of the wallets you submitted - a single source spraying a set is the standard bundling pattern.`,
    });
  } else if (biggestFunder) {
    flags.push({
      id: 'shared-source',
      severity: 'medium',
      label: `${biggestFunder.size} wallets share a funding source`,
      detail: `${biggestFunder.address} financed more than one of the submitted wallets, so those wallets may be operated together.`,
    });
  }

  if (tight.length) {
    const tightest = tight.reduce((best, f) => (f.spanBlocks < best.spanBlocks ? f : best));
    flags.push({
      id: 'time-cluster',
      severity: 'high',
      label: `Wallets funded within ${tightest.spanBlocks} blocks of each other`,
      detail: 'Near-simultaneous funding from the same source is the signature of scripted distribution.',
    });
  }

  const directPairs = pairs.filter((p) => p.types.includes('direct'));
  if (directPairs.length) {
    flags.push({
      id: 'direct-transfers',
      severity: directPairs.length >= 3 ? 'high' : 'medium',
      label: `${directPairs.length} pair${directPairs.length === 1 ? '' : 's'} moved value directly`,
      detail: 'These wallets transacted with each other, not just with a common third party.',
    });
  }

  const funderPairs = pairs.filter((p) => p.types.includes('funder'));
  if (funderPairs.length) {
    flags.push({
      id: 'internal-funding',
      severity: 'high',
      label: `${funderPairs.length} wallet${funderPairs.length === 1 ? '' : 's'} funded another submitted wallet`,
      detail: 'One of the wallets you submitted sits in the funding chain of another - they are the same money.',
    });
  }

  const bridgeOnly = pairs.filter((p) => p.types.length === 1 && p.types[0] === 'shared-counterparty');
  if (bridgeOnly.length && bridges.length) {
    flags.push({
      id: 'shared-counterparty',
      severity: 'low',
      label: `${bridges.length} address${bridges.length === 1 ? '' : 'es'} transacted with several of these wallets`,
      detail: 'A shared counterparty can be a common exchange, bridge or market maker as easily as a common operator.',
    });
  }

  const skipped = wallets.filter((w) => w.skipped);
  if (skipped.length) {
    flags.push({
      id: 'budget',
      severity: 'low',
      label: `${skipped.length} wallet${skipped.length === 1 ? '' : 's'} could not be traced in this scan`,
      detail: 'The scan ran out of time budget before reaching them. Re-scan with fewer wallets to include them.',
    });
  }

  if (wallets.length > 1 && !pairs.length && !skipped.length) {
    flags.push({
      id: 'no-links',
      severity: 'low',
      label: 'No relationship found between these wallets',
      detail: 'No shared funder, direct transfer or shared counterparty was found in the indexed history.',
    });
  }

  const score = riskScore(flags);
  return {
    flags,
    score,
    band: riskBand(score),
    linkedCount: linked.size,
    isolated: wallets.filter((w) => !linked.has(w.address)).map((w) => w.address),
    groupCount: groups.length,
  };
}

// ---------- Entry point ----------

export async function analyzeMulti(rpc, addresses, { depth = FUND_DEPTH } = {}) {
  // base58 is case-sensitive: lowercasing a Solana address destroys it, so the
  // de-duplication has to normalize the way the chain family does.
  const normalize = rpc.family === 'svm' ? (value) => String(value || '').trim() : lower;
  const seeds = [...new Set(addresses.map(normalize))].slice(0, MAX_WALLETS);

  // One scan has one time budget however many wallets it carries. A wide set
  // therefore indexes one page per wallet instead of two: a shallower read of
  // every wallet beats a deep read of the first thirty and nothing after them.
  const wide = seeds.length > WIDE_SET;
  // Solana costs one call per transaction read, so a wide set samples fewer of
  // them; the EVM side pages instead. Both shrink for the same reason.
  const paging = wide
    ? { pages: 1, cap: 400, sample: 6 }
    : { pages: 2, cap: 800, sample: 10 };

  const loaded = await pool(seeds, 6, (address) => loadWallet(rpc, address, paging));
  const wallets = loaded.filter(Boolean);

  // What the wallets hold now, which is a different question from what their
  // history says they should hold. Native balances are already in hand, so only
  // the token side costs anything here.
  let balances = null;
  if (!rpc.deadline.expired(9000)) {
    try {
      balances = await fetchBalances(
        rpc,
        wallets.map((wallet) => wallet.address),
        { natives: wallets.map((wallet) => wallet.summary.nativeBalance) }
      );
    } catch {
      balances = null;
    }
  }

  return {
    ...composeMulti(wallets, { requested: addresses.length, depth }),
    balances,
    chain: rpc.chain.id,
    family: rpc.family,
    rpcCalls: rpc.calls,
  };
}

/**
 * Turn loaded wallet records into the response payload: relationships, groups,
 * the graph, the per-wallet rows and the signals. Pure, so the mock fixtures
 * and the unit tests build exactly what the API returns.
 */
export function composeMulti(wallets, { requested = wallets.length, depth = FUND_DEPTH } = {}) {
  const { pairs, sharedFunders, bridges, groups } = buildRelations(wallets);
  const graph = buildGraph({ wallets, pairs, sharedFunders, bridges, groups });
  const risk = buildRisk({ wallets, pairs, sharedFunders, groups, bridges });

  const groupOf = new Map();
  for (const group of groups) for (const wallet of group.wallets) groupOf.set(wallet, group);

  const linkCount = new Map();
  for (const pair of pairs) {
    linkCount.set(pair.a, (linkCount.get(pair.a) || 0) + 1);
    linkCount.set(pair.b, (linkCount.get(pair.b) || 0) + 1);
  }

  const rows = wallets.map((wallet) => {
    const group = groupOf.get(wallet.address);
    const l1 = wallet.funders.find((f) => f.depth === 1) || null;
    const l2 = wallet.funders.find((f) => f.depth === 2) || null;
    return {
      address: wallet.address,
      ...wallet.summary,
      l1Funder: l1?.address || null,
      l1Value: l1?.value ?? null,
      l1Block: l1?.block ?? null,
      l1Ts: l1?.ts ?? null,
      l1Hash: l1?.hash || null,
      l2Funder: l2?.address || null,
      l2Value: l2?.value ?? null,
      l2Block: l2?.block ?? null,
      depthReached: wallet.funders.length,
      links: linkCount.get(wallet.address) || 0,
      group: group?.id || null,
      colorIndex: group?.colorIndex ?? null,
      partial: !!wallet.partial,
      skipped: !!wallet.skipped,
    };
  });

  const totals = rows.reduce(
    (acc, row) => ({
      inValue: acc.inValue + (row.inValue || 0),
      outValue: acc.outValue + (row.outValue || 0),
      txCount: acc.txCount + (row.txCount || 0),
      balance: acc.balance + (row.nativeBalance || 0),
    }),
    { inValue: 0, outValue: 0, txCount: 0, balance: 0 }
  );

  const tightest = sharedFunders
    .filter((f) => f.spanBlocks !== null)
    .reduce((best, f) => (best === null || f.spanBlocks < best ? f.spanBlocks : best), null);

  return {
    mode: 'multi',
    addresses: wallets.map((wallet) => wallet.address),
    requested,
    scannedAt: Date.now(),
    truncated: wallets.some((w) => w.partial),
    depth,
    maxWallets: MAX_WALLETS,
    summary: {
      walletCount: wallets.length,
      scannedCount: wallets.filter((w) => !w.skipped).length,
      skippedCount: wallets.filter((w) => w.skipped).length,
      linkedCount: risk.linkedCount,
      isolatedCount: wallets.length - risk.linkedCount,
      pairCount: pairs.length,
      groupCount: groups.length,
      sharedFunderCount: sharedFunders.length,
      directPairCount: pairs.filter((p) => p.types.includes('direct')).length,
      funderPairCount: pairs.filter((p) => p.types.includes('funder')).length,
      sharedFunderPairCount: pairs.filter((p) => p.types.includes('shared-funder')).length,
      bridgeCount: bridges.length,
      tightestWindow: tightest,
      inValue: round(totals.inValue, 6),
      outValue: round(totals.outValue, 6),
      netFlow: round(totals.inValue - totals.outValue, 6),
      txCount: totals.txCount,
      nativeBalance: round(totals.balance, 8),
    },
    wallets: rows,
    pairs,
    sharedFunders,
    bridges,
    groups,
    graph,
    risk,
  };
}
