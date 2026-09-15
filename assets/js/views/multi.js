/** Multi-wallet mode: relationships, shared funders, groups and the network. */

import { el } from '../dom.js';
import {
  amount,
  blockNumber,
  exact,
  integer,
  relativeTime,
  shortAddress,
  timestamp,
} from '../format.js';
import { addressCell, emptyState, hashCell, note, panel, riskPanel, signed, tiles } from '../ui/components.js';
import { dataTable } from '../ui/table.js';
import { renderRelationGraph } from '../viz/relations.js';

const RELATION_LABEL = {
  funder: 'Funded it',
  direct: 'Direct transfer',
  'shared-funder': 'Shared funder',
  'shared-counterparty': 'Shared counterparty',
};

const RELATION_TONE = {
  funder: 'critical',
  direct: 's2',
  'shared-funder': 's3',
  'shared-counterparty': 'other',
};

export function multiTabs(data) {
  const s = data.summary;
  return [
    { id: 'overview', label: 'Overview', render: () => overviewPane(data) },
    { id: 'relationships', label: 'Relationships', count: s.pairCount, render: () => relationshipPane(data) },
    { id: 'funders', label: 'Funders', count: s.sharedFunderCount, render: () => funderPane(data) },
    { id: 'groups', label: 'Groups', count: s.groupCount, render: () => groupPane(data) },
    { id: 'network', label: 'Network', count: s.walletCount, render: () => networkPane(data) },
    { id: 'wallets', label: 'Wallets', count: s.walletCount, render: () => walletPane(data) },
  ];
}

function relationBadges(types) {
  return el(
    'span',
    { class: 'badgelist' },
    types.map((type) =>
      el('span', { class: `badge badge--${RELATION_TONE[type] || 'other'}`, text: RELATION_LABEL[type] || type })
    )
  );
}

function walletChips(addresses, limit = 8) {
  const shown = addresses.slice(0, limit);
  return el('span', { class: 'badgelist' }, [
    ...shown.map((address) => el('span', { class: 'badge', title: address, text: shortAddress(address, 6) })),
    addresses.length > limit
      ? el('span', { class: 'badge badge--other', text: `+${addresses.length - limit} more` })
      : null,
  ]);
}

// ---------- Overview ----------

