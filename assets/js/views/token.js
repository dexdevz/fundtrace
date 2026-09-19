/** Contract mode: bubblemap, holders, traders, clusters, dev, transfers. */

import { addressUrl } from '../api.js';
import { el } from '../dom.js';
import {
  ZERO_ADDRESS,
  age,
  ageTitle,
  amount,
  blockNumber,
  integer,
  percent,
  relativeTime,
  shortAddress,
  timestamp,
  usd,
  usdCompact,
  usdPrice,
  usdSigned,
} from '../format.js';
import {
  addressCell,
  clusterBadges,
  emptyState,
  hashCell,
  note,
  panel,
  pnlCell,
  riskPanel,
  shareCell,
  tagList,
  tiles,
  usdCell,
  vizPanel,
  winLossCell,
} from '../ui/components.js';
import { dataTable } from '../ui/table.js';
import { addressBubble, renderBubbles, seriesColor } from '../viz/bubbles.js';
import { bubbleInspector, renderBubblemap } from '../viz/bubblemap.js';
import { renderFlow } from '../viz/flow.js';
import { renderTimeline } from '../viz/timeline.js';

const BURN_SINKS = new Set([
  ZERO_ADDRESS,
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000001',
]);

const GAIN = 'var(--status-good)';
const LOSS = 'var(--status-critical)';
const UNPRICED = 'var(--series-other)';

/** Gain, loss, or the honest grey of a position that cannot be priced. */
function pnlColor(value) {
  if (value === null || value === undefined) return UNPRICED;
  return value > 0 ? GAIN : value < 0 ? LOSS : UNPRICED;
}

const PNL_LEGEND = [
  { color: GAIN, label: 'Up on the position' },
  { color: LOSS, label: 'Down on the position' },
  { color: UNPRICED, label: 'Flat, or no priced cost basis' },
];

export function tokenTabs(data) {
  return [
    { id: 'overview', label: 'Overview', render: () => overviewPane(data) },
    {
      id: 'bubblemap',
      label: 'Bubblemap',
      count: data.bubblemap?.nodes?.length || 0,
      render: () => bubblemapPane(data),
    },
    {
      id: 'flow',
      label: 'Fund Flow',
      count: data.flow?.nodes?.length || 0,
      render: () => flowPane(data),
    },
    { id: 'pnl', label: 'PNL', render: () => pnlPane(data) },
    { id: 'holders', label: 'Holders', count: data.holders.length, render: () => holdersPane(data) },
    { id: 'traders', label: 'Top Traders', count: data.traders.length, render: () => tradersPane(data) },
    {
      id: 'clusters',
      label: 'Clusters',
      count: data.clusters.length + data.timeClusters.length,
      render: () => clustersPane(data),
    },
    { id: 'dev', label: 'Deployer', render: () => devPane(data) },
    {
      id: 'transfers',
      label: 'Transfers',
      count: data.transfers.length,
      render: () => transfersPane(data),
    },
  ];
}

function overviewPane(data) {
  const { stats, supply, meta } = data;

  const stack = el('div', { class: 'stack' }, [
    panel({
      title: 'Supply and distribution',
      subtitle: `${meta.name || 'Unnamed token'}${meta.symbol ? ` (${meta.symbol})` : ''}${
        meta.decimals !== null ? ` - ${meta.decimals} decimals` : ''
      }`,
      body: tiles([
        { label: 'Minted supply', value: amount(supply.minted), sub: 'Sum of mints from the zero address' },
        {
          label: 'Circulating',
          value: amount(supply.circulating),
          sub: supply.burned ? `${amount(supply.burned)} burned` : 'Nothing burned',
        },
        { label: 'Holders', value: integer(stats.holderCount), sub: 'Wallets with a positive balance' },
        {
          label: 'Transfers indexed',
          value: `${integer(stats.transferCount)}${stats.truncated ? '+' : ''}`,
          sub: stats.truncated ? 'Partial - history exceeds one scan' : 'Complete indexed history',
        },
        {
          label: 'Top 10 share',
          value: percent(stats.top10Share, 2),
          sub: `Top 50: ${percent(stats.top50Share, 2)}`,
          help: 'Combined supply share of the ten largest holders.',
        },
        {
          label: 'Concentration (Gini)',
          value: stats.gini === null ? '-' : stats.gini.toFixed(3),
          sub: 'Zero is even, one is a single owner',
        },
        {
          label: 'Clustered wallets',
          value: integer(stats.clusteredWallets),
          sub: `${data.clusters.length} funding cluster${data.clusters.length === 1 ? '' : 's'}`,
        },
        {
          label: 'Snipers',
          value: integer(stats.snipers),
          sub: 'Entered within 25 blocks of the mint',
        },
      ]),
    }),
    supplySplitPanel(data),
    riskPanel(data.risk, { title: 'Signals' }),
    panel({
      title: 'Transfer activity',
      subtitle: 'Token volume moved per block range across the indexed history',
      flush: true,
      body: renderTimeline(data.timeline, { label: 'Token volume per block bucket' }),
    }),
  ]);

  if (stats.truncated) {
    stack.prepend(
      note(
        'This token has more transfer history than a single scan can index. Holder balances and shares are computed from the indexed window and may not match the full ledger.'
      )
    );
  }
  if (!supply.minted) {
    stack.prepend(
      note(
        'No mint-from-zero transfer was found, so supply share percentages cannot be computed for this token.'
      )
    );
  }

  return stack;
}

function bubblemapPane(data) {
  const host = el('div');
  const inspectorHost = el('div', {}, [bubbleInspector(null, data)]);

  const body = el('div', {}, [host, inspectorHost]);

  queueMicrotask(() =>
    renderBubblemap(host, data, {
      onSelect: (node) => {
        inspectorHost.replaceChildren(bubbleInspector(node, data));
      },
    })
  );

  const clusterSummary = data.clusters.length
    ? panel({
        title: 'What the colours mean',
        subtitle:
          'The three largest funding clusters get a colour; every clustered bubble is also labelled with its cluster id',
        flush: true,
        body: clusterTable(data),
      })
    : null;

  return el('div', { class: 'stack' }, [
    panel({
      title: 'Bubblemap',
      subtitle:
        'Bubble area is supply share, colour is funding cluster, edges are token transfers between shown wallets',
      flush: true,
      body,
    }),
    clusterSummary,
  ]);
}

