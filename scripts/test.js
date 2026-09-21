/**
 * Unit tests for the analysis logic that is easy to get quietly wrong:
 * swap-leg classification, PNL valuation and the cumulative rollups.
 *
 *   node --test scripts/test.js
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';

import { Deadline, Rpc } from '../api/_lib/rpc.js';
import health from '../api/health.js';

import { classifyLegs, rollup, valueTrader } from '../api/_lib/trades.js';
import { analyzeMulti, buildRelations, composeMulti } from '../api/_lib/multi.js';
import {
  accountList,
  balanceDeltas,
  classifyTransaction,
  fundingFromTransaction,
  tokenDeltas,
} from '../api/_lib/solana.js';
import { buildScanRows } from '../api/_lib/db.js';
import {
  aggregateHoldings,
  parseEvmTokenBalances,
  parseSplAccounts,
  toUnits,
  totalBalances,
  valueWallet,
} from '../api/_lib/balances.js';
import { isTraceId, newTraceId, traceTime } from '../api/_lib/trace.js';
import {
  explorerPaths,
  getChain,
  isChain,
  isValidAddress,
  normalizeAddress as normalizeChainAddress,
  publicChains,
} from '../api/_lib/chains.js';
import { addressHint, age } from '../assets/js/format.js';
import { gini, hhi, histogram, isBurn, pct, round } from '../api/_lib/util.js';
import {
  mergeWallets,
  parseWalletCsv,
  parseWalletList,
  summarizeWallets,
} from '../assets/js/walletlist.js';

const TOKEN = '0xtoken000000000000000000000000000000token';
const WALLET = '0xwallet00000000000000000000000000000wallet';
const WETH = '0xweth0000000000000000000000000000000000weth';
const POOL = '0xpool0000000000000000000000000000000000pool';
const EXIT = '0xexit0000000000000000000000000000000000exit';

const transfer = ({ hash, contract = '', value, to = '', from = '', block = 100 }) => ({
  hash,
  value,
  to,
  from,
  blockNum: `0x${block.toString(16)}`,
  rawContract: { address: contract },
});

test('classifyLegs treats a same-tx outflow as the purchase leg', () => {
  const legs = classifyLegs({
    sent: [transfer({ hash: '0xbuy', contract: WETH, value: 2, to: POOL })],
    received: [],
    inHashes: new Set(['0xbuy']),
    outHashes: new Set(),
    token: TOKEN,
    wallet: WALLET,
    pools: new Set([POOL]),
  });

  assert.equal(legs.buyLegs.get(WETH), 2);
  assert.equal(legs.exits.size, 0, 'a purchase must not be counted as a withdrawal');
});

test('classifyLegs treats a same-tx inflow as the sale leg', () => {
  const legs = classifyLegs({
    sent: [],
    received: [transfer({ hash: '0xsell', contract: WETH, value: 5, from: POOL })],
    inHashes: new Set(),
    outHashes: new Set(['0xsell']),
    token: TOKEN,
    wallet: WALLET,
    pools: new Set([POOL]),
  });

  assert.equal(legs.sellLegs.get(WETH), 5);
});

test('classifyLegs records unrelated outflows as exit wallets, and never pools', () => {
  const legs = classifyLegs({
    sent: [
      transfer({ hash: '0xout', contract: '', value: 1.5, to: EXIT }),
      transfer({ hash: '0xpool', contract: '', value: 9, to: POOL }),
      transfer({ hash: '0xburn', contract: '', value: 3, to: '0x000000000000000000000000000000000000dead' }),
    ],
    received: [],
    inHashes: new Set(),
    outHashes: new Set(),
    token: TOKEN,
    wallet: WALLET,
    pools: new Set([POOL]),
  });

  assert.deepEqual([...legs.exits.keys()], [EXIT]);
  assert.equal(legs.exits.get(EXIT).assets.get(''), 1.5);
});

test('classifyLegs ignores outflows from before the wallet touched the token', () => {
  const legs = classifyLegs({
    sent: [
      transfer({ hash: '0xold', contract: '', value: 100, to: EXIT, block: 50 }),
      transfer({ hash: '0xnew', contract: '', value: 2, to: EXIT, block: 500 }),
    ],
    received: [],
    inHashes: new Set(),
    outHashes: new Set(),
    token: TOKEN,
    wallet: WALLET,
    pools: new Set(),
    sinceBlock: 100,
  });

  assert.equal(
    legs.exits.get(EXIT).assets.get(''),
    2,
    'unrelated history before the wallet held this token is not an exit'
  );
});

test('classifyLegs ignores the scanned token itself on both sides', () => {
  const legs = classifyLegs({
    sent: [transfer({ hash: '0xsell', contract: TOKEN, value: 1000, to: POOL })],
    received: [transfer({ hash: '0xbuy', contract: TOKEN, value: 1000, from: POOL })],
    inHashes: new Set(['0xbuy']),
    outHashes: new Set(['0xsell']),
    token: TOKEN,
    wallet: WALLET,
    pools: new Set([POOL]),
  });

  assert.equal(legs.buyLegs.size, 0);
  assert.equal(legs.sellLegs.size, 0);
});

const prices = new Map([[WETH, { usd: 2000, liquidityUsd: 1e6 }]]);

test('valueTrader computes pnl as realized plus holdings minus invested', () => {
  const result = valueTrader({
    legs: {
      buyLegs: new Map([[WETH, 1]]), // $2,000 in
      sellLegs: new Map([[WETH, 0.75]]), // $1,500 realized
      exits: new Map(),
    },
    remaining: 500, // 500 tokens still held
    tokenUsd: 2, // worth $1,000
    prices,
    nativeUsd: 2000,
  });

  assert.equal(result.investedUsd, 2000);
  assert.equal(result.realizedUsd, 1500);
  assert.equal(result.currentValueUsd, 1000);
  assert.equal(result.pnlUsd, 500);
  assert.equal(result.pnlPct, 25);
});

test('valueTrader reports null rather than a misleading zero when nothing is priced', () => {
  const result = valueTrader({
    legs: { buyLegs: new Map([['0xunknown', 5]]), sellLegs: new Map(), exits: new Map() },
    remaining: 100,
    tokenUsd: null,
    prices: new Map(),
    nativeUsd: null,
  });

  assert.equal(result.investedUsd, null);
  assert.equal(result.currentValueUsd, null);
  assert.equal(result.pnlUsd, null, 'unpriced legs must not read as break-even');
});

test('valueTrader values native legs with the native price', () => {
  const result = valueTrader({
    legs: { buyLegs: new Map([['', 2]]), sellLegs: new Map(), exits: new Map() },
    remaining: 0,
    tokenUsd: 0,
    prices: new Map(),
    nativeUsd: 1500,
  });

  assert.equal(result.investedUsd, 3000);
  assert.equal(result.pnlUsd, -3000);
});

test('a wallet that sold with no visible proceeds reports no pnl, not a total loss', () => {
  const result = valueTrader({
    legs: { buyLegs: new Map([[WETH, 1]]), sellLegs: new Map(), exits: new Map() },
    remaining: 0,
    tokensOut: 5000, // it sold, but the proceeds leg was never indexed
    tokenUsd: 2,
    prices,
    nativeUsd: 2000,
  });

  assert.equal(result.investedUsd, 2000);
  assert.equal(result.pnlUsd, null, 'unknown proceeds must not read as -100%');
  assert.equal(result.pnlBasis, 'proceeds-unknown');
});

test('a holder that never sold still gets a complete pnl', () => {
  const result = valueTrader({
    legs: { buyLegs: new Map([[WETH, 1]]), sellLegs: new Map(), exits: new Map() },
    remaining: 2000,
    tokensOut: 0,
    tokenUsd: 2,
    prices,
    nativeUsd: 2000,
  });

  assert.equal(result.pnlBasis, 'complete');
  assert.equal(result.pnlUsd, 2000);
});

test('rollup reports unknown proceeds as null, not zero', () => {
  const totals = rollup([
    { investedUsd: 100, realizedUsd: null, currentValueUsd: 250, pnlUsd: 150 },
  ]);
  assert.equal(totals.realizedUsd, null, 'no priced sale anywhere means unknown');
  assert.equal(totals.investedUsd, 100);
});

test('rollup sums only priced traders and counts winners and losers', () => {
  const totals = rollup([
    { investedUsd: 100, realizedUsd: 150, currentValueUsd: 0, pnlUsd: 50 },
    { investedUsd: 200, realizedUsd: 0, currentValueUsd: 120, pnlUsd: -80 },
    { investedUsd: null, realizedUsd: null, currentValueUsd: null, pnlUsd: null },
  ]);

  assert.equal(totals.walletCount, 3);
  assert.equal(totals.priced, 2);
  assert.equal(totals.investedUsd, 300);
  assert.equal(totals.pnlUsd, -30);
  assert.equal(totals.winners, 1);
  assert.equal(totals.losers, 1);
});

test('rollup nulls every USD total when no trader could be priced', () => {
  const totals = rollup([{ pnlUsd: null }, { pnlUsd: undefined }]);
  assert.equal(totals.pnlUsd, null);
  assert.equal(totals.investedUsd, null);
  assert.equal(totals.pnlPct, null);
});

test('rollup still reports token movement when no pnl can be computed', () => {
  const totals = rollup([
    { pnlUsd: null, tokensIn: 500, tokensOut: 400, remaining: 100, withdrawnUsd: 1200 },
    { pnlUsd: null, tokensIn: 300, tokensOut: 300, remaining: 0, withdrawnUsd: 800 },
  ]);

  assert.equal(totals.pnlUsd, null, 'no priced position means no pnl');
  assert.equal(totals.tokensIn, 800, 'token movement is a ledger fact and always known');
  assert.equal(totals.tokensOut, 700);
  assert.equal(totals.remaining, 100);
  assert.equal(totals.withdrawnUsd, 2000, 'value moved out is provable independent of pnl');
});

test('concentration metrics behave at the edges', () => {
  assert.equal(gini([]), 0);
  assert.equal(gini([5]), 1, 'a single holder owns everything');
  assert.ok(gini([1, 1, 1, 1]) < 0.01, 'an even split is near zero');
  assert.ok(gini([1, 1, 1, 97]) > 0.6, 'one whale pushes it high');
  assert.equal(hhi([100]), 10000);
  assert.equal(pct(1, 0), null, 'no division by a zero denominator');
  assert.equal(round(Number.NaN), null);
});

test('isBurn catches the standard sinks only', () => {
  assert.ok(isBurn('0x0000000000000000000000000000000000000000'));
  assert.ok(isBurn('0x000000000000000000000000000000000000dEaD'), 'case-insensitive');
  assert.ok(!isBurn(WALLET));
});

test('histogram buckets by block and splits direction', () => {
  const buckets = histogram(
    [
      { block: 100, value: 5, direction: 'in', wallet: 'a' },
      { block: 200, value: 3, direction: 'out', wallet: 'b' },
    ],
    4
  );

  assert.equal(buckets.length, 4);
  assert.equal(buckets[0].inValue, 5);
  assert.equal(buckets[3].outValue, 3);
  assert.deepEqual(histogram([], 4), [], 'no events means no chart');
});

// ---------- Multi-wallet relationships ----------

const A = '0xaaaa000000000000000000000000000000000001';
const B = '0xbbbb000000000000000000000000000000000002';
const C = '0xcccc000000000000000000000000000000000003';
const FUNDER = '0xf000000000000000000000000000000000000001';
const DEEP = '0xf000000000000000000000000000000000000002';
const EXCHANGE = '0xe000000000000000000000000000000000000001';

const cp = (address, extra = {}) => ({
  address,
  inValue: 0,
  outValue: 0,
  inCount: 0,
  outCount: 0,
  volume: 0,
  txCount: 1,
  firstBlock: 100,
  lastBlock: 100,
  assets: ['ETH'],
  ...extra,
});

const wallet = (address, { funders = [], counterparties = [] } = {}) => ({
  address,
  partial: false,
  counterparties,
  funders,
  summary: {
    nativeBalance: 0,
    inValue: 0,
    outValue: 0,
    netFlow: 0,
    txCount: counterparties.length,
    counterpartyCount: counterparties.length,
    firstBlock: 100,
    lastBlock: 100,
    firstTs: null,
    lastTs: null,
  },
});

const funder = (address, depth, block) => ({
  depth,
  address,
  value: 1,
  asset: 'ETH',
  block,
  hash: `0xhash${depth}`,
  ts: null,
});

test('a direct transfer between two submitted wallets is a relationship', () => {
  const { pairs } = buildRelations([
    wallet(A, { counterparties: [cp(B, { outValue: 3, volume: 3, outCount: 1 })] }),
    wallet(B, { counterparties: [cp(A, { inValue: 3, volume: 3, inCount: 1 })] }),
  ]);

  assert.equal(pairs.length, 1);
  const direct = pairs[0].relations.find((r) => r.type === 'direct');
  assert.equal(direct.aToB, 3, 'the A-side outflow is the A to B amount');
  assert.equal(direct.bToA, 0);
});

test('one submitted wallet funding another is reported as a funder link', () => {
  const { pairs } = buildRelations([
    wallet(A, { counterparties: [] }),
    wallet(B, { funders: [funder(A, 1, 500)] }),
  ]);

  const relation = pairs[0].relations.find((r) => r.type === 'funder');
  assert.equal(relation.funder, A);
  assert.equal(relation.funded, B);
  assert.equal(relation.depth, 1);
  assert.equal(pairs[0].strength, 95, 'a direct funder is the strongest link there is');
});

test('a shared funder links wallets and reports the funding window', () => {
  const { pairs, sharedFunders } = buildRelations([
    wallet(A, { funders: [funder(FUNDER, 1, 1000)] }),
    wallet(B, { funders: [funder(FUNDER, 1, 1120)] }),
  ]);

  const relation = pairs[0].relations.find((r) => r.type === 'shared-funder');
  assert.equal(relation.source, FUNDER);
  assert.equal(relation.spanBlocks, 120);
  assert.ok(relation.tight, '120 blocks apart is inside the tight window');
  assert.equal(sharedFunders.length, 1);
  assert.equal(sharedFunders[0].size, 2);
});

test('a shared funder reached at different depths keeps the shallowest pairing', () => {
  const { pairs } = buildRelations([
    wallet(A, { funders: [funder(FUNDER, 1, 1000), funder(DEEP, 2, 900)] }),
    wallet(B, { funders: [funder(DEEP, 1, 950), funder(FUNDER, 2, 800)] }),
  ]);

  const shared = pairs[0].relations.filter((r) => r.type === 'shared-funder');
  assert.equal(shared.length, 2, 'one relation per shared source, not per depth pair');
  for (const relation of shared) {
    assert.equal(relation.aDepth + relation.bDepth, 3, 'the shallowest match wins');
  }
});

test('shared counterparties exclude the wallets themselves and their funders', () => {
  const { pairs, bridges } = buildRelations([
    wallet(A, {
      funders: [funder(FUNDER, 1, 1000)],
      counterparties: [cp(EXCHANGE, { volume: 4 }), cp(FUNDER, { volume: 9 }), cp(B, { volume: 1 })],
    }),
    wallet(B, {
      funders: [funder(FUNDER, 1, 1000)],
      counterparties: [cp(EXCHANGE, { volume: 6 }), cp(FUNDER, { volume: 8 }), cp(A, { volume: 1 })],
    }),
  ]);

  const shared = pairs[0].relations.find((r) => r.type === 'shared-counterparty');
  assert.deepEqual(shared.addresses, [EXCHANGE], 'the funder is already reported as a shared funder');
  assert.deepEqual(
    bridges.map((b) => b.address),
    [EXCHANGE],
    'a seed wallet is never its own bridge'
  );
});

test('unrelated wallets produce no pair, no group and no shared funder', () => {
  const { pairs, groups, sharedFunders, bridges } = buildRelations([
    wallet(A, { funders: [funder(FUNDER, 1, 10)], counterparties: [cp(EXCHANGE)] }),
    wallet(B, { funders: [funder(DEEP, 1, 20)], counterparties: [cp(C)] }),
  ]);

  assert.deepEqual(pairs, []);
  assert.deepEqual(groups, []);
  assert.deepEqual(sharedFunders, []);
  assert.deepEqual(bridges, []);
});

test('groups are the connected components of the relationship graph', () => {
  const D = '0xdddd000000000000000000000000000000000004';
  const { groups } = buildRelations([
    wallet(A, { funders: [funder(FUNDER, 1, 10)] }),
    wallet(B, { funders: [funder(FUNDER, 1, 20)] }),
    // C is linked to B only, so A, B and C are one component.
    wallet(C, { counterparties: [cp(B, { outValue: 1, volume: 1, outCount: 1 })] }),
    wallet(D, { funders: [funder(DEEP, 1, 30)] }),
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].size, 3);
  assert.ok(!groups[0].wallets.includes(D), 'an unlinked wallet is not grouped');
});

test('composeMulti rolls the set up and flags a single spraying source', () => {
  const data = composeMulti([
    wallet(A, { funders: [funder(FUNDER, 1, 1000)] }),
    wallet(B, { funders: [funder(FUNDER, 1, 1010)] }),
    wallet(C, { funders: [funder(FUNDER, 1, 1020)] }),
    wallet('0xdddd000000000000000000000000000000000004', { funders: [funder(FUNDER, 1, 1030)] }),
  ]);

  assert.equal(data.mode, 'multi');
  assert.equal(data.summary.walletCount, 4);
  assert.equal(data.summary.linkedCount, 4);
  assert.equal(data.summary.pairCount, 6, 'every pair of four wallets shares the source');
  assert.equal(data.summary.tightestWindow, 30);
  assert.ok(data.risk.flags.some((flag) => flag.id === 'one-source'));
  assert.ok(data.risk.flags.some((flag) => flag.id === 'time-cluster'));
  assert.ok(data.risk.score >= 50, 'a source spraying four wallets in 30 blocks scores loudly');
  assert.equal(data.wallets[0].l1Funder, FUNDER);
  assert.ok(data.graph.nodes.some((node) => node.id === FUNDER && node.kind === 'funder'));
});

// ---------- Wallet list input ----------

test('a pasted list parses across newlines, commas and quotes', () => {
  const parsed = parseWalletList(`${A},\n "${B}" ;\t${C}\nnot-an-address`);
  assert.deepEqual(parsed.addresses, [A, B, C]);
  assert.deepEqual(parsed.invalid, ['not-an-address']);
});

test('parsing lowercases, de-duplicates and keeps input order', () => {
  const parsed = parseWalletList(`${B.toUpperCase().replace('0X', '0x')}\n${A}\n${B}`);
  assert.deepEqual(parsed.addresses, [B, A]);
  assert.equal(parsed.duplicates, 1);
});

test('a CSV is scanned in every column, headers and labels ignored', () => {
  const csv = `label,wallet,note\nteam,${A},primary\nbot,${B},secondary\n`;
  const parsed = parseWalletCsv(csv);
  assert.deepEqual(parsed.addresses, [A, B]);
  assert.ok(parsed.skipped > 0, 'non-address cells are counted, not reported as errors');
});

test('a transaction hash is never truncated into an address', () => {
  const txHash = `0x${'a'.repeat(64)}`;
  assert.deepEqual(parseWalletList(txHash).addresses, []);
  assert.deepEqual(parseWalletCsv(`hash\n${txHash}\n${A}`).addresses, [A]);
});

test('merging respects the wallet cap and reports what it dropped', () => {
  const merged = mergeWallets([A], [A, B, C], { limit: 2 });
  assert.deepEqual(merged.list, [A, B]);
  assert.equal(merged.added, 1);
  assert.equal(merged.duplicates, 1);
  assert.equal(merged.dropped, 1);
});

test('the row summary separates valid, invalid and duplicate entries', () => {
  const summary = summarizeWallets([A, '', 'oops', B, A.toUpperCase().replace('0X', '0x')]);
  assert.deepEqual(summary.valid, [A, B]);
  assert.deepEqual(summary.invalid, ['oops']);
  assert.equal(summary.duplicates.length, 1);
  assert.equal(summary.empty, 1);
});

// ---------- Solana transaction parsing ----------

const SOL_A = 'HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH';
const SOL_B = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const SOL_C = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

/** The shape getTransaction returns with jsonParsed encoding. */
const solTx = ({
  signature = '5xh',
  keys = [SOL_A, SOL_B],
  pre = [2_000_000_000, 1_000_000_000],
  post = [1_500_000_000, 1_499_995_000],
  fee = 5_000,
  slot = 250_000_000,
  blockTime = 1_700_000_000,
  loaded,
  preTokenBalances = [],
  postTokenBalances = [],
  err = null,
} = {}) => ({
  slot,
  blockTime,
  transaction: {
    signatures: [signature],
    message: { accountKeys: keys.map((pubkey) => ({ pubkey, signer: false, writable: true })) },
  },
  meta: { fee, preBalances: pre, postBalances: post, err, loadedAddresses: loaded, preTokenBalances, postTokenBalances },
});

