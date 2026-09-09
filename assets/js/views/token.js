/** Contract mode: bubblemap, holders, traders, clusters, dev, transfers. */

import { addressUrl } from '../api.js';
import { el } from '../dom.js';
import {
  amount,
  blockNumber,
  exact,
  integer,
  percent,
  relativeTime,
  shortAddress,
  timestamp,
  usd,
} from '../format.js';
import {
  addressCell,
  clusterBadges,
  emptyState,
  hashCell,
  note,
  panel,
  riskPanel,
  shareCell,
  tagList,
  tiles,
} from '../ui/components.js';
import { dataTable } from '../ui/table.js';
import { bubbleInspector, renderBubblemap } from '../viz/bubblemap.js';
import { renderTimeline } from '../viz/timeline.js';

export function tokenTabs(data) {
  return [
    { id: 'overview', label: 'Overview', render: () => overviewPane(data) },
    {
      id: 'bubblemap',
      label: 'Bubblemap',
      count: data.bubblemap?.nodes?.length || 0,
      render: () => bubblemapPane(data),
    },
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
    initialSort: { key: 'nativeSpent', dir: 'desc' },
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
        key: 'nativeSpent',
        label: 'Verified native in',
        numeric: true,
        render: (row) =>
          row.nativeSpent
            ? `<span title="Verified across ${row.nativeVerifiedTxs} of ${row.nativeSampledTxs} sampled entry txs">${exact(row.nativeSpent, 6)}</span>`
            : '-',
        help: 'Native value the wallet itself sent on its token-entry transactions. Blank when unprovable.',
      },
      {
        key: 'investedUsd',
        label: 'Invested USD',
        numeric: true,
        render: () => '<span class="muted">-</span>',
        help: 'Requires a verified quote-price source; never estimated.',
      },
      {
        key: 'pnlUsd',
        label: 'PNL USD',
        numeric: true,
        render: () => '<span class="muted">-</span>',
        help: 'Requires a verified quote-price source; never estimated.',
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
      'USD and PNL columns stay blank on purpose. Robinhood Chain has no verifiable quote-price feed wired into this build, and FundTrace will not print a number it cannot prove. <strong>Verified native in</strong> only counts value the wallet itself sent on its own token-entry transactions.'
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
          label: 'Verified native in',
          value: trader.nativeSpent ? exact(trader.nativeSpent, 6) : '-',
          sub: `${trader.nativeVerifiedTxs}/${trader.nativeSampledTxs} entry txs verified`,
        },
        { label: 'Invested USD', value: usd(trader.investedUsd), sub: 'No quote source' },
        { label: 'PNL USD', value: usd(trader.pnlUsd), sub: 'No quote source' },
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

  return el('div', { class: 'stack' }, [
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
    panel({
      title: 'Transfer ledger',
      subtitle: `Most recent ${integer(data.transfers.length)} indexed transfers`,
      flush: true,
      body: table,
    }),
  ]);
}