/** Provenance strip: what the USD figures are actually based on. */
function priceBar(data) {
  const p = data.pricing || {};
  if (!p.source || p.source === 'disabled' || p.tokenUsd === null) {
    return note(
      'No USD price could be resolved for this token, so every USD and PNL figure is left blank. FundTrace does not estimate prices it cannot source.'
    );
  }
  return el('div', { class: 'pricebar' }, [
    el('span', {}, [`${data.meta?.symbol || 'Token'} `, el('strong', { text: usdPrice(p.tokenUsd) })]),
    p.tokenPriceChange24h !== null && p.tokenPriceChange24h !== undefined
      ? el('span', {}, [
          '24h ',
          el('strong', {
            class: p.tokenPriceChange24h >= 0 ? 'val-pos' : 'val-neg',
            text: `${p.tokenPriceChange24h > 0 ? '+' : ''}${Number(p.tokenPriceChange24h).toFixed(2)}%`,
          }),
        ])
      : null,
    p.nativeUsd
      ? el('span', {}, [`${p.nativeSymbol || 'ETH'} `, el('strong', { text: usdPrice(p.nativeUsd) })])
      : null,
    p.tokenLiquidityUsd
      ? el('span', {}, ['Liquidity ', el('strong', { text: usdCompact(p.tokenLiquidityUsd) })])
      : null,
    p.tokenVolume24h
      ? el('span', {}, ['24h volume ', el('strong', { text: usdCompact(p.tokenVolume24h) })])
      : null,
    el('span', {
      class: 'pricebar__source',
      text: `${p.source} - ${p.pricedAssets} assets priced${p.tokenDex ? ` - ${p.tokenDex}` : ''}`,
    }),
  ]);
}

/**
 * Chains that do not index internal transfers hide router-paid sale proceeds.
 * That materially changes how the PNL columns should be read, so say it.
 */
function proceedsNote(data) {
  if (data.pricing?.internalTransfers !== false) return null;
  return note(
    '<strong>Sale proceeds are not fully visible on this chain.</strong> Robinhood Chain does not index internal transfers, so value paid out by a swap router is invisible to FundTrace. Wallets that have sold show a blank PNL rather than a fabricated loss; wallets still holding are unaffected.'
  );
}

function flowPane(data) {
  const host = el('div');
  queueMicrotask(() => renderFlow(host, data));

  const overall = data.pnl?.overall;

  return el('div', { class: 'stack' }, [
    proceedsNote(data),
    panel({
      title: 'Fund flow, start to end',
      subtitle: `Origin source to direct funder to trader to exit wallet, for the top ${
        data.flow?.tradersShown || 0
      } of ${data.flow?.tradersTotal || 0} traders. Link thickness and labels are USD moved.${
        data.flow?.hiddenExits ? ` ${data.flow.hiddenExits} smaller exit wallets are in the PNL tab.` : ''
      }`,
      flush: true,
      body: el('div', {}, [priceBar(data), host]),
    }),
    overall
      ? panel({
          title: 'Traders in aggregate',
          subtitle: `Across the ${overall.walletCount} ranked traders (${overall.priced} with a priced entry)`,
          body: tiles([
            { label: 'Total invested', value: usdCompact(overall.investedUsd), tone: 'out' },
            { label: 'Total realized', value: usdCompact(overall.realizedUsd), tone: 'in' },
            { label: 'Still holding', value: usdCompact(overall.currentValueUsd) },
            {
              label: 'Cumulative PNL',
              value: overall.pnlUsd === null ? '-' : usdCompact(overall.pnlUsd),
              sub: percent(overall.pnlPct, 1),
              tone: overall.pnlUsd > 0 ? 'in' : overall.pnlUsd < 0 ? 'out' : undefined,
            },
            {
              label: 'In profit',
              value: integer(overall.winners),
              sub: `${overall.losers} at a loss`,
            },
          ]),
        })
      : null,
    note(
      'Leg amounts are historical and exact - what each wallet actually sent and received in the same transaction as the token. Prices are current, so USD on older trades in a volatile quote asset approximates the value at trade time. <strong>Exit</strong> counts everything a trader moved on after it entered this token, which is not necessarily proceeds from this token alone.'
    ),
  ]);
}

/** Who holds the supply, as four bubbles: the concentration at a glance. */
function supplySplitPanel(data) {
  const { stats, supply } = data;
  const burnedShare = supply.minted ? (supply.burned / supply.minted) * 100 : 0;
  const top10 = stats.top10Share || 0;
  const next40 = Math.max(0, (stats.top50Share || 0) - top10);
  const rest = Math.max(0, 100 - (stats.top50Share || 0) - burnedShare);

  return vizPanel({
    title: 'Who holds the supply',
    subtitle: 'Bubble area is the share of minted supply each slice of the holder list controls',
    render: (host) =>
      renderBubbles(host, {
        items: [
          {
            id: 'top10',
            label: 'TOP 10',
            value: top10,
            display: percent(top10, 2),
            color: 'var(--status-critical)',
            title: 'The ten largest holders',
            rows: [['Holders', integer(Math.min(10, stats.holderCount))]],
          },
          {
            id: 'next40',
            label: 'NEXT 40',
            value: next40,
            display: percent(next40, 2),
            color: 'var(--series-2)',
            title: 'Holders 11 to 50',
            rows: [['Top 50 combined', percent(stats.top50Share, 2)]],
          },
          {
            id: 'rest',
            label: 'EVERYONE ELSE',
            value: rest,
            display: percent(rest, 2),
            color: 'var(--series-1)',
            title: 'Every holder past the top 50',
            rows: [['Holders in total', integer(stats.holderCount)]],
          },
          {
            id: 'burned',
            label: 'BURNED',
            value: burnedShare,
            display: percent(burnedShare, 2),
            color: 'var(--series-other)',
            title: 'Burned supply',
            rows: [['Tokens burned', amount(supply.burned)]],
          },
        ].filter((item) => item.value > 0),
        legend: [
          { color: 'var(--status-critical)', label: 'Top 10 holders' },
          { color: 'var(--series-2)', label: 'Holders 11-50' },
          { color: 'var(--series-1)', label: 'Everyone else' },
          { color: 'var(--series-other)', label: 'Burned' },
        ],
        valueLabel: 'Share of minted supply',
        hint: 'Shares are of minted supply, so the four bubbles add up to the whole mint',
        ariaLabel: 'Bubbles showing how minted supply is split across the holder list',
        emptyMessage: 'No holder balances could be reconstructed.',
      }),
  });
}

