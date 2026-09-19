/**
 * Solana analyzer.
 *
 * There is no indexed transfer API here, so everything is reconstructed from
 * two primitives: the signature list for an address, and the balance deltas
 * inside each transaction. That difference sets the shape of this module:
 *
 *   - History is read newest first and paginated backwards, so "first seen" is
 *     the oldest signature the scan reached, not necessarily the account's
 *     first. Whenever the walk stops at its cap the result says so, and age is
 *     reported as a lower bound rather than a fact.
 *   - Counterparties come from a sample of recent transactions, not the whole
 *     history. A Solana wallet's counterparty list is therefore "who it dealt
 *     with lately", which is weaker than the EVM side and is labelled as such.
 *
 * The response shape matches the EVM analyzers exactly, so the frontend never
 * branches on chain family.
 */

import { pool } from './rpc.js';
import { gini, histogram, riskBand, riskScore, round } from './util.js';

const LAMPORTS = 1e9;
const SYSTEM_PROGRAM = '11111111111111111111111111111111';

/** Sampling budgets. Solana costs one RPC call per transaction inspected. */
const WALLET_SAMPLE = 26;
const MULTI_SAMPLE = 10;
const SIG_PAGE = 1000;
const SIG_PAGES = 2;
const SIBLING_SAMPLE = 26;

// ---------- Pure parsing ----------

/**
 * Account keys in index order, including the addresses a versioned transaction
 * loaded from an address table. The order matters: pre/postBalances are indexed
 * by it, and loaded writable keys come before loaded readonly ones.
 */
export function accountList(tx) {
  const message = tx?.transaction?.message || {};
  const statics = (message.accountKeys || []).map((key) =>
    typeof key === 'string' ? key : key?.pubkey
  );
  const loaded = tx?.meta?.loadedAddresses || {};
  return [...statics, ...(loaded.writable || []), ...(loaded.readonly || [])].filter(Boolean);
}

/**
 * Native balance change per account, in SOL.
 *
 * The fee payer's raw delta includes the fee it paid, which is not value it
 * moved to anyone, so `deltaExFee` takes it back out - that is the number that
 * describes a transfer.
 */
export function balanceDeltas(tx) {
  const keys = accountList(tx);
  const pre = tx?.meta?.preBalances || [];
  const post = tx?.meta?.postBalances || [];
  const fee = (tx?.meta?.fee || 0) / LAMPORTS;

  return keys.map((address, index) => {
    const delta = ((post[index] ?? 0) - (pre[index] ?? 0)) / LAMPORTS;
    return {
      address,
      index,
      delta,
      // Index 0 is always the fee payer on Solana.
      deltaExFee: index === 0 ? delta + fee : delta,
      pre: (pre[index] ?? 0) / LAMPORTS,
      post: (post[index] ?? 0) / LAMPORTS,
    };
  });
}

/** SPL token balance changes, keyed by owner and mint. */
export function tokenDeltas(tx) {
  const before = new Map();
  for (const entry of tx?.meta?.preTokenBalances || []) {
    before.set(`${entry.accountIndex}`, entry);
  }
  const out = [];
  for (const entry of tx?.meta?.postTokenBalances || []) {
    const prior = before.get(`${entry.accountIndex}`);
    const delta =
      Number(entry.uiTokenAmount?.uiAmount || 0) - Number(prior?.uiTokenAmount?.uiAmount || 0);
    if (!delta) continue;
    out.push({ owner: entry.owner, mint: entry.mint, delta: round(delta, 9) });
    before.delete(`${entry.accountIndex}`);
  }
  // A balance that existed before and is gone after is a full debit.
  for (const entry of before.values()) {
    const amount = Number(entry.uiTokenAmount?.uiAmount || 0);
    if (amount) out.push({ owner: entry.owner, mint: entry.mint, delta: round(-amount, 9) });
  }
  return out;
}

/**
 * What one transaction did for one wallet: how much native value it gained or
 * lost, and the single account on the other side of that move - the one whose
 * balance moved furthest the other way.
 */
