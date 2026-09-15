/**
 * Packed bubble chart.
 *
 * One bubble per row of whatever table it sits above: area encodes the measure,
 * colour encodes the category, and the label repeats the category directly on
 * the bubble so identity never rests on colour alone. Bubbles carry no edges -
 * they are held in place by gravity and collision, and an optional group centre
 * splits the pack into one cluster per group.
 *
 * Area, not radius, is proportional to the value: r = sqrt(value / max).
 */

import { clear, el } from '../dom.js';
import { escapeHtml, shortAddress } from '../format.js';
import { renderGraph } from './graph.js';

const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];
const OTHER = 'var(--series-other)';

export const SERIES_COLORS = SERIES;
export const NEUTRAL_COLOR = OTHER;

export function seriesColor(index) {
  if (index === null || index === undefined) return OTHER;
  return SERIES[index] || OTHER;
}

/**
 * items: [{ id, label, value, color, sub, rows: [[key, value]], group }]
 * groups: [{ id, label }] - when more than one, each group packs separately.
 */
export function renderBubbles(
  container,
  {
    items,
    groups = [],
    legend = [],
    hint,
    ariaLabel = 'Bubble chart',
    emptyMessage = 'Nothing to plot for this scan.',
    valueLabel = 'Value',
    minRadius = 9,
    maxRadius = 38,
    limit = 80,
    onSelect,
  }
) {
  const plotted = [...items]
    .filter((item) => item && item.id)
    .sort((a, b) => Math.abs(b.value || 0) - Math.abs(a.value || 0))
    .slice(0, limit);

  if (!plotted.length) {
    clear(container);
    container.append(el('div', { class: 'empty', text: emptyMessage }));
    return { destroy() {} };
  }

  const max = Math.max(...plotted.map((item) => Math.abs(item.value) || 0), 0);
  // Every row is on the chart, so a zero or unmeasured row still gets a bubble -
  // at the floor radius, which reads as "present, nothing to measure".
  const radius = (item) =>
    max > 0
      ? minRadius + Math.sqrt(Math.abs(item.value || 0) / max) * (maxRadius - minRadius)
      : minRadius;

  const nodes = plotted.map((item) => ({ ...item, kind: 'bubble' }));
  const groupIds = groups.length ? groups.map((group) => group.id) : [];
  const grouped = groupIds.length > 1;
  const labelOf = new Map(groups.map((group) => [group.id, group.label ?? group.id]));

  /** One centre per group, laid out on a grid, so each group packs on its own. */
  const centers = (width, height) => {
    const columns = Math.min(groupIds.length, Math.max(2, Math.round(Math.sqrt(groupIds.length * 1.6))));
    const rows = Math.ceil(groupIds.length / columns);
    return new Map(
      groupIds.map((id, index) => [
        id,
        {
          x: ((index % columns) + 0.5) * (width / columns),
          y: (Math.floor(index / columns) + 0.5) * (height / rows),
          spread: Math.min(width / columns, height / rows),
        },
      ])
    );
  };

  return renderGraph(container, {
    nodes,
    links: [],
    legend,
    hint: hint || 'Bubble area is the measure - drag, scroll to zoom, click to isolate',
    ariaLabel,
    // Grouped packs hold together on gravity alone, so the bubbles inside one
    // group must not shove each other into the next group's space.
    charge: grouped ? -60 : -150,
    centerStrength: grouped ? 0.09 : 0.06,
    nodeRadius: radius,
    nodeFill: (node) => `color-mix(in oklab, ${node.color || OTHER} 26%, var(--surface-1))`,
    nodeStroke: (node) => node.color || OTHER,
    // A dense cluster crowds its labels, so small bubbles keep theirs for the
    // tooltip and let the cluster caption carry the identity. A small pack has
    // the room, and there every bubble is named.
    nodeLabel: (node) =>
      (!grouped && nodes.length <= 8) || node.r >= (grouped ? 19 : 14) ? node.label || '' : '',
    tooltip: (node) => tooltipHtml(node, valueLabel),
    onSelect,
    beforeLayout: grouped
      ? (laid, { width, height }) => {
          const map = centers(width, height);
          for (const node of laid) {
            const center = map.get(node.group);
            if (!center) continue;
            node.cx = center.x;
            node.cy = center.y;
            node.x = center.x + (Math.random() - 0.5) * center.spread * 0.35;
            node.y = center.y + (Math.random() - 0.5) * center.spread * 0.35;
            node.gravity = 4;
          }
        }
      : undefined,
    // Each cluster says which group it is, so the split does not rest on colour.
    // Positions come from the settled bubbles, not the grid, so a caption sits
    // under the cluster it names however the pack ends up arranged.
    annotations: grouped
      ? () => groupIds.map((id) => ({ group: id, text: labelOf.get(id) || id }))
      : undefined,
  });
}

function tooltipHtml(node, valueLabel) {
  const rows = [[valueLabel, node.display ?? node.value ?? '-'], ...(node.rows || [])];
  const title = node.title || (/^0x[a-f0-9]{40}$/i.test(node.id) ? shortAddress(node.id, 10) : node.id);
  return `
    <h5>${escapeHtml(title)}</h5>
    ${node.subtitle ? `<div class="addr muted">${escapeHtml(node.subtitle)}</div>` : ''}
    <dl style="margin-top:.35rem">
      ${rows
        .filter(([, value]) => value !== null && value !== undefined && value !== '')
        .map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(String(value))}</dd>`)
        .join('')}
    </dl>`;
}

/**
 * An address bubble: the address is the tooltip title, the tag is the label.
 * Anything else (group, a title override) passes straight through.
 */
export function addressBubble(address, { label = '', value = 0, display, color, rows = [], ...rest } = {}) {
  return {
    id: address,
    label,
    value,
    display,
    color,
    rows,
    title: shortAddress(address, 10),
    subtitle: address,
    ...rest,
  };
}