function pnlPane(data) {
  const pnl = data.pnl || {};

  const pnlBubbles = vizPanel({
    title: 'Funding clusters as bubbles',
    subtitle: 'Area is how much that cluster put in - colour is whether the book is up or down',
    render: (host) =>
      renderBubbles(host, {
        items: (pnl.clusterPnl || []).map((row) => ({
          id: row.id,
          label: row.id,
          value: row.investedUsd || row.withdrawnUsd || row.size,
          display: row.investedUsd ? usd(row.investedUsd) : `${integer(row.size)} wallets`,
          color: pnlColor(row.pnlUsd),
          title: `${row.id} - ${integer(row.size)} wallets`,
          subtitle: `Shared ${row.level} funder: ${row.source}`,
          rows: [
            ['PNL', row.pnlUsd === null || row.pnlUsd === undefined ? 'Not priced' : usdSigned(row.pnlUsd)],
            ['Invested', row.investedUsd ? usd(row.investedUsd) : '-'],
            ['Realized', row.realizedUsd ? usd(row.realizedUsd) : '-'],
            ['Value moved out', row.withdrawnUsd ? usd(row.withdrawnUsd) : '-'],
            ['Wallets', integer(row.size)],
          ],
        })),
        legend: PNL_LEGEND,
        valueLabel: 'Capital in',
        ariaLabel: 'Bubble chart of funding clusters, sized by capital deployed',
        emptyMessage: 'No two trading wallets share a funding source, so there is no cluster book.',
      }),
  });

  const clusterPnlTable = dataTable({
    rows: pnl.clusterPnl || [],
    exportName: `fundtrace-${data.address.slice(0, 10)}-cluster-pnl.csv`,
    initialSort: { key: 'withdrawnUsd', dir: 'desc' },
    searchKeys: ['id', 'source'],
    rowKey: (row) => row.id,
    emptyMessage: 'No two trading wallets share a funding source, so there are no clusters to total.',
    columns: [
      {
        key: 'id',
        label: 'Cluster',
        render: (row) =>
          `<span class="badge badge--${row.colorIndex < 3 ? `s${row.colorIndex + 1}` : 'other'}">${row.id}</span>`,
      },
      {
        key: 'level',
        label: 'Depth',
        render: (row) => (row.level === 'L1' ? 'Direct funder' : 'Second hop'),
      },
      {
        key: 'source',
        label: 'Main funding wallet',
        render: (row) => addressCell(row.source),
        help: 'The address that financed every wallet in this cluster.',
      },
      { key: 'size', label: 'Wallets', numeric: true },
      {
        key: 'tokensIn',
        label: `${data.meta?.symbol || 'Token'} bought`,
        numeric: true,
        render: (row) => `<span class="val-pos">${amount(row.tokensIn)}</span>`,
      },
      {
        key: 'tokensOut',
        label: `${data.meta?.symbol || 'Token'} sold`,
        numeric: true,
        render: (row) => `<span class="val-neg">${amount(row.tokensOut)}</span>`,
      },
      {
        key: 'remaining',
        label: 'Still held',
        numeric: true,
        render: (row) => amount(row.remaining),
      },
      {
        key: 'withdrawnUsd',
        label: 'Value extracted',
        numeric: true,
        render: (row) => usdCell(row.withdrawnUsd),
        help: 'Value these wallets moved on to other addresses after entering this token. Provable from transfers, and the closest measurable answer to "how much did they take out".',
      },
      { key: 'investedUsd', label: 'Invested', numeric: true, render: (row) => usdCell(row.investedUsd) },
      {
        key: 'currentValueUsd',
        label: 'Holding',
        numeric: true,
        render: (row) => usdCell(row.currentValueUsd),
      },
      {
        key: 'pnlUsd',
        label: 'Cumulative PNL',
        numeric: true,
        render: (row) => pnlCell(row.pnlUsd, { pct: row.pnlPct, basis: 'proceeds-unknown' }),
      },
      { key: 'winners', label: 'Split', sortable: false, render: (row) => winLossCell(row) },
    ],
  });

  const funderTable = dataTable({
    rows: pnl.funderPnl || [],
    exportName: `fundtrace-${data.address.slice(0, 10)}-funder-pnl.csv`,
    initialSort: { key: 'withdrawnUsd', dir: 'desc' },
    searchKeys: ['address'],
    emptyMessage: 'No funding sources were resolved for the ranked traders.',
    columns: [
      { key: 'address', label: 'Funding source', render: (row) => addressCell(row.address) },
      {
        key: 'wallets',
        label: 'Wallets funded',
        numeric: true,
        sortValue: (row) => row.wallets.length,
        render: (row) => integer(row.wallets.length),
      },
      {
        key: 'fundedNative',
        label: 'Funded (ETH)',
        numeric: true,
        render: (row) => amount(row.fundedNative, 6),
      },
      { key: 'fundedUsd', label: 'Funded (USD)', numeric: true, render: (row) => usdCell(row.fundedUsd) },
      {
        key: 'tokensIn',
        label: `${data.meta?.symbol || 'Token'} bought`,
        numeric: true,
        render: (row) => `<span class="val-pos">${amount(row.tokensIn)}</span>`,
      },
      {
        key: 'tokensOut',
        label: `${data.meta?.symbol || 'Token'} sold`,
        numeric: true,
        render: (row) => `<span class="val-neg">${amount(row.tokensOut)}</span>`,
      },
      {
        key: 'withdrawnUsd',
        label: 'Value extracted',
        numeric: true,
        render: (row) => usdCell(row.withdrawnUsd),
        help: 'Value the wallets this address financed moved on after entering the token.',
      },
      { key: 'investedUsd', label: 'Invested', numeric: true, render: (row) => usdCell(row.investedUsd) },
      {
        key: 'pnlUsd',
        label: 'Cumulative PNL',
        numeric: true,
        render: (row) => pnlCell(row.pnlUsd, { pct: row.pnlPct, basis: 'proceeds-unknown' }),
        help: 'Total PNL of every ranked wallet this address financed.',
      },
      { key: 'winners', label: 'Split', sortable: false, render: (row) => winLossCell(row) },
      {
        key: 'clusterIds',
        label: 'Clusters',
        sortable: false,
        render: (row) =>
          row.clusterIds.length
            ? row.clusterIds.map((id) => `<span class="badge">${id}</span>`).join(' ')
            : '<span class="muted">-</span>',
        exportValue: (row) => row.clusterIds.join(' '),
      },
    ],
  });

  const exitTable = dataTable({
    rows: pnl.exitPnl || [],
    exportName: `fundtrace-${data.address.slice(0, 10)}-exit-pnl.csv`,
    initialSort: { key: 'receivedUsd', dir: 'desc' },
    searchKeys: ['address'],
    emptyMessage: 'No ranked trader moved value on to another wallet.',
    columns: [
      { key: 'address', label: 'Exit wallet', render: (row) => addressCell(row.address) },
      { key: 'receivedUsd', label: 'Received', numeric: true, render: (row) => usdCell(row.receivedUsd) },
      { key: 'sourceCount', label: 'From wallets', numeric: true },
      { key: 'txCount', label: 'Transfers', numeric: true },
      {
        key: 'attributedInvestedUsd',
        label: 'Payers invested',
        numeric: true,
        render: (row) => usdCell(row.attributedInvestedUsd),
      },
      {
        key: 'attributedPnlUsd',
        label: 'Payers cumulative PNL',
        numeric: true,
        render: (row) => pnlCell(row.attributedPnlUsd),
        help: 'The exit wallet did not necessarily trade. This is the combined PNL of the wallets that paid it.',
      },
      {
        key: 'lastBlock',
        label: 'Last received',
        numeric: true,
        render: (row) => blockNumber(row.lastBlock),
      },
    ],
  });

  return el('div', { class: 'stack' }, [
    priceBar(data),
    proceedsNote(data),
    pnlBubbles,
    panel({
      title: 'Cumulative PNL and extraction by funding cluster',
      subtitle:
        'Wallets financed from the same source, totalled as one book. Token amounts are exact; value extracted is what these wallets moved on after entering the token.',
      flush: true,
      body: clusterPnlTable,
    }),
    panel({
      title: 'Cumulative PNL and extraction by funding source',
      subtitle: 'Every address that financed a ranked trader, and what the wallets it backed took out',
      flush: true,
      body: funderTable,
    }),
    panel({
      title: 'Cumulative PNL by exit wallet',
      subtitle:
        'Value each trader moved on after entering this token, and the combined PNL of the wallets that sent it',
      flush: true,
      body: exitTable,
    }),
  ]);
}

