/** Wallet mode: funding trace, money flow, linked wallets, tokens, signals. */

import { el } from '../dom.js';
import {
  age,
  ageTitle,
  amount,
  blockNumber,
  blockWord,
  tokenWord,
  exact,
  integer,
  percent,
  relativeTime,
  shortAddress,
  timestamp,
} from '../format.js';
import {
  addressCell,
  emptyState,
  hashCell,
  note,
  panel,
  riskPanel,
  signed,
  tiles,
  vizPanel,
} from '../ui/components.js';
import { dataTable } from '../ui/table.js';
import { addressBubble, renderBubbles } from '../viz/bubbles.js';
import { renderTimeline } from '../viz/timeline.js';
import { renderTraceGraph } from '../viz/trace.js';

const IN_COLOR = 'var(--flow-in)';
const OUT_COLOR = 'var(--flow-out)';
const BOTH_COLOR = 'var(--series-3)';

export function walletTabs(data) {
  const s = data.summary;
  return [
    {
      id: 'overview',
      label: 'Overview',
      render: () => overviewPane(data),
    },
    {
      id: 'trace',
      label: 'Funding Trace',
      count: data.funding.depthReached,
      render: () => tracePane(data),
    },
    {
      id: 'flow',
      label: 'Money Flow',
      count: s.txCount,
      render: () => flowPane(data),
    },
    {
      id: 'linked',
      label: 'Linked Wallets',
      count: data.siblings.l1.length + data.siblings.l2.length,
      render: () => linkedPane(data),
    },
    {
      id: 'counterparties',
      label: 'Counterparties',
      count: s.counterpartyCount,
      render: () => counterpartyPane(data),
    },
    {
      id: 'tokens',
      label: 'Tokens',
      count: s.tokenCount,
      render: () => tokenPane(data),
    },
  ];
}

function overviewPane(data) {
  const s = data.summary;
  const f = data.funding.firstFunding;
  const family = data.family || 'evm';
  const native = data.nativeSymbol || 'ETH';

  const stack = el('div', { class: 'stack' }, [
    panel({
      title: 'Wallet at a glance',
      subtitle: `Indexed through ${blockWord(family)} ${blockNumber(s.lastBlock)}${
        s.chainHead ? ` - chain head ${blockNumber(s.chainHead)}` : ''
      }`,
      body: tiles([
        {
          label: 'Native balance',
          value: s.nativeBalance === null ? '-' : `${exact(s.nativeBalance, 6)} ${native}`,
          sub: 'On-chain balance right now',
        },
        {
          label: 'Total in',
          value: amount(s.inValue, 6),
          tone: 'in',
          sub: `${integer(s.inboundCount)} inbound transfers`,
        },
        {
          label: 'Total out',
          value: amount(s.outValue, 6),
          tone: 'out',
          sub: `${integer(s.outboundCount)} outbound transfers`,
        },
        {
          label: 'Net flow',
          value: `${s.netFlow > 0 ? '+' : ''}${amount(s.netFlow, 6)}`,
          sub: 'In minus out, native only',
        },
        {
          label: 'Counterparties',
          value: integer(s.counterpartyCount),
          sub: `Concentration ${percent((s.counterpartyConcentration || 0) * 100, 1)}`,
          help: 'Gini coefficient across counterparty volume. Higher means fewer partners dominate.',
        },
        {
          label: 'Transfers indexed',
          value: integer(s.txCount),
          sub: `${integer(s.nativeTxCount)} native / ${integer(s.tokenTxCount)} token`,
        },
        {
          label: 'Tokens touched',
          value: integer(s.tokenCount),
          sub: `Distinct ${tokenWord(family)}`,
        },
        {
          label: 'Wallet age',
          value: age(s.firstTs, { exact: s.firstTsExact !== false }),
          sub: s.firstTs ? `First seen ${timestamp(s.firstTs)}` : 'No first activity found',
          help: ageTitle(s.firstTs, s.firstTsExact !== false),
        },
        {
          label: 'First activity',
          value: s.firstBlock ? blockNumber(s.firstBlock) : '-',
          sub: s.firstTs ? relativeTime(s.firstTs) : 'Timestamp unavailable',
        },
      ]),
    }),
    panel({
      title: 'Funding origin',
      subtitle: 'The first external credit into this wallet, and where that money came from',
      body: f
        ? tiles([
            { label: 'First funded with', value: `${amount(f.value, 6)} ${f.asset || native}` },
            {
              label: 'Direct funder (L1)',
              value: `<span class="addr">${shortAddress(f.from, 8)}</span>`,
              sub: f.block ? blockNumber(f.block) : '',
            },
            {
              label: 'Deepest source traced',
              value: data.funding.origin
                ? `<span class="addr">${shortAddress(data.funding.origin, 8)}</span>`
                : '-',
              sub: `${data.funding.depthReached} hop${data.funding.depthReached === 1 ? '' : 's'} back`,
            },
            {
              label: 'Funded at',
              value: f.ts ? timestamp(f.ts) : blockNumber(f.block),
              sub: f.ts ? relativeTime(f.ts) : 'Block time unavailable',
            },
          ])
        : emptyState('No external native funding was found for this wallet.'),
    }),
    vizPanel({
      title: 'Where the value went',
      subtitle: 'Every counterparty as a bubble, split by which way the value moved',
      render: (host) =>
        renderBubbles(host, {
          items: data.counterparties.map((row) =>
            addressBubble(row.address, {
              label: `..${row.address.slice(-6)}`,
              group: row.direction,
              value: row.volume,
              display: amount(row.volume, 6),
              color: row.direction === 'in' ? IN_COLOR : row.direction === 'out' ? OUT_COLOR : BOTH_COLOR,
              rows: [
                ['Received from', amount(row.inValue, 6)],
                ['Sent to', amount(row.outValue, 6)],
                ['Transfers', integer(row.txCount)],
              ],
            })
          ),
          groups: [
            { id: 'in', label: 'Funded this wallet' },
            { id: 'both', label: 'Both ways' },
            { id: 'out', label: 'Received from it' },
          ].filter((group) => data.counterparties.some((row) => row.direction === group.id)),
          legend: [
            { color: IN_COLOR, label: 'Only sent value to this wallet' },
            { color: BOTH_COLOR, label: 'Value moved both ways' },
            { color: OUT_COLOR, label: 'Only received value from it' },
          ],
          valueLabel: 'Total volume',
          limit: 60,
          ariaLabel: 'Bubble chart of counterparties grouped by direction of value',
          emptyMessage: 'No native counterparties were indexed.',
        }),
    }),
    riskPanel(data.risk, { title: 'Signals' }),
    panel({
      title: 'Activity over time',
      subtitle: `Native and token value moved, bucketed by ${blockWord(family)} range`,
      flush: true,
      body: renderTimeline(data.timeline, { label: `Per ${blockWord(family)} bucket` }),
    }),
  ]);

  if (data.truncated) {
    stack.prepend(
      note(
        'This wallet has more history than a single scan can index. Figures below cover the most recent indexed pages, not the complete lifetime.'
      )
    );
  }

  return stack;
}