export function classifyTransaction(tx, self) {
  const deltas = balanceDeltas(tx);
  const mine = deltas.find((entry) => entry.address === self);
  if (!mine) return null;

  const value = mine.deltaExFee;
  const direction = value > 0 ? 'in' : value < 0 ? 'out' : 'none';

  let counterparty = null;
  if (direction !== 'none') {
    const others = deltas.filter(
      (entry) => entry.address !== self && entry.address !== SYSTEM_PROGRAM && entry.deltaExFee
    );
    // The other side of a credit is whoever was debited, and the other way round.
    const wanted = others.filter((entry) =>
      direction === 'in' ? entry.deltaExFee < 0 : entry.deltaExFee > 0
    );
    const ranked = (wanted.length ? wanted : others).sort(
      (a, b) => Math.abs(b.deltaExFee) - Math.abs(a.deltaExFee)
    );
    counterparty = ranked[0]?.address || null;
  }

  return {
    signature: tx?.transaction?.signatures?.[0] || null,
    slot: tx?.slot || null,
    ts: tx?.blockTime ? tx.blockTime * 1000 : null,
    fee: (tx?.meta?.fee || 0) / LAMPORTS,
    failed: !!tx?.meta?.err,
    value: round(Math.abs(value), 9),
    direction,
    counterparty,
    tokens: tokenDeltas(tx).filter((entry) => entry.owner === self),
  };
}

/** Who paid into this wallet in its earliest indexed transaction. */
export function fundingFromTransaction(tx, self) {
  const classified = classifyTransaction(tx, self);
  if (!classified || classified.direction !== 'in' || !classified.counterparty) return null;
  return {
    from: classified.counterparty,
    value: classified.value,
    asset: 'SOL',
    block: classified.slot,
    hash: classified.signature,
    ts: classified.ts,
  };
}

// ---------- RPC helpers ----------

function signatureParams(address, { limit = SIG_PAGE, before } = {}) {
  const options = { limit };
  if (before) options.before = before;
  return [address, options];
}

/** Signatures newest first, walked backwards until the cap or the end. */
async function signatureHistory(rpc, address, { pages = SIG_PAGES, limit = SIG_PAGE } = {}) {
  const all = [];
  let before;
  let truncated = false;

  for (let page = 0; page < pages; page++) {
    if (rpc.deadline.expired(4000)) {
      truncated = true;
      break;
    }
    const batch = await rpc.soft('getSignaturesForAddress', signatureParams(address, { limit, before }));
    const rows = batch || [];
    all.push(...rows);
    if (rows.length < limit) return { signatures: all, truncated };
    before = rows[rows.length - 1]?.signature;
    if (!before) break;
    if (page === pages - 1) truncated = true;
  }

  return { signatures: all, truncated };
}