function overviewPane(data) {
  const s = data.summary;
  const topFunder = data.sharedFunders[0];

  const stack = el('div', { class: 'stack' }, [
    panel({
      title: 'The set at a glance',
      subtitle: `${integer(s.walletCount)} wallets traced two levels back up their funding chains`,
      body: tiles([
        {
          label: 'Wallets traced',
          value: integer(s.walletCount),
          sub: data.requested > s.walletCount ? `${integer(data.requested)} submitted` : 'All submitted wallets',
        },
        {
          label: 'Linked wallets',
          value: integer(s.linkedCount),
          sub: `${integer(s.isolatedCount)} with no link to the rest`,
          help: 'Wallets that share a funder, moved value to another submitted wallet, or share a counterparty.',
        },
        {
          label: 'Relationships',
          value: integer(s.pairCount),
          sub: `${integer(s.directPairCount)} direct - ${integer(s.sharedFunderPairCount)} shared funder`,
        },
        {
          label: 'Groups',
          value: integer(s.groupCount),
          sub: 'Connected sets of related wallets',
        },
        {
          label: 'Shared funders',
          value: integer(s.sharedFunderCount),
          sub: topFunder ? `Largest financed ${integer(topFunder.size)} wallets` : 'No source financed two of them',
        },
        {
          label: 'Tightest funding window',
          value: s.tightestWindow === null || s.tightestWindow === undefined ? '-' : `${integer(s.tightestWindow)} blocks`,
          sub: 'Between wallets funded by one source',
          help: 'A near-simultaneous spread from one source is the scripted-distribution signature.',
        },
        {
          label: 'Combined balance',
          value: s.nativeBalance === null ? '-' : exact(s.nativeBalance, 6),
          sub: 'Native balance across the set',
        },
        {
          label: 'Combined in',
          value: amount(s.inValue, 6),
          tone: 'in',
          sub: `${integer(s.txCount)} transfers indexed`,
        },
        {
          label: 'Combined out',
          value: amount(s.outValue, 6),
          tone: 'out',
          sub: `Net ${s.netFlow > 0 ? '+' : ''}${amount(s.netFlow, 6)}`,
        },
      ]),
    }),
    riskPanel(data.risk, { title: 'Signals across the set' }),
    panel({
      title: 'How these wallets connect',
      subtitle: 'Every relationship is a two-levels-deep statement about indexed transfers',
      body: el('div', { class: 'tiles' }, [
        methodTile('Funded it', 'One submitted wallet appears in another one’s funding chain, one or two hops up. Same money, not just a shared source.'),
        methodTile('Direct transfer', 'The two wallets moved native or token value to each other directly.'),
        methodTile('Shared funder', 'Both wallets trace back to the same address at level one or two - the bundling signature.'),
        methodTile('Shared counterparty', 'Both wallets transacted with the same third address. The weakest signal here: an exchange or router looks the same as a shared operator.'),
      ]),
    }),
  ]);

  if (data.truncated) {
    stack.prepend(
      note(
        'Some of these wallets have more history than a single scan can index. Relationships are computed from the indexed pages, so a link outside them would not be seen.'
      )
    );
  }

  if (s.skippedCount) {
    stack.prepend(
      note(
        `<strong>${integer(s.skippedCount)} wallet${
          s.skippedCount === 1 ? ' was' : 's were'
        } not traced.</strong> The scan ran out of its time budget before reaching them, so they are shown without data and count as unlinked. Re-scan with fewer wallets to include them.`
      )
    );
  }

  return stack;
}

function methodTile(label, text) {
  return el('div', { class: 'tile' }, [
    el('div', { class: 'tile__label', text: label }),
    el('div', { class: 'tile__sub', style: 'margin-top:.4rem;font-size:var(--step--1)', text }),
  ]);
}

// ---------- Relationships ----------

function relationshipPane(data) {
  const body = el('div', { class: 'stack' });

  if (!data.pairs.length) {
    body.append(
      panel({
        title: 'Relationships',
        subtitle: 'Every pair of submitted wallets that shares a link',
        flush: true,
        body: emptyState(
          'No shared funder, direct transfer or shared counterparty was found between these wallets in the indexed history.'
        ),
      })
    );
    return body;
  }

  const table = dataTable({
    rows: data.pairs,
    exportName: 'fundtrace-multi-relationships.csv',
    initialSort: { key: 'strength', dir: 'desc' },
    searchKeys: ['a', 'b', 'summary', 'primary'],
    rowKey: (row) => `${row.a}-${row.b}`,
    emptyMessage: 'No relationships were found.',
    columns: [
      { key: 'a', label: 'Wallet A', render: (row) => addressCell(row.a) },
      { key: 'b', label: 'Wallet B', render: (row) => addressCell(row.b) },
      {
        key: 'primary',
        label: 'Link',
        render: (row) => relationBadges(row.types),
        exportValue: (row) => row.types.join(' + '),
      },
      {
        key: 'summary',
        label: 'What connects them',
        render: (row) => el('span', { text: row.summary }),
      },
      {
        key: 'evidence',
        label: 'Evidence',
        sortable: false,
        render: (row) => evidenceCell(row),
        exportValue: (row) => evidenceText(row),
      },
      {
        key: 'strength',
        label: 'Strength',
        numeric: true,
        render: (row) =>
          el('span', { class: 'sharecell' }, [
            el('span', { class: 'sharecell__bar' }, [el('span', { style: `width:${row.strength}%` })]),
            el('span', { class: 'num', text: String(row.strength) }),
          ]),
      },
    ],
  });

  body.append(
    panel({
      title: 'Relationships',
      subtitle: `${integer(data.pairs.length)} linked pair${
        data.pairs.length === 1 ? '' : 's'
      } out of ${integer((data.summary.walletCount * (data.summary.walletCount - 1)) / 2)} possible`,
      flush: true,
      body: table,
    })
  );

  if (data.bridges.length) {
    body.append(
      panel({
        title: 'Shared counterparties',
        subtitle: 'Third addresses that more than one of these wallets transacted with',
        flush: true,
        body: dataTable({
          rows: data.bridges,
          exportName: 'fundtrace-multi-shared-counterparties.csv',
          initialSort: { key: 'size', dir: 'desc' },
          searchKeys: ['address'],
          emptyMessage: 'No shared counterparties were found.',
          columns: [
            { key: 'address', label: 'Address', render: (row) => addressCell(row.address) },
            { key: 'size', label: 'Wallets', numeric: true },
            {
              key: 'wallets',
              label: 'Which wallets',
              sortable: false,
              render: (row) => walletChips(row.wallets.map((w) => w.address)),
              exportValue: (row) => row.wallets.map((w) => w.address).join(' '),
            },
            { key: 'volume', label: 'Combined volume', numeric: true, render: (row) => amount(row.volume, 6) },
            { key: 'txCount', label: 'Transfers', numeric: true },
          ],
        }),
      })
    );
  }

  return body;
}