function tracePane(data) {
  const chain = data.funding.chain;

  const graphHost = el('div');
  const graphPanel = panel({
    title: 'Funding trace graph',
    subtitle: 'The wallet, its funding ancestry, sibling wallets and active counterparties',
    flush: true,
    body: graphHost,
  });
  queueMicrotask(() => renderTraceGraph(graphHost, data));

  const ladder = chain.length
    ? el('div', { class: 'ladder' }, [
        el('div', { class: 'ladder__step', dataset: { kind: 'target' } }, [
          el('div', { class: 'ladder__body' }, [
            el('div', { class: 'ladder__title' }, [
              'Scanned wallet',
              el('span', { class: 'badge', text: 'DEPTH 0' }),
            ]),
            el('div', { class: 'ladder__meta' }, [
              el('span', { class: 'addr', text: data.address }),
            ]),
          ]),
        ]),
        ...chain.map((hop, index) =>
          el(
            'div',
            {
              class: 'ladder__step',
              dataset: { kind: index === chain.length - 1 ? 'origin' : 'hop' },
            },
            [
              el('div', { class: 'ladder__body' }, [
                el('div', { class: 'ladder__title' }, [
                  `Funded by L${hop.depth}`,
                  el('span', { class: 'badge', text: `DEPTH ${hop.depth}` }),
                  index === chain.length - 1
                    ? el('span', { class: 'badge badge--s2', text: 'DEEPEST TRACED' })
                    : null,
                ]),
                el('div', { class: 'ladder__meta' }, [
                  addressCell(hop.funder),
                  el('span', { text: `${amount(hop.value, 6)} ${hop.asset}` }),
                  el('span', { text: blockNumber(hop.block) }),
                  hop.ts ? el('span', { text: timestamp(hop.ts) }) : null,
                  hashCell(hop.hash),
                ]),
              ]),
            ]
          )
        ),
      ])
    : emptyState('No funding ancestry could be traced for this wallet.');

  return el('div', { class: 'stack' }, [
    graphPanel,
    panel({
      title: 'Funding chain',
      subtitle: `Traced ${data.funding.depthReached} hop${
        data.funding.depthReached === 1 ? '' : 's'
      } back - stopped because the ${
        data.funding.terminated === 'depth-limit' ? 'depth limit was reached' : 'trail ran out'
      }`,
      flush: true,
      body: ladder,
    }),
  ]);
}