test('balanceDeltas takes the fee back out for the fee payer only', () => {
  const deltas = balanceDeltas(solTx());
  assert.equal(deltas[0].address, SOL_A);
  assert.equal(deltas[0].delta, -0.5, 'raw delta includes the fee it paid');
  assert.equal(deltas[0].deltaExFee, -0.499995, 'the transferred amount excludes the fee');
  assert.equal(deltas[1].deltaExFee, 0.499995, 'a non-payer keeps its raw delta');
});

test('accountList appends the addresses a versioned transaction loaded', () => {
  const keys = accountList(
    solTx({ keys: [SOL_A], loaded: { writable: [SOL_B], readonly: [SOL_C] } })
  );
  assert.deepEqual(keys, [SOL_A, SOL_B, SOL_C], 'writable loaded keys come before readonly');
});

test('classifyTransaction names the account on the other side of the move', () => {
  const out = classifyTransaction(solTx(), SOL_A);
  assert.equal(out.direction, 'out');
  assert.equal(out.counterparty, SOL_B);
  assert.equal(out.value, 0.499995);

  const inbound = classifyTransaction(solTx(), SOL_B);
  assert.equal(inbound.direction, 'in');
  assert.equal(inbound.counterparty, SOL_A);
});

test('classifyTransaction picks the largest opposite move, not the first', () => {
  const tx = solTx({
    keys: [SOL_A, SOL_B, SOL_C],
    pre: [10_000_000_000, 0, 0],
    post: [1_999_995_000, 1_000_000_000, 7_000_000_000],
  });
  const out = classifyTransaction(tx, SOL_A);
  assert.equal(out.counterparty, SOL_C, 'the 7 SOL leg outweighs the 1 SOL leg');
});

