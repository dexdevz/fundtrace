/**
 * Unit tests for the analysis logic that is easy to get quietly wrong:
 * swap-leg classification, PNL valuation and the cumulative rollups.
 *
 *   node --test scripts/test.js
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classifyLegs, rollup, valueTrader } from '../api/_lib/trades.js';
import { gini, hhi, histogram, isBurn, pct, round } from '../api/_lib/util.js';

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