function flowPane(data) {
  const rows = data.transfers;
  const table = dataTable({
    rows,
    exportName: `fundtrace-${data.address.slice(0, 10)}-transfers.csv`,
    initialSort: { key: 'block', dir: 'desc' },
    searchKeys: ['from', 'to', 'hash', 'asset', 'category'],
    emptyMessage: 'No transfers were indexed for this wallet.',
    rowKey: (row) => row.hash,
    columns: [
      {
        key: 'direction',
        label: 'Dir',
        render: (row) =>
          `<span class="badge badge--${row.direction === 'in' ? 's1' : 's2'}">${
            row.direction === 'in' ? 'IN' : 'OUT'
          }</span>`,
      },
      { key: 'from', label: 'From', render: (row) => addressCell(row.from) },
      { key: 'to', label: 'To', render: (row) => addressCell(row.to) },
      {
        key: 'value',
        label: 'Amount',
        numeric: true,
        render: (row) =>
          `<span class="${row.direction === 'in' ? 'val-pos' : 'val-neg'}">${amount(row.value, 6)}</span>`,
      },
      { key: 'asset', label: 'Asset', render: (row) => row.asset || '-' },
      {
        key: 'category',
        label: 'Type',
        render: (row) => `<span class="badge">${row.category || '-'}</span>`,
      },
      { key: 'block', label: 'Block', numeric: true, render: (row) => blockNumber(row.block) },
      {
        key: 'ts',
        label: 'Time',
        numeric: true,
        render: (row) => (row.ts ? timestamp(row.ts) : '-'),
      },
      { key: 'hash', label: 'Tx', render: (row) => hashCell(row.hash), sortable: false },
    ],
  });

  return el('div', { class: 'stack' }, [
    vizPanel({
      title: 'Transfers as bubbles',
      subtitle: 'The largest indexed transfers - area is the amount, colour is the direction',
      render: (host) =>
        renderBubbles(host, {
          items: rows.map((row) => ({
            id: `${row.hash}-${row.from}-${row.to}-${row.block}`,
            label: row.direction === 'in' ? 'IN' : 'OUT',
            value: row.value,
            display: `${amount(row.value, 6)} ${row.asset || ''}`.trim(),
            color: row.direction === 'in' ? IN_COLOR : OUT_COLOR,
            title: `${row.direction === 'in' ? 'Received from' : 'Sent to'} ${shortAddress(
              row.direction === 'in' ? row.from : row.to,
              8
            )}`,
            subtitle: row.direction === 'in' ? row.from : row.to,
            rows: [
              ['Asset', row.asset || '-'],
              ['Type', row.category || '-'],
              ['Block', blockNumber(row.block)],
              ['Time', row.ts ? timestamp(row.ts) : '-'],
            ],
          })),
          legend: [
            { color: IN_COLOR, label: 'Value in' },
            { color: OUT_COLOR, label: 'Value out' },
          ],
          valueLabel: 'Amount',
          hint: 'Amounts are per transfer and per asset, so bubbles compare within an asset, not across',
          ariaLabel: 'Bubble chart of indexed transfers, sized by amount',
          emptyMessage: 'No transfers were indexed for this wallet.',
        }),
    }),
    panel({
      title: 'Money flow',
      subtitle: `${integer(rows.length)} indexed native and token transfers, newest first`,
      flush: true,
      body: table,
    }),
  ]);
}