test('classifyTransaction returns null for a wallet not in the transaction', () => {
  assert.equal(classifyTransaction(solTx(), SOL_C), null);
});

test('fundingFromTransaction only reports a credit, never a debit', () => {
  const tx = solTx();
  assert.equal(fundingFromTransaction(tx, SOL_A), null, 'A paid out, so A was not funded here');

  const funding = fundingFromTransaction(tx, SOL_B);
  assert.equal(funding.from, SOL_A);
  assert.equal(funding.value, 0.499995);
  assert.equal(funding.asset, 'SOL');
  assert.equal(funding.ts, 1_700_000_000_000, 'blockTime is seconds; the app works in ms');
});

test('tokenDeltas reports owner moves, including a balance emptied to nothing', () => {
  const tx = solTx({
    preTokenBalances: [
      { accountIndex: 1, owner: SOL_B, mint: 'MintX', uiTokenAmount: { uiAmount: 100 } },
      { accountIndex: 2, owner: SOL_C, mint: 'MintY', uiTokenAmount: { uiAmount: 40 } },
    ],
    postTokenBalances: [
      { accountIndex: 1, owner: SOL_B, mint: 'MintX', uiTokenAmount: { uiAmount: 250 } },
    ],
  });
  const deltas = tokenDeltas(tx);
  assert.deepEqual(deltas, [
    { owner: SOL_B, mint: 'MintX', delta: 150 },
    { owner: SOL_C, mint: 'MintY', delta: -40 },
  ]);
});