function holdersPane(data) {
  const maxShare = Math.max(...data.holders.map((h) => h.share || 0), 1);

  const table = dataTable({
    rows: data.holders,
    exportName: `fundtrace-${data.address.slice(0, 10)}-holders.csv`,
    initialSort: { key: 'balance', dir: 'desc' },
    searchKeys: ['address', 'tags'],
    emptyMessage: 'No positive-balance holders were found.',
    columns: [
      { key: 'rank', label: '#', numeric: true, defaultDir: 'asc' },
      {
        key: 'address',
        label: 'Holder',
        render: (row) => addressCell(row.address, { tags: row.tags }),
      },
      { key: 'balance', label: 'Balance', numeric: true, render: (row) => amount(row.balance) },
      {
        key: 'share',
        label: 'Supply share',
        numeric: true,
        render: (row) => shareCell(row.share, maxShare),
        exportValue: (row) => row.share,
      },
      { key: 'inflow', label: 'Received', numeric: true, render: (row) => `<span class="val-pos">${amount(row.inflow)}</span>` },
      { key: 'outflow', label: 'Sent', numeric: true, render: (row) => `<span class="val-neg">${amount(row.outflow)}</span>` },
      { key: 'inCount', label: 'Buys', numeric: true },
      { key: 'outCount', label: 'Sells', numeric: true },
      { key: 'counterparties', label: 'Counterparties', numeric: true },
      {
        key: 'firstTs',
        label: 'Age',
        numeric: true,
        defaultDir: 'asc',
        help: 'How long this holder has been active, from its first indexed transfer',
        render: (row) =>
          `<span class="num" title="${ageTitle(row.firstTs)}">${age(row.firstTs)}</span>`,
        exportValue: (row) => age(row.firstTs),
      },
      {
        key: 'firstBlock',
        label: 'First seen',
        numeric: true,
        render: (row) => blockNumber(row.firstBlock),
      },
      {
        key: 'blocksSinceMint',
        label: 'Blocks after mint',
        numeric: true,
        render: (row) => (row.blocksSinceMint === null ? '-' : integer(row.blocksSinceMint)),
        help: 'How long after the mint this wallet first received the token.',
      },
      {
        key: 'lastTs',
        label: 'Last active',
        numeric: true,
        render: (row) => (row.lastTs ? relativeTime(row.lastTs) : '-'),
        sortValue: (row) => row.lastTs || 0,
      },
      {
        key: 'tags',
        label: 'Tags',
        sortable: false,
        render: (row) => tagList(row.tags),
        exportValue: (row) => (row.tags || []).join(' '),
      },
    ],
  });

  return el('div', { class: 'stack' }, [
    vizPanel({
      title: 'Holders as bubbles',
      subtitle: 'Area is supply share - colour is the funding cluster the wallet belongs to',
      render: (host) =>
        renderBubbles(host, {
          items: data.holders.map((row) =>
            addressBubble(row.address, {
              label: row.clusters?.[0]?.id || `#${row.rank}`,
              value: row.share || 0,
              display: percent(row.share, 3),
              color: row.tags?.includes('deployer')
                ? 'var(--status-critical)'
                : seriesColor(row.clusters?.[0]?.colorIndex ?? null),
              rows: [
                ['Rank', `#${row.rank}`],
                ['Balance', amount(row.balance)],
                ['Received', amount(row.inflow)],
                ['Sent', amount(row.outflow)],
                ['Transfers', integer(row.txCount)],
                ['Cluster', row.clusters?.[0] ? `${row.clusters[0].id} (${row.clusters[0].size})` : 'None'],
                ['Tags', (row.tags || []).join(', ')],
              ],
            })
          ),
          legend: [
            ...(data.clusters || []).slice(0, 3).map((cluster) => ({
              color: seriesColor(cluster.colorIndex),
              label: `${cluster.id} - ${cluster.size} wallets, shared ${cluster.level} funder`,
            })),
            { color: 'var(--series-other)', label: 'Unclustered holder' },
            { color: 'var(--status-critical)', label: 'Deployer' },
          ],
          valueLabel: 'Supply share',
          ariaLabel: 'Bubble chart of holders, sized by supply share',
          emptyMessage: 'No holder balances could be reconstructed.',
        }),
    }),
    panel({
      title: 'Holders',
      subtitle: `${integer(data.holders.length)} wallets with a positive balance, ranked by size`,
      flush: true,
      body: table,
    }),
  ]);
}

