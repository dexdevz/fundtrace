/**
 * Funding trace graph.
 *
 * Three edge roles only - funding chain, sibling spray, counterparty flow -
 * each on one of the validated categorical slots and additionally distinguished
 * by dash pattern, so the roles survive colour-vision deficiency and print.
 */

import { escapeHtml, amount, shortAddress } from '../format.js';
import { renderGraph } from './graph.js';

const KIND_COLOR = {
  target: 'var(--accent)',
  l1: 'var(--series-3)',
  l2: 'var(--series-3)',
  origin: 'var(--series-2)',
  sibling: 'var(--series-1)',
  inflow: 'var(--series-1)',
  outflow: 'var(--series-2)',
};

const KIND_LABEL = {
  target: 'Scanned wallet',
  l1: 'Direct funder (L1)',
  l2: 'Second-hop funder (L2)',
  origin: 'Deepest traced source',
  sibling: 'Wallet from the same funder',
  inflow: 'Sent value in',
  outflow: 'Received value out',
};

function radius(node) {
  if (node.kind === 'target') return 19;
  if (node.kind === 'l1') return 14;
  if (node.kind === 'l2' || node.kind === 'origin') return 12;
  return 8;
}

export function renderTraceGraph(container, data, { onSelect } = {}) {
  const source = data.graph || { nodes: [], links: [] };

  const nodes = source.nodes.map((node) => ({
    ...node,
    // Pin the scanned wallet: the whole graph reads outward from it.
    fixed: node.kind === 'target',
    fx: node.kind === 'target' ? 550 : null,
    fy: node.kind === 'target' ? 280 : null,
    gravity: node.kind === 'sibling' ? 0.6 : 1,
  }));

  const links = source.links.map((link) => ({
    ...link,
    kind:
      link.kind === 'funding'
        ? 'funding'
        : link.kind === 'sibling'
          ? 'sibling'
          : 'counterparty',
    distance: link.kind === 'funding' ? 130 : link.kind === 'sibling' ? 95 : 115,
  }));

  const legend = [
    { color: 'var(--accent)', label: 'Scanned wallet' },
    { color: 'var(--series-3)', label: 'Funding chain (animated)', line: true },
    { color: 'var(--series-1)', label: 'Same-funder sibling (dashed)', line: true, dashed: true },
    { color: 'var(--series-2)', label: 'Counterparty flow', line: true },
  ];

  return renderGraph(container, {
    nodes,
    links,
    legend,
    hint: 'Arrows follow the direction of value - click a node to isolate its edges',
    ariaLabel: 'Funding trace graph showing the wallet, its funding ancestry and linked wallets',
    linkDistance: 125,
    charge: -560,
    nodeRadius: radius,
    nodeFill: (node) =>
      `color-mix(in oklab, ${KIND_COLOR[node.kind] || 'var(--series-other)'} 24%, var(--surface-1))`,
    nodeStroke: (node) => KIND_COLOR[node.kind] || 'var(--series-other)',
    nodeLabel: (node) => (node.kind === 'sibling' ? '' : node.label || ''),
    edgeClass: (link) =>
      `edge edge--${link.kind}${link.kind === 'funding' ? ' edge--flowing' : ''}`,
    edgeWidth: (link) => (link.kind === 'funding' ? 2.4 : link.kind === 'sibling' ? 1.3 : 1.6),
    tooltip: (node) => tooltipHtml(node),
    onSelect,
  });
}

function tooltipHtml(node) {
  const rows = [['Role', KIND_LABEL[node.kind] || node.kind]];
  if (node.depth) rows.push(['Hops from wallet', String(node.depth)]);
  if (node.value) rows.push(['Value on this edge', amount(node.value, 6)]);
  return `
    <h5>${escapeHtml(shortAddress(node.id, 10))}</h5>
    <div class="addr muted">${escapeHtml(node.id)}</div>
    <dl style="margin-top:.35rem">
      ${rows.map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`).join('')}
    </dl>`;
}