// ---------- Scan rows for the history tables ----------

test('buildScanRows keys a group by its members, not by its scan ordinal', () => {
  const members = ['0xb', '0xa', '0xc'];
  const first = buildScanRows('ft_1', {
    mode: 'multi',
    chain: 'base',
    family: 'evm',
    summary: { walletCount: 3, groupCount: 1, pairCount: 3 },
    wallets: members.map((address) => ({ address, group: 'G1', links: 2, firstTs: 1_700_000_000_000 })),
    groups: [{ id: 'G1', size: 3, wallets: members, pairCount: 3, strength: 90, sources: ['0xf'] }],
  });
  // Same wallets, different scan, different per-scan ordinal.
  const second = buildScanRows('ft_2', {
    mode: 'multi',
    chain: 'base',
    family: 'evm',
    summary: { walletCount: 3, groupCount: 1, pairCount: 3 },
    wallets: [...members].reverse().map((address) => ({ address, group: 'G2', links: 2 })),
    groups: [{ id: 'G2', size: 3, wallets: [...members].reverse(), pairCount: 3, strength: 90, sources: [] }],
  });

  assert.equal(first.groups[0].group_key, second.groups[0].group_key, 'membership is the identity');
  assert.notEqual(first.groups[0].group_id, second.groups[0].group_id);
  assert.equal(first.wallets[0].group_key, first.groups[0].group_key, 'wallet rows carry it too');
  assert.ok(first.wallets[0].first_ts instanceof Date, 'epoch ms is stored as a timestamp');
});