function evidenceCell(pair) {
  const parts = el('div', { class: 'stackmini' });
  for (const relation of pair.relations) {
    if (relation.type === 'direct') {
      parts.append(
        el('div', {}, [
          el('span', { class: 'badge badge--s2', text: 'DIRECT' }),
          el('span', {
            style: 'margin-left:.35rem',
            text: `${amount(relation.aToB, 6)} A→B / ${amount(relation.bToA, 6)} B→A, ${integer(
              relation.txCount
            )} tx`,
          }),
        ])
      );
    }
    if (relation.type === 'funder') {
      parts.append(
        el('div', {}, [
          el('span', { class: 'badge badge--critical', text: `L${relation.depth}` }),
          el('span', { style: 'margin-left:.35rem', text: `${amount(relation.value, 6)} at ` }),
          relation.block ? el('span', { text: blockNumber(relation.block) }) : null,
          relation.hash ? hashCell(relation.hash) : null,
        ])
      );
    }
    if (relation.type === 'shared-funder') {
      parts.append(
        el('div', {}, [
          el('span', { class: 'badge badge--s3', text: `L${relation.aDepth}/L${relation.bDepth}` }),
          addressCell(relation.source),
          relation.spanBlocks !== null && relation.spanBlocks !== undefined
            ? el('span', {
                class: relation.tight ? 'badge badge--warning' : 'badge',
                text: `${integer(relation.spanBlocks)} blocks apart`,
              })
            : null,
        ])
      );
    }
    if (relation.type === 'shared-counterparty') {
      parts.append(
        el('div', {}, [
          el('span', { class: 'badge badge--other', text: `${integer(relation.count)} shared` }),
          walletChips(relation.addresses, 3),
        ])
      );
    }
  }
  return parts;
}

function evidenceText(pair) {
  return pair.relations
    .map((relation) => {
      if (relation.type === 'direct') return `direct ${relation.aToB}/${relation.bToA} in ${relation.txCount} tx`;
      if (relation.type === 'funder') return `${relation.funder} funded ${relation.funded} (L${relation.depth})`;
      if (relation.type === 'shared-funder') return `shared funder ${relation.source} (L${relation.aDepth}/L${relation.bDepth})`;
      return `${relation.count} shared counterparties`;
    })
    .join('; ');
}

// ---------- Funders ----------