function tradersPane(data) {
  const detailHost = el('div');

  const table = dataTable({
    rows: data.traders,
    exportName: `fundtrace-${data.address.slice(0, 10)}-traders.csv`,
    initialSort: { key: 'pnlUsd', dir: 'desc' },
    searchKeys: ['address', 'timeCluster'],
    emptyMessage: 'No trading wallets were identified.',
    onRowClick: (row) => detailHost.replaceChildren(traderDetail(row, data)),
    selectedKey: data.traders[0]?.address,
    columns: [
      {
        key: 'address',
        label: 'Trader',
        render: (row) =>
          addressCell(row.address, { tags: row.sniper ? ['sniper'] : [] }),
      },
      {
        key: 'clusters',
        label: 'Links',
        sortable: false,
        render: (row) => clusterBadges(row.clusters, row.timeCluster),
        exportValue: (row) => (row.clusters || []).map((c) => c.id).join(' '),
      },
      { key: 'tokensIn', label: 'Tokens in', numeric: true, render: (row) => `<span class="val-pos">${amount(row.tokensIn)}</span>` },
      { key: 'tokensOut', label: 'Tokens out', numeric: true, render: (row) => `<span class="val-neg">${amount(row.tokensOut)}</span>` },
      { key: 'remaining', label: 'Remaining', numeric: true, render: (row) => amount(row.remaining) },
      { key: 'supplyShare', label: 'Supply share', numeric: true, render: (row) => percent(row.supplyShare, 3) },
      {
        key: 'soldShare',
        label: 'Sold %',
        numeric: true,
        render: (row) => percent(row.soldShare, 1),
        help: 'Share of everything this wallet received that it has since sent on.',
      },
      {
        key: 'investedUsd',
        label: 'Invested',
        numeric: true,
        render: (row) => usdCell(row.investedUsd),
        help: 'What the wallet paid, valued from the assets it sent in the same transaction as the token.',
      },
      {
        key: 'realizedUsd',
        label: 'Realized',
        numeric: true,
        render: (row) => usdCell(row.realizedUsd),
        help: 'Proceeds received in the same transaction as the token leaving the wallet.',
      },
      {
        key: 'currentValueUsd',
        label: 'Holding',
        numeric: true,
        render: (row) => usdCell(row.currentValueUsd),
        help: 'Tokens still held, at the current price.',
      },
      {
        key: 'pnlUsd',
        label: 'PNL',
        numeric: true,
        render: (row) => pnlCell(row.pnlUsd, { pct: row.pnlPct, basis: row.pnlBasis }),
        help: 'Realized plus current holdings, minus invested.',
      },
      {
        key: 'withdrawnUsd',
        label: 'Moved out',
        numeric: true,
        render: (row) => usdCell(row.withdrawnUsd),
        help: 'Value sent on to other wallets, outside of buying this token.',
      },
      { key: 'txCount', label: 'Txs', numeric: true },
      {
        key: 'firstBlock',
        label: 'Entry block',
        numeric: true,
        render: (row) => blockNumber(row.firstBlock),
      },
      {
        key: 'blocksSinceMint',
        label: 'After mint',
        numeric: true,
        render: (row) => (row.blocksSinceMint === null ? '-' : integer(row.blocksSinceMint)),
      },
    ],
  });

  if (data.traders[0]) {
    queueMicrotask(() => detailHost.replaceChildren(traderDetail(data.traders[0], data)));
  }

  return el('div', { class: 'stack' }, [
    vizPanel({
      title: 'Traders as bubbles',
      subtitle: 'Area is the capital that wallet deployed - colour is whether it is up or down on the position',
      render: (host) =>
        renderBubbles(host, {
          items: data.traders.map((row) =>
            addressBubble(row.address, {
              label: row.clusters?.[0]?.id || (row.sniper ? 'SNIPER' : ''),
              value: row.investedUsd ?? row.tokensIn ?? 0,
              display: row.investedUsd === null || row.investedUsd === undefined
                ? `${amount(row.tokensIn)} tokens in`
                : usd(row.investedUsd),
              color: pnlColor(row.pnlUsd),
              rows: [
                ['PNL', row.pnlUsd === null || row.pnlUsd === undefined ? 'Not priced' : usdSigned(row.pnlUsd)],
                ['Invested', row.investedUsd ? usd(row.investedUsd) : '-'],
                ['Realized', row.realizedUsd ? usd(row.realizedUsd) : '-'],
                ['Tokens in', amount(row.tokensIn)],
                ['Tokens out', amount(row.tokensOut)],
                ['Still holding', amount(row.remaining)],
                ['Supply share', percent(row.supplyShare, 3)],
                ['Cluster', row.clusters?.[0]?.id || 'None'],
                ['Entry', row.sniper ? 'Sniped near mint' : blockNumber(row.firstBlock)],
              ],
            })
          ),
          legend: PNL_LEGEND,
          valueLabel: 'Capital deployed',
          hint: 'A grey bubble is a wallet with no priced cost basis, not a wallet that broke even',
          ariaLabel: 'Bubble chart of traders, sized by capital deployed and coloured by PNL',
          emptyMessage: 'No trading wallets were identified.',
        }),
    }),
    panel({
      title: 'Top traders',
      subtitle: 'Ranked by provable native capital deployed, then by cluster membership and volume',
      flush: true,
      body: table,
    }),
    panel({
      title: 'Selected trader',
      subtitle: 'Click any row above to trace that wallet',
      flush: true,
      body: detailHost,
    }),
    note(
      'USD figures come from the assets each wallet actually moved in the same transaction as the token, priced against live pool quotes. A cell stays blank wherever a leg could not be priced - FundTrace does not estimate what it cannot source.'
    ),
  ]);
}