test('buildScanRows indexes a single-wallet scan by its subject', () => {
  const { scan, wallets, groups } = buildScanRows('ft_3', {
    mode: 'wallet',
    chain: 'solana',
    family: 'svm',
    address: SOL_A,
    summary: { firstTs: 1_700_000_000_000, nativeBalance: 4.2, txCount: 88 },
    funding: { l1Source: SOL_B, l2Source: SOL_C },
    siblings: { l1: [{ address: SOL_C }] },
    risk: { score: 42, band: 'medium' },
  });

  assert.equal(scan.address, SOL_A);
  assert.equal(scan.family, 'svm');
  assert.equal(scan.risk_score, 42);
  assert.equal(wallets.length, 1);
  assert.equal(wallets[0].l1_funder, SOL_B);
  assert.equal(wallets[0].links, 1);
  assert.deepEqual(groups, [], 'a single wallet is not a group');
});

test('a trace id sorts by time and round-trips its timestamp', () => {
  const early = newTraceId(1_700_000_000_000);
  const late = newTraceId(1_800_000_000_000);
  assert.ok(isTraceId(early) && isTraceId(late));
  assert.ok(early < late, 'ids sort in the order they were minted');
  assert.equal(traceTime(early), 1_700_000_000_000);
  assert.equal(traceTime('not-a-trace'), null);
  assert.equal(isTraceId('ft_short_x'), false);
});