function funderPane(data) {
  const body = el('div', { class: 'stack' });
  const tight = data.sharedFunders.filter((f) => f.tight);

  if (tight.length) {
    const tightest = tight.reduce((best, f) => (f.spanBlocks < best.spanBlocks ? f : best));
    body.append(
      note(
        `<strong>Timing cluster.</strong> ${tightest.size} of these wallets were financed by ${shortAddress(
          tightest.address,
          10
        )} inside a ${integer(tightest.spanBlocks)}-block window - the signature of scripted distribution.`
      )
    );
  }

  body.append(
    panel({
      title: 'Shared funding sources',
      subtitle: 'Addresses that financed more than one of the submitted wallets, at level one or two',
      flush: true,
      body: dataTable({
        rows: data.sharedFunders,
        exportName: 'fundtrace-multi-shared-funders.csv',
        initialSort: { key: 'size', dir: 'desc' },
        searchKeys: ['address', 'level'],
        emptyMessage: 'No source financed more than one of these wallets within two hops.',
        columns: [
          { key: 'address', label: 'Funding source', render: (row) => addressCell(row.address) },
          {
            key: 'level',
            label: 'Level',
            render: (row) => `<span class="badge badge--s3">${row.level}</span>`,
          },
          { key: 'size', label: 'Wallets funded', numeric: true },
          {
            key: 'wallets',
            label: 'Which wallets',
            sortable: false,
            render: (row) => walletChips(row.wallets.map((w) => w.address)),
            exportValue: (row) => row.wallets.map((w) => w.address).join(' '),
          },
          { key: 'value', label: 'Total sent', numeric: true, render: (row) => amount(row.value, 6) },
          { key: 'firstBlock', label: 'First funded', numeric: true, render: (row) => blockNumber(row.firstBlock) },
          {
            key: 'spanBlocks',
            label: 'Window',
            numeric: true,
            render: (row) =>
              row.spanBlocks === null || row.spanBlocks === undefined
                ? '-'
                : `<span class="${row.tight ? 'badge badge--warning' : 'num'}">${integer(row.spanBlocks)} blocks</span>`,
          },
        ],
      }),
    })
  );

  body.append(
    panel({
      title: 'Funding chain per wallet',
      subtitle: 'The direct funder (L1) and that funder’s own funder (L2) for every submitted wallet',
      flush: true,
      body: dataTable({
        rows: data.wallets,
        exportName: 'fundtrace-multi-funding.csv',
        initialSort: { key: 'l1Block', dir: 'asc' },
        searchKeys: ['address', 'l1Funder', 'l2Funder'],
        emptyMessage: 'No wallets were traced.',
        columns: [
          { key: 'address', label: 'Wallet', render: (row) => addressCell(row.address) },
          { key: 'l1Funder', label: 'Direct funder (L1)', render: (row) => addressCell(row.l1Funder) },
          {
            key: 'l1Value',
            label: 'Funded with',
            numeric: true,
            render: (row) => (row.l1Value === null ? '-' : amount(row.l1Value, 6)),
          },
          { key: 'l1Block', label: 'At block', numeric: true, render: (row) => blockNumber(row.l1Block) },
          {
            key: 'l1Ts',
            label: 'When',
            numeric: true,
            render: (row) => (row.l1Ts ? timestamp(row.l1Ts) : '-'),
          },
          { key: 'l2Funder', label: 'Second hop (L2)', render: (row) => addressCell(row.l2Funder) },
          {
            key: 'l2Value',
            label: 'L2 amount',
            numeric: true,
            render: (row) => (row.l2Value === null ? '-' : amount(row.l2Value, 6)),
          },
          { key: 'l1Hash', label: 'Funding tx', sortable: false, render: (row) => hashCell(row.l1Hash) },
        ],
      }),
    })
  );

  return body;
}

// ---------- Groups ----------

