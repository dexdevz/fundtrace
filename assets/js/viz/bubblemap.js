/**
 * Token bubblemap.
 *
 * Bubble area encodes supply share; colour encodes funding cluster. Only the
 * three validated categorical slots are used - clusters beyond the third fold
 * into a neutral "other" so no two clusters ever rely on hues that a colour-vision-
 * deficient reader cannot separate. Every clustered bubble is also directly
 * labelled with its cluster id, so identity never depends on colour alone.
 */

import { el } from '../dom.js';
import { amount, escapeHtml, percent, shortAddress } from '../format.js';
import { renderGraph } from './graph.js';

const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];
const OTHER = 'var(--series-other)';
const DEV_COLOR = 'var(--status-critical)';

function clusterColor(node) {
  if (node.kind === 'dev' || node.kind === 'creator') return DEV_COLOR;
  if (node.clusterRank === null || node.clusterRank === undefined) return OTHER;
  return SERIES[node.clusterRank] || OTHER;
}

export function renderBubblemap(container, data, { onSelect } = {}) {
  const source = data.bubblemap || { nodes: [], links: [] };

  // Rank clusters by size so the three coloured slots always go to the three
  // biggest groups; everything else is neutral + labelled.
  const clusterRank = new Map();
  (data.clusters || []).slice(0, 3).forEach((cluster, index) => clusterRank.set(cluster.id, index));

  const maxShare = Math.max(...source.nodes.map((n) => n.share || 0), 0.0001);

  const nodes = source.nodes.map((node) => ({
    ...node,
    clusterRank: node.cluster ? (clusterRank.has(node.cluster) ? clusterRank.get(node.cluster) : null) : null,
    // Area-proportional: radius scales with sqrt of share, never with share itself.
    r: 7 + Math.sqrt((node.share || 0) / maxShare) * 26,
  }));

  const known = new Set(nodes.map((n) => n.id));
  const maxValue = Math.max(...source.links.map((l) => l.value || 0), 1);
  const links = source.links
    .filter((link) => known.has(link.source) && known.has(link.target))
    .slice(0, 220)
    .map((link) => ({ ...link, kind: 'transfer', weight: (link.value || 0) / maxValue }));

  const legend = [
    ...(data.clusters || [])
      .slice(0, 3)
      .map((cluster, index) => ({
        color: SERIES[index],
        label: `${cluster.id} - ${cluster.size} wallets, shared ${cluster.level} funder`,
      })),
    (data.clusters || []).length > 3
      ? { color: OTHER, label: `Other clusters + unclustered (${(data.clusters || []).length - 3} more)` }
      : { color: OTHER, label: 'Unclustered holder' },
    { color: DEV_COLOR, label: 'Deployer / creator' },
    { color: 'var(--series-2)', label: 'Token transfer', line: true },
  ];

  return renderGraph(container, {
    nodes,
    links,
    legend,
    hint: 'Drag bubbles - scroll or pinch to zoom - click to isolate a wallet',
    ariaLabel: 'Bubblemap of token holders, sized by supply share and coloured by funding cluster',
    linkDistance: 125,
    charge: -620,
    nodeRadius: (node) => node.r,
    nodeFill: (node) => `color-mix(in oklab, ${clusterColor(node)} 26%, var(--surface-1))`,
    nodeStroke: clusterColor,
    nodeLabel: (node) => {
      // Direct label carries identity: cluster id when clustered, else rank.
      if (node.kind === 'dev') return 'DEV';
      if (node.kind === 'creator') return 'CREATOR';
      if (node.cluster) return node.cluster;
      return node.rank <= 12 ? `#${node.rank}` : '';
    },
    edgeClass: () => 'edge edge--transfer',
    edgeWidth: (link) => 0.6 + link.weight * 2.6,
    tooltip: (node) => tooltipHtml(node, data),
    onSelect,
  });
}

function tooltipHtml(node, data) {
  const rows = [
    ['Rank', `#${node.rank}`],
    ['Balance', amount(node.balance)],
    ['Supply share', percent(node.share, 3)],
    ['Received', amount(node.inflow)],
    ['Sent', amount(node.outflow)],
    ['Transfers', node.txCount ?? '-'],
    ['First block', node.firstBlock ? `#${Number(node.firstBlock).toLocaleString()}` : '-'],
  ];
  if (node.cluster) {
    const cluster = (data.clusters || []).find((c) => c.id === node.cluster);
    rows.push(['Cluster', `${node.cluster}${cluster ? ` (${cluster.size} wallets)` : ''}`]);
  }
  if (node.timeCluster) rows.push(['Timing group', node.timeCluster]);
  if (node.sniper) rows.push(['Entry', 'Sniped near mint']);

  const tags = (node.tags || []).length
    ? `<div style="margin-top:.3rem">${node.tags
        .map((tag) => `<span class="badge">${escapeHtml(tag)}</span>`)
        .join(' ')}</div>`
    : '';

  return `
    <h5>${escapeHtml(shortAddress(node.id, 10))}</h5>
    <div class="addr muted">${escapeHtml(node.id)}</div>
    <dl style="margin-top:.35rem">
      ${rows.map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(String(value))}</dd>`).join('')}
    </dl>
    ${tags}`;
}

/** Docked summary for whichever bubble is currently selected. */
export function bubbleInspector(node, data) {
  if (!node) {
    return el('div', {
      class: 'inspector muted',
      text: 'Select a bubble to inspect that wallet without leaving the map.',
    });
  }
  const cluster = (data.clusters || []).find((c) => c.id === node.cluster);
  const items = [
    ['Supply share', percent(node.share, 3)],
    ['Balance', amount(node.balance)],
    ['Received', amount(node.inflow)],
    ['Sent', amount(node.outflow)],
    ['Transfers', String(node.txCount ?? '-')],
    ['Cluster', cluster ? `${cluster.id} (${cluster.size})` : 'None'],
  ];
  return el('div', { class: 'inspector' }, [
    el('div', { class: 'inspector__head' }, [
      el('strong', { text: shortAddress(node.id, 10) }),
      el('span', { class: 'addr muted', text: node.id }),
    ]),
    el(
      'dl',
      { class: 'inspector__grid' },
      items.map(([label, value]) =>
        el('div', { class: 'inspector__item' }, [
          el('dt', { text: label }),
          el('dd', { text: value }),
        ])
      )
    ),
  ]);
}