function linkedPane(data) {
  const { l1, l2, tightWindow } = data.siblings;

  const body = el('div', { class: 'stack' });

  if (tightWindow !== null && tightWindow !== undefined) {
    body.append(
      note(
        `<strong>Timing cluster.</strong> This wallet and ${l1.length} sibling wallets were all funded from the same address inside a ${tightWindow}-block window - the signature of scripted distribution.`
      )
    );
  }

  body.append(
    vizPanel({
      title: 'Linked wallets as bubbles',
      subtitle: 'Every wallet financed by the same source - area is what it was funded with',
      render: (host) =>
        renderBubbles(host, {
          items: [
            ...l1.map((row) =>
              addressBubble(row.address, {
                label: `..${row.address.slice(-6)}`,
                group: 'l1',
                value: row.value,
                display: amount(row.value, 6),
                color: 'var(--series-1)',
                rows: [
                  ['Funded by', `${shortAddress(data.funding.l1Source, 8)} (L1)`],
                  ['First funded', blockNumber(row.firstBlock)],
                  ['Transfers', integer(row.txCount)],
                ],
              })
            ),
            ...l2.map((row) =>
              addressBubble(row.address, {
                label: `..${row.address.slice(-6)}`,
                group: 'l2',
                value: row.value,
                display: amount(row.value, 6),
                color: 'var(--series-3)',
                rows: [
                  ['Funded by', `${shortAddress(data.funding.l2Source, 8)} (L2)`],
                  ['First funded', blockNumber(row.firstBlock)],
                  ['Transfers', integer(row.txCount)],
                ],
              })
            ),
          ],
          groups: [
            ...(l1.length ? [{ id: 'l1', label: `Direct funder - ${l1.length}` }] : []),
            ...(l2.length ? [{ id: 'l2', label: `Second hop - ${l2.length}` }] : []),
          ],
          legend: [
            { color: 'var(--series-1)', label: 'Financed by the direct funder (L1)' },
            { color: 'var(--series-3)', label: 'Financed by the second-hop funder (L2)' },
          ],
          valueLabel: 'Funded with',
          ariaLabel: 'Bubble chart of wallets financed by the same sources',
          emptyMessage: 'No other wallets were funded by these sources in the indexed history.',
        }),
    })
  );

  body.append(
    panel({
      title: 'Siblings from the direct funder (L1)',
      subtitle: data.funding.l1Source
        ? `Other wallets financed by ${shortAddress(data.funding.l1Source, 10)}`
        : 'No direct funder was identified',
      flush: true,
      body: siblingTable(l1, data, 'l1'),
    })
  );

  body.append(
    panel({
      title: 'Siblings from the second-hop funder (L2)',
      subtitle: data.funding.l2Source
        ? `Other wallets financed by ${shortAddress(data.funding.l2Source, 10)}`
        : 'No second-hop funder was identified',
      flush: true,
      body: siblingTable(l2, data, 'l2'),
    })
  );

  return body;
}

function siblingTable(rows, data, level) {
  return dataTable({
    rows,
    exportName: `fundtrace-${data.address.slice(0, 10)}-${level}-siblings.csv`,
    initialSort: { key: 'firstBlock', dir: 'asc' },
    searchKeys: ['address'],
    emptyMessage:
      level === 'l1'
        ? 'No other wallets were funded by this address in the indexed history.'
        : 'No second-hop siblings were found.',
    columns: [
      { key: 'address', label: 'Wallet', render: (row) => addressCell(row.address) },
      { key: 'value', label: 'Funded with', numeric: true, render: (row) => amount(row.value, 6) },
      { key: 'txCount', label: 'Transfers', numeric: true },
      {
        key: 'firstBlock',
        label: 'First funded',
        numeric: true,
        render: (row) => blockNumber(row.firstBlock),
      },
      {
        key: 'firstTs',
        label: 'When',
        numeric: true,
        render: (row) => (row.firstTs ? timestamp(row.firstTs) : '-'),
      },
    ],
  });
}

