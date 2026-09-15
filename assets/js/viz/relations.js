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
  if (node.links !== undefined) rows.push(['Linked wallets', String(node.links)]);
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

/** Above this the web stops being readable, so only the strongest links draw. */
const MAX_EDGES = 240;

const RELATION_EDGE = {
  funder: { class: 'edge edge--funding edge--flowing', width: 2.6, arrow: true },
  direct: { class: 'edge edge--outflow', width: 2.4, arrow: true },
  'shared-funder': { class: 'edge edge--sibling', width: 1.6, arrow: false },
  'shared-counterparty': { class: 'edge edge--weak', width: 1.1, arrow: false },
};

/**
 * Relationship web: only the submitted wallets, one edge per relationship.
 * Bubble area is how many of the other wallets each one is related to, so the
 * hubs of the set are visible before a single row is read.
 */
export function renderPairGraph(container, data, { onSelect } = {}) {
  const maxLinks = Math.max(...data.wallets.map((w) => w.links || 0), 1);

  const nodes = data.wallets.map((wallet) => ({
    id: wallet.address,
    kind: 'seed',
    label: wallet.group || 'SOLO',
    group: wallet.group,
    colorIndex: wallet.colorIndex,
    links: wallet.links,
    txCount: wallet.txCount,
    value: wallet.inValue,
    r: 10 + Math.sqrt((wallet.links || 0) / maxLinks) * 16,
    // An unlinked wallet has no spring holding it in, so without extra gravity
    // it drifts off and the whole web has to zoom out to keep it in frame. In a
    // wide set there are enough of them to swallow the picture, so they are held
    // tighter still - they ring the cluster, they do not set the scale.
    gravity: wallet.links ? 1 : data.wallets.length > 20 ? 7 : 3,
  }));

  // One edge per pair, drawn for its strongest relation; the rest ride the
  // tooltip rather than stacking invisible lines on top of each other. A wide
  // set can relate every wallet to every other, and a complete graph is a
  // hairball, so only the strongest links are drawn and the hint says so.
  const ranked = [...data.pairs].sort((a, b) => b.strength - a.strength);
  const shown = ranked.slice(0, MAX_EDGES);
  const links = shown.map((pair) => {
    const relation = pair.relations.find((r) => r.type === pair.primary) || pair.relations[0];
    const source =
      pair.primary === 'funder'
        ? relation.funder
        : pair.primary === 'direct' && relation.bToA > relation.aToB
          ? pair.b
          : pair.a;
    const target = source === pair.a ? pair.b : pair.a;
    return {
      source,
      target,
      kind: pair.primary,
      strength: pair.strength,
      summary: pair.summary,
      arrow: RELATION_EDGE[pair.primary]?.arrow !== false,
      distance: 200 - pair.strength,
    };
  });

  const legend = [
    { color: 'var(--series-3)', label: 'One wallet funded the other', line: true },
    { color: 'var(--series-2)', label: 'Direct transfer between them', line: true },
    { color: 'var(--series-1)', label: 'Same funding source (dashed)', line: true, dashed: true },
    { color: 'var(--series-other)', label: 'Shared counterparty only (dotted)', line: true, dashed: true },
  ];

  return renderGraph(container, {
    nodes,
    links,
    legend,
    hint:
      shown.length < ranked.length
        ? `Showing the ${shown.length} strongest of ${ranked.length} links - every one is in the table below`
        : 'Bubble area is how many of the other wallets it is linked to - click one to isolate its links',
    ariaLabel: 'Relationship web between the submitted wallets',
    // A bigger set needs a little more room between linked wallets, but not
    // more repulsion: that only throws the unlinked ones wider and the frame
    // has to zoom out around them.
    linkDistance: 130 + Math.min(70, nodes.length * 1.6),
    charge: -700,
    centerStrength: 0.05,
    nodeRadius: (node) => node.r,
    nodeFill: (node) => `color-mix(in oklab, ${colorOf(node)} 24%, var(--surface-1))`,
    nodeStroke: colorOf,
    // In a crowded web only the bigger bubbles have room for a label.
    nodeLabel: (node) => (nodes.length <= 20 || node.r >= 16 ? node.label || '' : ''),
    edgeClass: (link) => RELATION_EDGE[link.kind]?.class || 'edge edge--weak',
    edgeWidth: (link) => RELATION_EDGE[link.kind]?.width || 1.2,
    // Every edge here is a finding, so none of them fades into the background.
    edgeOpacity: (link) => 0.35 + (link.strength / 100) * 0.5,
    tooltip: tooltipHtml,
    onSelect,
  });
}

/**
 * Funding view: every submitted wallet under the sources that financed it, one
 * and two hops up. A source that financed several of them is sized accordingly.
 */
export function renderFunderGraph(container, data, { onSelect } = {}) {
  const source = data.graph || { nodes: [], links: [] };
  const fundingLinks = source.links.filter((link) => link.kind === 'funding');
  const keep = new Set(fundingLinks.flatMap((link) => [link.source, link.target]));
  const fundedCount = new Map();
  for (const link of fundingLinks) {
    fundedCount.set(link.source, (fundedCount.get(link.source) || 0) + 1);
  }

  const nodes = source.nodes
    .filter((node) => keep.has(node.id))
    .map((node) => ({
      ...node,
      size: fundedCount.get(node.id) || 0,
      gravity: node.kind === 'seed' ? 1 : 0.8,
    }));

  if (!nodes.length) {
    return renderGraph(container, { nodes: [], links: [], tooltip: () => '' });
  }

  const legend = [
    { color: 'var(--accent)', label: 'Submitted wallet (coloured by group)' },
    { color: 'var(--series-3)', label: 'Direct funder (L1)' },
    { color: 'var(--series-2)', label: 'Second-hop funder (L2)' },
    { color: 'var(--series-3)', label: 'Funding edge (animated)', line: true },
  ];

  return renderGraph(container, {
    nodes,
    links: fundingLinks.map((link) => ({ ...link, distance: link.depth === 1 ? 105 : 140 })),
    legend,
    hint: 'A funder bubble grows with the number of submitted wallets it financed',
    ariaLabel: 'Funding sources of the submitted wallets, one and two hops up',
    linkDistance: 120,
    charge: -640,
    nodeRadius: (node) =>
      node.kind === 'seed' ? 13 : 9 + Math.min(3, Math.max(0, node.size - 1)) * 4,
    nodeFill: (node) => `color-mix(in oklab, ${colorOf(node)} 24%, var(--surface-1))`,
    nodeStroke: colorOf,
    nodeLabel: (node) => node.label || '',
    edgeClass: () => 'edge edge--funding edge--flowing',
    edgeWidth: (link) => (link.depth === 1 ? 2.2 : 1.4),
    tooltip: tooltipHtml,
    onSelect,
  });
}