function traderDetail(trader, data) {
  const chain = [
    trader.depth2?.from ? { label: 'L2 source', address: trader.depth2.from, value: trader.depth2.value, block: trader.depth2.block } : null,
    trader.funding?.from ? { label: 'L1 funder', address: trader.funding.from, value: trader.funding.value, block: trader.funding.block } : null,
    { label: 'Trader', address: trader.address, value: null, block: trader.firstBlock },
  ].filter(Boolean);

  const peers = new Set();
  for (const cluster of trader.clusters || []) {
    const full = data.clusters.find((c) => c.id === cluster.id);
    for (const wallet of full?.wallets || []) if (wallet !== trader.address) peers.add(wallet);
  }

  return el('div', {}, [
    el('div', { class: 'panel__body' }, [
      tiles([
        { label: 'Tokens in', value: amount(trader.tokensIn), tone: 'in' },
        { label: 'Tokens out', value: amount(trader.tokensOut), tone: 'out' },
        { label: 'Remaining', value: amount(trader.remaining), sub: percent(trader.supplyShare, 3) },
        { label: 'Sold', value: percent(trader.soldShare, 1) },
        {
          label: 'Invested',
          value: usd(trader.investedUsd),
          tone: 'out',
          sub: `${trader.pricedBuyLegs}/${trader.totalBuyLegs} entry legs priced`,
        },
        {
          label: 'Realized',
          value: usd(trader.realizedUsd),
          tone: 'in',
          sub: `${trader.pricedSellLegs}/${trader.totalSellLegs} exit legs priced`,
        },
        { label: 'Still holding', value: usd(trader.currentValueUsd) },
        {
          label: 'PNL',
          value: trader.pnlUsd === null ? '-' : usdSigned(trader.pnlUsd),
          sub: percent(trader.pnlPct, 1),
          tone: trader.pnlUsd > 0 ? 'in' : trader.pnlUsd < 0 ? 'out' : undefined,
        },
        {
          label: 'Moved out',
          value: usd(trader.withdrawnUsd),
          sub: `${(trader.exits || []).length} exit wallet(s)`,
        },
        {
          label: 'Linked wallets',
          value: integer(peers.size),
          sub: (trader.clusters || []).map((c) => c.id).join(', ') || 'None',
        },
      ]),
    ]),
    el('div', { class: 'ladder' }, [
      ...chain.map((step, index) =>
        el(
          'div',
          {
            class: 'ladder__step',
            dataset: { kind: index === chain.length - 1 ? 'target' : index === 0 ? 'origin' : 'hop' },
          },
          [
            el('div', { class: 'ladder__body' }, [
              el('div', { class: 'ladder__title' }, [step.label]),
              el('div', { class: 'ladder__meta' }, [
                addressCell(step.address),
                step.value ? el('span', { text: `${amount(step.value, 6)} funded` }) : null,
                step.block ? el('span', { text: blockNumber(step.block) }) : null,
              ]),
            ]),
          ]
        )
      ),
    ]),
    peers.size
      ? el('div', { class: 'panel__body', style: 'padding-top:0' }, [
          el('h4', { style: 'font-size:var(--step-0);margin-bottom:.4rem', text: 'Wallets sharing this funding source' }),
          el(
            'div',
            { class: 'badgelist' },
            [...peers].slice(0, 30).map((wallet) =>
              el('a', {
                class: 'chip',
                href: addressUrl(wallet),
                target: '_blank',
                rel: 'noopener noreferrer',
                text: shortAddress(wallet, 8),
              })
            )
          ),
        ])
      : null,
  ]);
}