function counterpartyPane(data) {
  const table = dataTable({
    rows: data.counterparties,
    exportName: `fundtrace-${data.address.slice(0, 10)}-counterparties.csv`,
    initialSort: { key: 'volume', dir: 'desc' },
    searchKeys: ['address', 'direction'],
    emptyMessage: 'No native counterparties were indexed.',
    columns: [
      { key: 'address', label: 'Counterparty', render: (row) => addressCell(row.address) },
      {
        key: 'direction',
        label: 'Flow',
        render: (row) =>
          `<span class="badge badge--${
            row.direction === 'in' ? 's1' : row.direction === 'out' ? 's2' : 's3'
          }">${row.direction.toUpperCase()}</span>`,
      },
      { key: 'inValue', label: 'Received from', numeric: true, render: (row) => amount(row.inValue, 6) },
      { key: 'outValue', label: 'Sent to', numeric: true, render: (row) => amount(row.outValue, 6) },
      { key: 'net', label: 'Net', numeric: true, render: (row) => signed(row.net) },
      { key: 'volume', label: 'Total volume', numeric: true, render: (row) => amount(row.volume, 6) },
      { key: 'txCount', label: 'Txs', numeric: true },
      {
        key: 'firstBlock',
        label: 'First seen',
        numeric: true,
        render: (row) => blockNumber(row.firstBlock),
      },
      {
        key: 'lastBlock',
        label: 'Last seen',
        numeric: true,
        render: (row) => blockNumber(row.lastBlock),
      },
    ],
  });

  return el('div', { class: 'stack' }, [
    vizPanel({
      title: 'Counterparties as bubbles',
      subtitle: 'Area is the total value exchanged - colour is which way it went',
      render: (host) =>
        renderBubbles(host, {
          items: data.counterparties.map((row) =>
            addressBubble(row.address, {
              label: row.direction.toUpperCase(),
              value: row.volume,
              display: amount(row.volume, 6),
              color: row.direction === 'in' ? IN_COLOR : row.direction === 'out' ? OUT_COLOR : BOTH_COLOR,
              rows: [
                ['Received from', amount(row.inValue, 6)],
                ['Sent to', amount(row.outValue, 6)],
                ['Net', `${row.net > 0 ? '+' : ''}${amount(row.net, 6)}`],
                ['Transfers', integer(row.txCount)],
                ['First seen', blockNumber(row.firstBlock)],
                ['Last seen', blockNumber(row.lastBlock)],
              ],
            })
          ),
          legend: [
            { color: IN_COLOR, label: 'Only sent value to this wallet' },
            { color: OUT_COLOR, label: 'Only received value from it' },
            { color: BOTH_COLOR, label: 'Value moved both ways' },
          ],
          valueLabel: 'Total volume',
          ariaLabel: 'Bubble chart of counterparties, sized by value exchanged',
          emptyMessage: 'No native counterparties were indexed.',
        }),
    }),
    panel({
      title: 'Counterparties',
      subtitle: 'Every address this wallet exchanged native value with, ranked by volume',
      flush: true,
      body: table,
    }),
  ]);
}

function tokenPane(data) {
  const table = dataTable({
    rows: data.tokens,
    exportName: `fundtrace-${data.address.slice(0, 10)}-tokens.csv`,
    initialSort: { key: 'txCount', dir: 'desc' },
    searchKeys: ['contract', 'symbol'],
    emptyMessage: 'This wallet has no indexed ERC-20 activity.',
    rowKey: (row) => row.contract,
    columns: [
      { key: 'symbol', label: 'Token', render: (row) => `<strong>${row.symbol}</strong>` },
      { key: 'contract', label: 'Contract', render: (row) => addressCell(row.contract) },
      { key: 'inValue', label: 'Received', numeric: true, render: (row) => amount(row.inValue) },
      { key: 'outValue', label: 'Sent', numeric: true, render: (row) => amount(row.outValue) },
      { key: 'balance', label: 'Net held', numeric: true, render: (row) => signed(row.balance) },
      { key: 'txCount', label: 'Transfers', numeric: true },
      { key: 'counterparties', label: 'Counterparties', numeric: true },
      {
        key: 'firstBlock',
        label: 'First seen',
        numeric: true,
        render: (row) => blockNumber(row.firstBlock),
      },
    ],
  });

  return el('div', { class: 'stack' }, [
    vizPanel({
      title: 'Token positions as bubbles',
      subtitle: 'Area is how many transfers the wallet made in that token - colour is whether it still holds it',
      render: (host) =>
        renderBubbles(host, {
          items: data.tokens.map((row) => ({
            id: row.contract,
            label: row.symbol,
            value: row.txCount,
            display: `${integer(row.txCount)} transfers`,
            color: row.balance > 0 ? IN_COLOR : row.balance < 0 ? OUT_COLOR : 'var(--series-other)',
            title: row.symbol,
            subtitle: row.contract,
            rows: [
              ['Received', amount(row.inValue)],
              ['Sent', amount(row.outValue)],
              ['Net held', `${row.balance > 0 ? '+' : ''}${amount(row.balance)}`],
              ['Counterparties', integer(row.counterparties)],
              ['First seen', blockNumber(row.firstBlock)],
            ],
          })),
          legend: [
            { color: IN_COLOR, label: 'Still holding a net position' },
            { color: OUT_COLOR, label: 'Sent out more than it received' },
            { color: 'var(--series-other)', label: 'Net flat' },
          ],
          valueLabel: 'Transfers',
          ariaLabel: 'Bubble chart of token positions, sized by transfer count',
          emptyMessage: 'This wallet has no indexed ERC-20 activity.',
        }),
    }),
    panel({
      title: 'Token positions',
      subtitle:
        'Net held is computed from indexed transfers, so it can differ from the live on-chain balance',
      flush: true,
      body: table,
    }),
  ]);
}