function getTransaction(rpc, signature) {
  return rpc.soft('getTransaction', [
    signature,
    { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' },
  ]);
}

async function sampleTransactions(rpc, signatures, concurrency = 6) {
  const fetched = await pool(signatures, concurrency, (signature) => getTransaction(rpc, signature));
  return fetched.filter(Boolean);
}

// ---------- Wallet loading ----------

/**
 * One wallet's native picture: balance, activity window, funding and the
 * counterparties visible in the sampled transactions.
 */
export async function loadSvmWallet(rpc, address, { sample = WALLET_SAMPLE, pages = SIG_PAGES } = {}) {
  const [lamports, history] = await Promise.all([
    rpc.soft('getBalance', [address]),
    signatureHistory(rpc, address, { pages }),
  ]);

  const signatures = history.signatures;
  const newest = signatures[0] || null;
  const oldest = signatures[signatures.length - 1] || null;

  // The oldest signature is the funding candidate; the newest ones describe how
  // the wallet behaves now. Both matter, so sample from each end.
  const wanted = [
    ...signatures.slice(0, sample).map((row) => row.signature),
    ...(oldest && signatures.length > sample ? [oldest.signature] : []),
  ];
  const transactions = await sampleTransactions(rpc, [...new Set(wanted)]);

  const classified = transactions
    .map((tx) => classifyTransaction(tx, address))
    .filter(Boolean)
    .sort((a, b) => (a.slot || 0) - (b.slot || 0));

  const oldestTx = transactions.find(
    (tx) => (tx?.transaction?.signatures?.[0] || null) === oldest?.signature
  );
  const funding = oldestTx ? fundingFromTransaction(oldestTx, address) : null;

  const counterparties = aggregateSvm(classified);
  const inValue = classified.filter((t) => t.direction === 'in').reduce((sum, t) => sum + t.value, 0);
  const outValue = classified.filter((t) => t.direction === 'out').reduce((sum, t) => sum + t.value, 0);

  return {
    address,
    balance: lamports?.value !== undefined ? round(lamports.value / LAMPORTS, 9) : null,
    signatureCount: signatures.length,
    // Every number below is computed from the sample, not the whole history.
    sampled: classified.length,
    historyTruncated: history.truncated,
    firstTs: oldest?.blockTime ? oldest.blockTime * 1000 : null,
    firstSlot: oldest?.slot || null,
    lastTs: newest?.blockTime ? newest.blockTime * 1000 : null,
    lastSlot: newest?.slot || null,
    funding,
    counterparties,
    transactions: classified,
    inValue: round(inValue, 9),
    outValue: round(outValue, 9),
  };
}

function aggregateSvm(classified) {
  const map = new Map();
  for (const tx of classified) {
    if (!tx.counterparty || tx.direction === 'none') continue;
    const entry = map.get(tx.counterparty) || {
      address: tx.counterparty,
      inValue: 0,
      outValue: 0,
      inCount: 0,
      outCount: 0,
      firstBlock: tx.slot,
      lastBlock: tx.slot,
      firstTs: tx.ts,
      lastTs: tx.ts,
      assets: new Set(['SOL']),
    };
    if (tx.direction === 'in') {
      entry.inValue += tx.value;
      entry.inCount++;
    } else {
      entry.outValue += tx.value;
      entry.outCount++;
    }
    if (tx.slot && tx.slot < entry.firstBlock) {
      entry.firstBlock = tx.slot;
      entry.firstTs = tx.ts;
    }
    if (tx.slot > entry.lastBlock) {
      entry.lastBlock = tx.slot;
      entry.lastTs = tx.ts;
    }
    map.set(tx.counterparty, entry);
  }

  return [...map.values()]
    .map((entry) => ({
      address: entry.address,
      inValue: round(entry.inValue, 9),
      outValue: round(entry.outValue, 9),
      net: round(entry.inValue - entry.outValue, 9),
      volume: round(entry.inValue + entry.outValue, 9),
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

/** Walk the funding chain back, one transaction lookup per hop. */
export async function traceSvmFunding(rpc, address, maxDepth = 2) {
  const chain = [];
  const seen = new Set([address]);
  let cursor = address;

  for (let depth = 1; depth <= maxDepth; depth++) {
    if (rpc.deadline.expired(6000)) break;
    const history = await signatureHistory(rpc, cursor, { pages: 1 });
    const oldest = history.signatures[history.signatures.length - 1];
    if (!oldest) break;
    const tx = await getTransaction(rpc, oldest.signature);
    const funding = tx ? fundingFromTransaction(tx, cursor) : null;
    if (!funding || !funding.from || seen.has(funding.from)) break;
    chain.push({ depth, wallet: cursor, funder: funding.from, ...funding });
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

/** Other wallets the same source paid, from a sample of its recent activity. */
async function svmSiblings(rpc, source, exclude, limit = 40) {
  if (!source || rpc.deadline.expired(9000)) return [];
  const history = await signatureHistory(rpc, source, { pages: 1 });
  const signatures = history.signatures.slice(0, SIBLING_SAMPLE).map((row) => row.signature);
  const transactions = await sampleTransactions(rpc, signatures, 5);

  const byWallet = new Map();
  for (const tx of transactions) {
    const classified = classifyTransaction(tx, source);
    if (!classified || classified.direction !== 'out' || !classified.counterparty) continue;
    if (classified.counterparty === exclude) continue;
    const entry = byWallet.get(classified.counterparty) || {
      address: classified.counterparty,
      value: 0,
      txCount: 0,
      firstBlock: classified.slot,
      firstTs: classified.ts,
    };
    entry.value += classified.value;
    entry.txCount++;
    if (classified.slot && classified.slot < entry.firstBlock) {
      entry.firstBlock = classified.slot;
      entry.firstTs = classified.ts;
    }
    byWallet.set(classified.counterparty, entry);
  }

  return [...byWallet.values()]
    .sort((a, b) => a.firstBlock - b.firstBlock)
    .slice(0, limit)
    .map((entry) => ({ ...entry, value: round(entry.value, 9) }));
}

// ---------- Wallet mode ----------

export async function analyzeSvmWallet(rpc, address, { depth = 2 } = {}) {
  const wallet = await loadSvmWallet(rpc, address);
  const funding = await traceSvmFunding(rpc, address, depth);

  const l1Source = funding.chain[0]?.funder || null;
  const l2Source = funding.chain[1]?.funder || null;

  const [l1Siblings, l2Siblings] = await Promise.all([
    svmSiblings(rpc, l1Source, address),
    rpc.deadline.expired(12000) ? Promise.resolve([]) : svmSiblings(rpc, l2Source, address, 24),
  ]);

  const siblingBlocks = l1Siblings.map((s) => s.firstBlock).filter(Boolean);
  const ownBlock = funding.chain[0]?.block || 0;
  const window = [...siblingBlocks, ownBlock].filter(Boolean);
  const span = window.length > 1 ? Math.max(...window) - Math.min(...window) : null;
  // Slots are ~400ms, so the EVM block window does not transfer; 500 slots is
  // about three minutes, which is the same "scripted" claim in Solana units.
  const tightWindow = span !== null && span <= 500 && l1Siblings.length >= 2 ? span : null;

  const summary = {
    nativeBalance: wallet.balance,
    inValue: wallet.inValue,
    outValue: wallet.outValue,
    netFlow: round(wallet.inValue - wallet.outValue, 9),
    txCount: wallet.signatureCount,
    sampledTxCount: wallet.sampled,
    nativeTxCount: wallet.sampled,
    tokenTxCount: wallet.transactions.filter((t) => t.tokens.length).length,
    inboundCount: wallet.transactions.filter((t) => t.direction === 'in').length,
    outboundCount: wallet.transactions.filter((t) => t.direction === 'out').length,
    counterpartyCount: wallet.counterparties.length,
    tokenCount: new Set(wallet.transactions.flatMap((t) => t.tokens.map((token) => token.mint))).size,
    firstBlock: wallet.firstSlot,
    lastBlock: wallet.lastSlot,
    firstTs: wallet.firstTs,
    lastTs: wallet.lastTs,
    firstTsExact: !wallet.historyTruncated,
    chainHead: null,
    counterpartyConcentration: gini(wallet.counterparties.map((c) => c.volume)),
  };

  const tokens = aggregateSvmTokens(wallet.transactions);

  const nodes = [
    { id: address, kind: 'target', label: 'TARGET', depth: 0, value: summary.inValue },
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
    ...wallet.counterparties.slice(0, 14).map((c) => ({
      id: c.address,
      kind: c.direction === 'out' ? 'outflow' : 'inflow',
      label: c.direction.toUpperCase(),
      depth: 1,
      value: c.volume,
    })),
  ];

  const seen = new Set();
  const uniqueNodes = nodes.filter((node) => {
    if (!node.id || seen.has(node.id)) return false;
    seen.add(node.id);
    return true;
  });

  const links = [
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
    ...wallet.counterparties.slice(0, 14).map((c) => ({
      source: c.direction === 'out' ? address : c.address,
      target: c.direction === 'out' ? c.address : address,
      value: c.volume,
      kind: c.direction === 'out' ? 'outflow' : 'inflow',
      block: c.lastBlock,
    })),
  ].filter(
    (link) => link.source && link.target && link.source !== link.target && seen.has(link.source) && seen.has(link.target)
  );

  const siblings = { l1: l1Siblings, l2: l2Siblings, tightWindow };

  return {
    mode: 'wallet',
    chain: rpc.chain.id,
    family: 'svm',
    address,
    scannedAt: Date.now(),
    truncated: wallet.historyTruncated,
    sampled: {
      transactions: wallet.sampled,
      of: wallet.signatureCount,
      note: 'Solana history is read transaction by transaction, so flows and counterparties come from a sample of this wallet’s signatures, not its whole history.',
    },
    summary,
    funding: {
      ...funding,
      l1Source,
      l2Source,
      firstFunding: funding.chain[0]
        ? {
            from: funding.chain[0].funder,
            value: funding.chain[0].value,
            asset: 'SOL',
            block: funding.chain[0].block,
            hash: funding.chain[0].hash,
            ts: funding.chain[0].ts,
          }
        : null,
    },
    siblings,
    counterparties: wallet.counterparties.slice(0, 150),
    tokens,
    transfers: wallet.transactions.slice(-400).map((tx) => ({
      from: tx.direction === 'in' ? tx.counterparty : address,
      to: tx.direction === 'in' ? address : tx.counterparty,
      value: tx.value,
      asset: 'SOL',
      category: tx.tokens.length ? 'spl' : 'native',
      contract: '',
      block: tx.slot,
      hash: tx.signature,
      ts: tx.ts,
      direction: tx.direction === 'in' ? 'in' : 'out',
    })),
    timeline: histogram(
      wallet.transactions.map((tx) => ({
        block: tx.slot,
        value: tx.value,
        direction: tx.direction === 'in' ? 'in' : 'out',
        wallet: tx.counterparty,
      }))
    ),
    graph: { nodes: uniqueNodes, links },
    risk: buildSvmRisk({ funding, siblings, summary, wallet }),
    rpcCalls: rpc.calls,
  };
}

function aggregateSvmTokens(transactions) {
  const map = new Map();
  for (const tx of transactions) {
    for (const token of tx.tokens) {
      const entry = map.get(token.mint) || {
        contract: token.mint,
        symbol: `${token.mint.slice(0, 4)}..${token.mint.slice(-4)}`,
        inValue: 0,
        outValue: 0,
        txCount: 0,
        counterparties: new Set(),
        firstBlock: tx.slot,
        lastBlock: tx.slot,
      };
      if (token.delta > 0) entry.inValue += token.delta;
      else entry.outValue += Math.abs(token.delta);
      entry.txCount++;
      if (tx.counterparty) entry.counterparties.add(tx.counterparty);
      entry.firstBlock = Math.min(entry.firstBlock, tx.slot || entry.firstBlock);
      entry.lastBlock = Math.max(entry.lastBlock, tx.slot || entry.lastBlock);
      map.set(token.mint, entry);
    }
  }
  return [...map.values()]
    .map((entry) => ({
      ...entry,
      inValue: round(entry.inValue, 9),
      outValue: round(entry.outValue, 9),
      balance: round(entry.inValue - entry.outValue, 9),
      counterparties: entry.counterparties.size,
    }))
    .sort((a, b) => b.txCount - a.txCount);
}

function buildSvmRisk({ funding, siblings, summary, wallet }) {
  const flags = [];

  if (!funding.chain.length) {
    flags.push({
      id: 'no-funding',
      severity: 'low',
      label: 'No funding transaction found',
      detail: 'The oldest transaction this scan reached did not credit the wallet with SOL.',
    });
  }
  if (siblings.l1.length >= 5) {
    flags.push({
      id: 'sibling-cluster',
      severity: 'high',
      label: `${siblings.l1.length} wallets were paid by the same source`,
      detail: 'One source paying many wallets is the standard bundling pattern.',
    });
  } else if (siblings.l1.length >= 2) {
    flags.push({
      id: 'sibling-pair',
      severity: 'medium',
      label: `${siblings.l1.length} sibling wallets from the same source`,
      detail: 'These wallets were funded by the same address and may be operated together.',
    });
  }
  if (siblings.tightWindow !== null && siblings.tightWindow !== undefined) {
    flags.push({
      id: 'time-cluster',
      severity: 'high',
      label: `Sibling wallets funded within ${siblings.tightWindow} slots`,
      detail: 'A few hundred slots is a couple of minutes - near-simultaneous funding is scripted.',
    });
  }
  if (summary.counterpartyCount === 1 && summary.sampledTxCount > 3) {
    flags.push({
      id: 'single-counterparty',
      severity: 'medium',
      label: 'Deals with a single counterparty',
      detail: 'Every sampled transaction moved value with one address - typical of a relay wallet.',
    });
  }
  if (wallet.historyTruncated) {
    flags.push({
      id: 'partial-history',
      severity: 'low',
      label: 'History is longer than this scan could read',
      detail: 'Age is a lower bound and the flows below come from a sample of recent signatures.',
    });
  }

  const score = riskScore(flags);
  return { flags, score, band: riskBand(score) };
}

// ---------- Multi mode ----------

/** The record shape multi-wallet analysis consumes, built the Solana way. */
export async function loadSvmWalletRecord(rpc, address, { sample = MULTI_SAMPLE } = {}) {
  if (rpc.deadline.expired(8000)) {
    return {
      address,
      partial: true,
      skipped: true,
      counterparties: [],
      funders: [],
      summary: emptySvmSummary(),
    };
  }

  const wallet = await loadSvmWallet(rpc, address, { sample, pages: 1 });
  const funding = await traceSvmFunding(rpc, address, 2);

  return {
    address,
    partial: wallet.historyTruncated,
    counterparties: wallet.counterparties,
    funders: funding.chain.map((hop) => ({
      depth: hop.depth,
      address: hop.funder,
      value: hop.value,
      asset: 'SOL',
      block: hop.block,
      hash: hop.hash,
      ts: hop.ts,
    })),
    summary: {
      nativeBalance: wallet.balance,
      inValue: wallet.inValue,
      outValue: wallet.outValue,
      netFlow: round(wallet.inValue - wallet.outValue, 9),
      txCount: wallet.signatureCount,
      counterpartyCount: wallet.counterparties.length,
      firstBlock: wallet.firstSlot,
      lastBlock: wallet.lastSlot,
      firstTs: wallet.firstTs,
      lastTs: wallet.lastTs,
      firstTsExact: !wallet.historyTruncated,
    },
  };
}

function emptySvmSummary() {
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