// ---------- Wallet age ----------

const DAY = 86_400_000;

test('age names the coarsest unit it has actually reached', () => {
  const ago = (ms) => Date.now() - ms;
  assert.equal(age(ago(40 * 60_000)), '40m');
  assert.equal(age(ago(5 * 3_600_000)), '5h');
  assert.equal(age(ago(3 * DAY)), '3d');
  assert.equal(age(ago(30 * DAY)), '30d', 'a month is 30.44 days, so 30 is still days');
  assert.equal(age(ago(31 * DAY)), '1mo');
  assert.equal(age(ago(366 * DAY)), '1y');
  assert.equal(age(ago(800 * DAY)), '2y 2mo');
});

test('age marks a lower bound when the history was longer than the scan', () => {
  assert.equal(age(Date.now() - 90 * DAY, { exact: false }), '>2mo 29d');
  assert.equal(age(null), '-', 'no first activity is a dash, never "0m"');
  assert.equal(age(Date.now() + DAY), 'just now', 'a clock skew never reads as negative age');
});

test('addressHint names the shape the selected chain actually wants', () => {
  assert.match(addressHint('evm'), /0x plus 40 hex/);
  assert.match(addressHint('svm'), /base58/);
});

// ---------- Chain registry ----------

test('each chain validates the address shape its family uses', () => {
  const evm = getChain('base');
  const svm = getChain('solana');
  const hex = `0x${'a'.repeat(40)}`;
  const b58 = 'HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH';

  assert.ok(isValidAddress(hex, evm));
  assert.ok(!isValidAddress(b58, evm));
  assert.ok(isValidAddress(b58, svm));
  assert.ok(!isValidAddress(hex, svm), '0x is not a base58 key');
});

