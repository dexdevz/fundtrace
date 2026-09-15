/**
 * Multi-wallet relationship graph.
 *
 * Submitted wallets sit at the centre; funders one and two hops up and shared
 * third-party counterparties hang off them. Three edge roles only - funding,
 * direct transfer between two submitted wallets, and shared counterparty -
 * each on one categorical slot and additionally separated by dash pattern.
 */

import { amount, escapeHtml, shortAddress } from '../format.js';
import { renderGraph } from './graph.js';

const KIND_COLOR = {
  seed: 'var(--accent)',
  funder: 'var(--series-3)',
  origin: 'var(--series-2)',
  bridge: 'var(--series-other)',
};

const GROUP_COLOR = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-other)'];

const KIND_LABEL = {
  seed: 'Submitted wallet',
  funder: 'Direct funder (L1)',
  origin: 'Second-hop funder (L2)',
  bridge: 'Shared counterparty',
};

function colorOf(node) {
  if (node.kind === 'seed' && node.colorIndex !== null && node.colorIndex !== undefined) {
    return GROUP_COLOR[Math.min(node.colorIndex, GROUP_COLOR.length - 1)];
  }
  return KIND_COLOR[node.kind] || 'var(--series-other)';
}

function radius(node) {
  if (node.kind === 'seed') return 15;
  if (node.kind === 'funder') return 11;
  if (node.kind === 'origin') return 9;
  return 7;
}

export function renderRelationGraph(container, data, { onSelect } = {}) {
  const source = data.graph || { nodes: [], links: [] };

  const nodes = source.nodes.map((node) => ({
    ...node,
    // Submitted wallets hold the middle; everything else settles around them.
    gravity: node.kind === 'seed' ? 1.4 : 0.7,
  }));

  const links = source.links.map((link) => ({
    ...link,
    distance: link.kind === 'funding' ? 120 : link.kind === 'direct' ? 90 : 135,
  }));

  const legend = [
    { color: 'var(--accent)', label: 'Submitted wallet (coloured by group)' },
    { color: 'var(--series-3)', label: 'Funding edge (animated)', line: true },
    { color: 'var(--series-2)', label: 'Direct transfer between submitted wallets', line: true },
    { color: 'var(--series-1)', label: 'Shared counterparty (dashed)', line: true, dashed: true },
  ];

  return renderGraph(container, {
    nodes,
    links,
    legend,
    hint: 'Arrows follow the direction of value - click a wallet to isolate everything it touches',
    ariaLabel: 'Relationship graph of the submitted wallets, their funders and shared counterparties',
    linkDistance: 118,
    charge: -620,
    nodeRadius: radius,
    nodeFill: (node) => `color-mix(in oklab, ${colorOf(node)} 24%, var(--surface-1))`,
    nodeStroke: colorOf,
    nodeLabel: (node) => (node.kind === 'bridge' ? '' : node.label || ''),
    edgeClass: (link) =>
      link.kind === 'funding'
        ? 'edge edge--funding edge--flowing'
        : link.kind === 'direct'
          ? 'edge edge--outflow'
          : 'edge edge--sibling',
    edgeWidth: (link) => (link.kind === 'direct' ? 2.4 : link.kind === 'funding' ? 2 : 1.2),
    tooltip: tooltipHtml,
    onSelect,
  });
}

function tooltipHtml(node) {
  const rows = [['Role', KIND_LABEL[node.kind] || node.kind]];
  if (node.group) rows.push(['Group', node.group]);
  if (node.depth) rows.push(['Hops above the wallet', String(node.depth)]);
  if (node.size) rows.push(['Wallets it touched', String(node.size)]);
  if (node.txCount) rows.push(['Transfers indexed', String(node.txCount)]);
  if (node.value) rows.push(['Value on this edge', amount(node.value, 6)]);
  return `
    <h5>${escapeHtml(shortAddress(node.id, 10))}</h5>
    <div class="addr muted">${escapeHtml(node.id)}</div>
    <dl style="margin-top:.35rem">
      ${rows.map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`).join('')}
    </dl>`;
}