function clusterTable(data) {
  return dataTable({
    rows: data.clusters,
    search: false,
    pageSize: 25,
    exportName: `fundtrace-${data.address.slice(0, 10)}-clusters.csv`,
    initialSort: { key: 'size', dir: 'desc' },
    rowKey: (row) => row.id,
    emptyMessage: 'No two trading wallets share a funding source.',
    columns: [
      {
        key: 'id',
        label: 'Cluster',
        render: (row) =>
          `<span class="badge badge--${row.colorIndex < 3 ? `s${row.colorIndex + 1}` : 'other'}">
             <i class="badge__swatch" style="background:var(--series-${row.colorIndex < 3 ? row.colorIndex + 1 : 'other'})"></i>${row.id}
           </span>`,
      },
      {
        key: 'level',
        label: 'Depth',
        render: (row) =>
          row.level === 'L1' ? 'Direct funder' : 'Second-hop funder',
      },
      { key: 'source', label: 'Shared source', render: (row) => addressCell(row.source) },
      { key: 'size', label: 'Wallets', numeric: true },
      {
        key: 'wallets',
        label: 'Members',
        sortable: false,
        render: (row) =>
          row.wallets
            .slice(0, 4)
            .map((w) => `<span class="addr">${shortAddress(w)}</span>`)
            .join(', ') + (row.wallets.length > 4 ? ` +${row.wallets.length - 4}` : ''),
        exportValue: (row) => row.wallets.join(' '),
      },
    ],
  });
}

function clustersPane(data) {
  const timing = dataTable({
    rows: data.timeClusters,
    search: false,
    pageSize: 25,
    exportName: `fundtrace-${data.address.slice(0, 10)}-timing.csv`,
    initialSort: { key: 'spanBlocks', dir: 'asc' },
    rowKey: (row) => row.id,
    emptyMessage: 'No wallets were funded from a shared source inside a tight block window.',
    columns: [
      { key: 'id', label: 'Group', render: (row) => `<span class="badge badge--warning">${row.id}</span>` },
      { key: 'source', label: 'Funding source', render: (row) => addressCell(row.source) },
      { key: 'size', label: 'Wallets', numeric: true },
      { key: 'spanBlocks', label: 'Block span', numeric: true, defaultDir: 'asc' },
      { key: 'startBlock', label: 'From block', numeric: true, render: (row) => blockNumber(row.startBlock) },
      {
        key: 'wallets',
        label: 'Members',
        sortable: false,
        render: (row) =>
          row.wallets.slice(0, 4).map((w) => `<span class="addr">${shortAddress(w)}</span>`).join(', ') +
          (row.wallets.length > 4 ? ` +${row.wallets.length - 4}` : ''),
        exportValue: (row) => row.wallets.join(' '),
      },
    ],
  });

  const timingOf = new Map();
  for (const group of data.timeClusters || []) {
    for (const wallet of group.wallets) timingOf.set(wallet, group);
  }

  return el('div', { class: 'stack' }, [
    vizPanel({
      title: 'Clusters as bubble groups',
      subtitle: 'One cluster of bubbles per shared funder - a ringed bubble was funded inside a tight block window',
      render: (host) =>
        renderBubbles(host, {
          items: (data.clusters || []).flatMap((cluster) =>
            cluster.wallets.map((wallet) => {
              const trader = data.traders.find((t) => t.address === wallet);
              const timing = timingOf.get(wallet);
              return addressBubble(wallet, {
                label: `..${wallet.slice(-6)}`,
                group: cluster.id,
                value: trader?.supplyShare || trader?.tokensIn || 1,
                display: trader ? percent(trader.supplyShare, 3) : 'Not a ranked trader',
                color: timing ? 'var(--status-warning)' : seriesColor(cluster.colorIndex),
                rows: [
                  ['Cluster', `${cluster.id} - ${integer(cluster.size)} wallets`],
                  ['Shared source', cluster.source],
                  ['Depth', cluster.level === 'L1' ? 'Direct funder' : 'Second-hop funder'],
                  ['Timing group', timing ? `${timing.id} - ${integer(timing.spanBlocks)} block window` : 'None'],
                  ['Tokens in', trader ? amount(trader.tokensIn) : '-'],
                ],
              });
            })
          ),
          groups: (data.clusters || []).map((cluster) => ({
            id: cluster.id,
            label: `${cluster.id} - ${cluster.size} wallets`,
          })),
          legend: [
            ...(data.clusters || []).slice(0, 3).map((cluster) => ({
              color: seriesColor(cluster.colorIndex),
              label: `${cluster.id} - shared ${cluster.level} funder`,
            })),
            ...((data.clusters || []).length > 3
              ? [{ color: 'var(--series-other)', label: `Clusters past the third (${data.clusters.length - 3})` }]
              : []),
            { color: 'var(--status-warning)', label: 'Also funded inside a tight block window' },
          ],
          valueLabel: 'Supply share',
          hint: 'One cluster per shared funder - drag a bubble out to read it',
          ariaLabel: 'Bubble groups of wallets that share a funding source',
          emptyMessage: 'No two trading wallets share a funding source.',
        }),
    }),
    panel({
      title: 'Funding clusters',
      subtitle:
        'Trading wallets grouped by the address that first financed them, at one hop (L1) and two hops (L2)',
      flush: true,
      body: clusterTable(data),
    }),
    panel({
      title: 'Timing groups',
      subtitle: 'Wallets funded from one source inside a 60-block window - the scripted-distribution signature',
      flush: true,
      body: timing,
    }),
  ]);
}