test('normalizing lowercases EVM but never touches base58', () => {
  const mixed = '0xAAAABBBBCCCCDDDDEEEEFFFF0000111122223333';
  assert.equal(normalizeChainAddress(mixed, getChain('ethereum')), mixed.toLowerCase());
  const b58 = 'HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH';
  assert.equal(normalizeChainAddress(b58, getChain('solana')), b58, 'case is meaning in base58');
});

test('explorer paths follow the chain, and Solana does not say /address/', () => {
  assert.equal(explorerPaths(getChain('base')).address, 'https://basescan.org/address/');
  assert.equal(explorerPaths(getChain('solana')).address, 'https://solscan.io/account/');
});

test('contract mode is offered only where an ERC-20 ledger exists', () => {
  const byId = Object.fromEntries(publicChains().map((chain) => [chain.id, chain]));
  assert.ok(byId.ethereum.modes.includes('ca'));
  assert.ok(!byId.solana.modes.includes('ca'), 'Solana has no ERC-20 ledger to read');
  assert.deepEqual(byId.solana.modes, ['wallet', 'multi']);
});

test('an unknown chain falls back rather than throwing', () => {
  assert.equal(getChain('dogecoin').id, 'robinhood');
  assert.equal(isChain('dogecoin'), false);
  assert.equal(isChain('SOLANA'), true, 'chain ids are case-insensitive');
});

test('multi mode keeps base58 intact and still de-duplicates', async () => {
  const seen = [];
  // A stand-in RPC: analyzeMulti only needs the family, the deadline and the
  // loader path, so the seeds it resolves can be checked without a network.
  const rpc = {
    family: 'svm',
    chain: { id: 'solana' },
    calls: 0,
    deadline: { expired: () => true },
  };
  const data = await analyzeMulti(rpc, [
    'HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH',
    '  9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM  ',
    'HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH',
  ]);
  seen.push(...data.addresses);

  assert.deepEqual(seen, [
    'HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH',
    '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
  ], 'case is preserved, whitespace is not, and the repeat is dropped');
  assert.equal(data.chain, 'solana');
  assert.equal(data.family, 'svm');
});

// ---------- Live balances ----------

test('toUnits scales by decimals without losing large magnitudes', () => {
  assert.equal(toUnits('0x0de0b6b3a7640000', 18), 1, 'one ether');
  assert.equal(toUnits('0x3b9aca00', 9), 1, 'one SOL in lamports');
  assert.equal(toUnits('0xf4240', 6), 1, 'one USDC');
  assert.equal(toUnits('0x0', 18), 0);
  assert.equal(toUnits(null, 18), 0, 'a missing balance is zero, not NaN');

  // 10 billion tokens at 18 decimals is past 2^53 in raw units.
  const huge = (10n ** 10n * 10n ** 18n).toString(16);
  assert.equal(toUnits(`0x${huge}`, 18), 1e10, 'BigInt until the divide keeps the magnitude');
});

test('parseEvmTokenBalances drops zero balances and errored entries', () => {
  const parsed = parseEvmTokenBalances({
    tokenBalances: [
      { contractAddress: '0xAAA', tokenBalance: '0x0de0b6b3a7640000' },
      { contractAddress: '0xBBB', tokenBalance: '0x0000000000000000000000000000000000000000000000000000000000000000' },
      { contractAddress: '0xCCC', tokenBalance: null, error: 'boom' },
    ],
  });
  assert.deepEqual(parsed, [{ contract: '0xaaa', raw: '0x0de0b6b3a7640000' }]);
  assert.deepEqual(parseEvmTokenBalances(null), [], 'a failed call is an empty list, not a throw');
});

test('parseSplAccounts reads the parsed token amount and skips empty accounts', () => {
  const account = (mint, uiAmount, amount = '0') => ({
    account: { data: { parsed: { info: { mint, tokenAmount: { uiAmount, amount, decimals: 6 } } } } },
  });
  const parsed = parseSplAccounts({
    value: [account('MintA', 12.5, '12500000'), account('MintB', 0, '0'), { account: {} }],
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].contract, 'MintA');
  assert.equal(parsed[0].amount, 12.5);
});