function groupPane(data) {
  const body = el('div', { class: 'stack' });

  if (!data.groups.length) {
    body.append(
      panel({
        title: 'Wallet groups',
        subtitle: 'Connected sets of related wallets',
        flush: true,
        body: emptyState('No two of these wallets are connected, so there is nothing to group.'),
      })
    );
  }

  for (const group of data.groups) {
    body.append(
      panel({
        title: `${group.id} - ${integer(group.size)} wallets`,
        subtitle: `${integer(group.pairCount)} relationship${group.pairCount === 1 ? '' : 's'} inside this group - average strength ${group.strength}/100`,
        body: el('div', { class: 'stack' }, [
          el('div', {}, [
            el('div', { class: 'tile__label', text: 'Linked by' }),
            relationBadges(group.types),
          ]),
          group.sources.length
            ? el('div', {}, [
                el('div', { class: 'tile__label', style: 'margin-top:.6rem', text: 'Funding sources involved' }),
                el(
                  'div',
                  { class: 'badgelist' },
                  group.sources.map((source) => addressCell(source))
                ),
              ])
            : null,
          el('div', {}, [
            el('div', { class: 'tile__label', style: 'margin-top:.6rem', text: 'Wallets' }),
            el(
              'div',
              { class: 'badgelist' },
              group.wallets.map((wallet) => addressCell(wallet))
            ),
          ]),
        ]),
      })
    );
  }

  if (data.risk.isolated?.length) {
    body.append(
      panel({
        title: 'Unlinked wallets',
        subtitle: 'No relationship to any other submitted wallet was found in the indexed history',
        body: el(
          'div',
          { class: 'badgelist' },
          data.risk.isolated.map((wallet) => addressCell(wallet))
        ),
      })
    );
  }

  return body;
}

// ---------- Network ----------

function networkPane(data) {
  const host = el('div');
  const graph = panel({
    title: 'Relationship network',
    subtitle: 'Submitted wallets, their funders two levels up, and the counterparties they share',
    flush: true,
    body: host,
  });
  queueMicrotask(() => renderRelationGraph(host, data));
  return el('div', { class: 'stack' }, [graph]);
}

// ---------- Wallets ----------

function walletPane(data) {
  const table = dataTable({
    rows: data.wallets,
    exportName: 'fundtrace-multi-wallets.csv',
    initialSort: { key: 'links', dir: 'desc' },
    searchKeys: ['address', 'group'],
    emptyMessage: 'No wallets were traced.',
    columns: [
      {
        key: 'address',
        label: 'Wallet',
        render: (row) => addressCell(row.address, { tags: row.skipped ? ['not traced'] : [] }),
      },
      {
        key: 'group',
        label: 'Group',
        render: (row) =>
          row.group ? `<span class="badge badge--s${Math.min((row.colorIndex ?? 0) + 1, 3)}">${row.group}</span>` : '-',
      },
      { key: 'links', label: 'Links', numeric: true, help: 'Other submitted wallets this one is related to' },
      {
        key: 'nativeBalance',
        label: 'Balance',
        numeric: true,
        render: (row) => (row.nativeBalance === null ? '-' : exact(row.nativeBalance, 6)),
      },
      { key: 'inValue', label: 'In', numeric: true, render: (row) => amount(row.inValue, 6) },
      { key: 'outValue', label: 'Out', numeric: true, render: (row) => amount(row.outValue, 6) },
      { key: 'netFlow', label: 'Net', numeric: true, render: (row) => signed(row.netFlow) },
      { key: 'txCount', label: 'Transfers', numeric: true },
      { key: 'counterpartyCount', label: 'Counterparties', numeric: true },
      { key: 'depthReached', label: 'Hops traced', numeric: true },
      { key: 'firstBlock', label: 'First seen', numeric: true, render: (row) => blockNumber(row.firstBlock) },
      {
        key: 'lastTs',
        label: 'Last activity',
        numeric: true,
        render: (row) => (row.lastTs ? relativeTime(row.lastTs) : '-'),
      },
    ],
  });

  return el('div', { class: 'stack' }, [
    panel({
      title: 'Wallets in this scan',
      subtitle: 'Each submitted wallet, its group, and how much of its history was indexed',
      flush: true,
      body: table,
    }),
  ]);
}