function devPane(data) {
  const dev = data.dev;
  if (!dev) {
    return el('div', { class: 'stack' }, [
      panel({
        title: 'Deployer',
        body: emptyState('No mint-from-zero transfer was found in the indexed history.'),
      }),
    ]);
  }

  return el('div', { class: 'stack' }, [
    panel({
      title: 'Deployer and mint',
      subtitle: 'Who created the supply, and what they have done with it since',
      body: tiles([
        {
          label: 'Mint recipient',
          value: `<span class="addr">${shortAddress(dev.mintRecipient, 8)}</span>`,
          sub: 'First wallet to hold supply',
        },
        {
          label: 'Mint sender',
          value: dev.creator ? `<span class="addr">${shortAddress(dev.creator, 8)}</span>` : '-',
          sub: 'Signed the mint transaction',
        },
        {
          label: 'Total minted',
          value: amount(dev.mintedTotal),
          sub:
            dev.mintCount > 1
              ? `${integer(dev.mintCount)} mint transfers - first was ${amount(dev.firstMintAmount)}`
              : 'Single mint transfer',
        },
        {
          label: 'Deployer received',
          value: amount(dev.devReceived),
          sub: 'Everything the mint recipient ever took in',
        },
        {
          label: 'Still held',
          value: amount(dev.devHolding),
          sub: `${percent(dev.devHoldingShare, 2)} of supply`,
          tone: dev.devHoldingShare >= 20 ? 'out' : undefined,
        },
        {
          label: 'Moved out',
          value: amount(dev.devSold),
          sub: `${percent(dev.devSoldShare, 2)} of what it received`,
          tone: 'out',
        },
        { label: 'Mint block', value: blockNumber(dev.mintBlock), sub: dev.mintTs ? relativeTime(dev.mintTs) : '' },
        { label: 'Mint time', value: dev.mintTs ? timestamp(dev.mintTs) : '-' },
      ]),
    }),
    vizPanel({
      title: 'What the deployer did with the supply',
      subtitle: 'Area is the token amount - what it still holds against what it has moved on',
      render: (host) =>
        renderBubbles(host, {
          items: [
            {
              id: 'held',
              label: 'STILL HELD',
              value: dev.devHolding || 0,
              display: amount(dev.devHolding),
              color: 'var(--series-1)',
              title: 'Still held by the deployer',
              subtitle: dev.mintRecipient,
              rows: [
                ['Share of supply', percent(dev.devHoldingShare, 2)],
                ['Received in total', amount(dev.devReceived)],
              ],
            },
            {
              id: 'moved',
              label: 'MOVED OUT',
              value: dev.devSold || 0,
              display: amount(dev.devSold),
              color: 'var(--series-2)',
              title: 'Moved out of the deployer wallet',
              subtitle: dev.mintRecipient,
              rows: [
                ['Share of what it received', percent(dev.devSoldShare, 2)],
                ['Received in total', amount(dev.devReceived)],
              ],
            },
          ],
          legend: [
            { color: 'var(--series-1)', label: 'Still in the deployer wallet' },
            { color: 'var(--series-2)', label: 'Moved out of it' },
          ],
          valueLabel: 'Tokens',
          hint: 'Moved out is not the same as sold - it is everything that left the wallet',
          ariaLabel: 'Bubbles comparing the supply the deployer still holds against what it moved out',
        }),
    }),
    panel({
      title: 'Mint transaction',
      flush: true,
      body: el('div', { class: 'panel__body' }, [
        el('div', { class: 'ladder__meta' }, [
          hashCell(dev.txHash),
          el('span', { text: blockNumber(dev.mintBlock) }),
          el('span', { class: 'addr', text: dev.txHash }),
        ]),
      ]),
    }),
  ]);
}

function transfersPane(data) {
  const table = dataTable({
    rows: data.transfers,
    exportName: `fundtrace-${data.address.slice(0, 10)}-transfers.csv`,
    initialSort: { key: 'block', dir: 'desc' },
    searchKeys: ['from', 'to', 'hash'],
    rowKey: (row) => `${row.hash}-${row.from}-${row.to}`,
    emptyMessage: 'No transfers were indexed for this token.',
    columns: [
      { key: 'from', label: 'From', render: (row) => addressCell(row.from) },
      { key: 'to', label: 'To', render: (row) => addressCell(row.to) },
      { key: 'value', label: 'Amount', numeric: true, render: (row) => amount(row.value) },
      { key: 'share', label: 'Supply %', numeric: true, render: (row) => percent(row.share, 4) },
      { key: 'block', label: 'Block', numeric: true, render: (row) => blockNumber(row.block) },
      { key: 'ts', label: 'Time', numeric: true, render: (row) => (row.ts ? timestamp(row.ts) : '-') },
      { key: 'hash', label: 'Tx', sortable: false, render: (row) => hashCell(row.hash) },
    ],
  });

  return el('div', { class: 'stack' }, [
    vizPanel({
      title: 'Transfers as bubbles',
      subtitle: 'The largest indexed transfers by supply share - mints, burns and wallet-to-wallet moves',
      render: (host) =>
        renderBubbles(host, {
          items: data.transfers.map((row) => {
            const kind = row.from === ZERO_ADDRESS ? 'mint' : BURN_SINKS.has(row.to) ? 'burn' : 'move';
            return {
              id: `${row.hash}-${row.from}-${row.to}-${row.block}`,
              label: kind === 'move' ? '' : kind.toUpperCase(),
              value: row.share || 0,
              display: `${amount(row.value)} (${percent(row.share, 4)})`,
              color:
                kind === 'mint'
                  ? 'var(--status-critical)'
                  : kind === 'burn'
                    ? 'var(--series-other)'
                    : 'var(--series-1)',
              title: `${shortAddress(row.from, 6)} -> ${shortAddress(row.to, 6)}`,
              subtitle: row.hash,
              rows: [
                ['From', row.from],
                ['To', row.to],
                ['Block', blockNumber(row.block)],
                ['Time', row.ts ? timestamp(row.ts) : '-'],
              ],
            };
          }),
          legend: [
            { color: 'var(--status-critical)', label: 'Mint from the zero address' },
            { color: 'var(--series-other)', label: 'Burn to a dead address' },
            { color: 'var(--series-1)', label: 'Wallet to wallet' },
          ],
          valueLabel: 'Supply share',
          ariaLabel: 'Bubble chart of token transfers, sized by supply share',
          emptyMessage: 'No transfers were indexed for this token.',
        }),
    }),
    panel({
      title: 'Transfer ledger',
      subtitle: `Most recent ${integer(data.transfers.length)} indexed transfers`,
      flush: true,
      body: table,
    }),
  ]);
}