test('valueWallet prices what it can and leaves the rest blank', () => {
  const prices = new Map([
    ['0xusdc', { usd: 1 }],
    ['0xwif', { usd: 2 }],
  ]);
  const valued = valueWallet(
    {
      address: '0xw',
      native: 2,
      tokens: [
        { contract: '0xusdc', symbol: 'USDC', amount: 100 },
        { contract: '0xwif', symbol: 'WIF', amount: 10 },
        { contract: '0xnopool', symbol: 'NOPOOL', amount: 5000 },
      ],
    },
    { prices, nativeUsd: 3000 }
  );

  assert.equal(valued.nativeUsd, 6000);
  assert.equal(valued.tokenUsd, 120, 'the unpriced token adds nothing rather than zero-ing the row');
  assert.equal(valued.totalUsd, 6120);
  assert.equal(valued.pricedTokenCount, 2);
  assert.equal(valued.tokenCount, 3);
  assert.equal(valued.tokens.find((t) => t.symbol === 'NOPOOL').usd, null, 'unpriced stays null');
  assert.deepEqual(valued.tokens.map((t) => t.symbol), ['USDC', 'WIF', 'NOPOOL'], 'sorted by value');
});

test('a wallet with nothing priceable reports no total rather than zero', () => {
  const valued = valueWallet(
    { address: '0xw', native: 1, tokens: [{ contract: '0xx', symbol: 'X', amount: 9 }] },
    { prices: new Map(), nativeUsd: null }
  );
  assert.equal(valued.nativeUsd, null);
  assert.equal(valued.totalUsd, null, 'a confident $0 would be worse than an honest blank');
});

test('aggregateHoldings rolls a token up across the wallets that hold it', () => {
  const wallets = [
    valueWallet({ address: '0xa', native: 0, tokens: [{ contract: '0xt', symbol: 'T', amount: 10 }] },
      { prices: new Map([['0xt', { usd: 3 }]]), nativeUsd: null }),
    valueWallet({ address: '0xb', native: 0, tokens: [{ contract: '0xt', symbol: 'T', amount: 5 }] },
      { prices: new Map([['0xt', { usd: 3 }]]), nativeUsd: null }),
  ];
  const [token] = aggregateHoldings(wallets);
  assert.equal(token.holderCount, 2);
  assert.equal(token.amount, 15);
  assert.equal(token.usd, 45);
  assert.deepEqual(token.holders.map((h) => h.address), ['0xa', '0xb'], 'biggest holder first');

  const totals = totalBalances(wallets);
  assert.equal(totals.tokenCount, 1);
  assert.equal(totals.tokenUsd, 45);
});

// ---------- Upstream rejections ----------

test('a 4xx from the RPC host reads as a rejection, not a JSON parse error', async () => {
  const replies = [
    { status: 401, body: '{"error":{"code":401,"message":"Must be authenticated!"}}', expect: /HTTP 401.*Must be authenticated/ },
    { status: 403, body: 'Forbidden', expect: /HTTP 403.*Forbidden/ },
    { status: 404, body: '<html><body>Not Found</body></html>', expect: /HTTP 404.*Not Found/ },
  ];

  for (const reply of replies) {
    const server = createServer((req, res) => {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(reply.body);
    });
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();

    process.env.RPC_URL_SOLANA = `http://127.0.0.1:${port}`;
    const rpc = new Rpc('key', new Deadline(4000), { chain: 'solana' });
    const error = await rpc.call('getSlot', []).then(() => null, (e) => e);
    server.close();

    assert.match(error.message, reply.expect);
    assert.equal(error.upstreamStatus, reply.status);
    assert.ok(error.permanent, 'a rejected key is not worth retrying');
    assert.doesNotMatch(error.message, /is not valid JSON/, 'the body must not surface as a parse error');
  }
  delete process.env.RPC_URL_SOLANA;
});

test('health turns a rejection into the action that fixes it', async () => {
  const cases = [
    { status: 401, body: '{"error":{"message":"Must be authenticated!"}}', code: 'KEY_REJECTED', says: /enable Solana on that app|RPC_URL_SOLANA/ },
    { status: 404, body: 'Not Found', code: 'WRONG_ENDPOINT', says: /does not speak the Solana JSON-RPC API/ },
  ];

  for (const testCase of cases) {
    const server = createServer((req, res) => {
      res.writeHead(testCase.status, { 'content-type': 'application/json' });
      res.end(testCase.body);
    });
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();

    process.env.RPC_URL_SOLANA = `http://127.0.0.1:${port}`;
    process.env.ALCHEMY_API_KEY = process.env.ALCHEMY_API_KEY || 'test-key';

    const res = { statusCode: 200 };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    await health({ method: 'GET', url: '/api/health?chain=solana' }, res);
    server.close();

    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, testCase.code);
    assert.match(res.body.error, testCase.says);
    assert.ok(res.body.detail, 'the raw upstream message is kept for the tooltip');
    assert.doesNotMatch(JSON.stringify(res.body), /test-key/, 'the key never travels back to the client');
  }
  delete process.env.RPC_URL_SOLANA;
});
