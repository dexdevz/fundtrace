/**
 * Start-to-end fund-flow tracer.
 *
 * Four ordered lanes read left to right - origin source, direct funder, trader,
 * exit wallet - so one screen answers "where did the money come from, who
 * traded it, where did it go". A force layout would scramble that ordering, so
 * this is a deterministic layered layout: lane fixes x, a barycentre pass on
 * connected neighbours orders y to cut crossings.
 *
 * Link thickness encodes USD moved; every link is also labelled with its value,
 * because thickness alone is not readable to a precision anyone would act on.
 */

import { $, clear, el, svgEl } from '../dom.js';
import { amount, escapeHtml, percent, shortAddress, usdCompact } from '../format.js';

const LANE_COLOR = {
  origin: 'var(--series-2)',
  funder: 'var(--series-3)',
  trader: 'var(--series-1)',
  exit: 'var(--series-other)',
};

const PAD = { top: 78, right: 40, bottom: 34, left: 52 };
const ROW = 54;
const NODE_W = 156;
const NODE_H = 40;

export function renderFlow(container, data, { onSelect } = {}) {
  const flow = data.flow || { nodes: [], links: [], lanes: [] };
  clear(container);

  if (!flow.nodes.length) {
    container.append(
      el('div', {
        class: 'empty',
        text: 'No trader funding or exit movement could be traced for this token.',
      })
    );
    return { destroy() {} };
  }

  container.classList.add('flowwrap');
  const stage = el('div', { class: 'viz viz--flow' });

  const allLanes = flow.lanes.length ? flow.lanes : ['Origin', 'Funder', 'Trader', 'Exit'];
  // Drop lanes nothing landed in - an empty column is wasted width.
  const occupied = allLanes
    .map((label, index) => ({ label, nodes: flow.nodes.filter((n) => n.lane === index) }))
    .filter((lane) => lane.nodes.length);
  const lanes = occupied.map((lane) => lane.label);
  const byLane = occupied.map((lane) => lane.nodes);

  // ---- Layout ----------------------------------------------------------

  const rows = Math.max(...byLane.map((l) => l.length), 1);
  const height = PAD.top + PAD.bottom + Math.max(rows, 4) * ROW;
  const laneGap = 272;
  const width = PAD.left + PAD.right + (lanes.length - 1) * laneGap + NODE_W;

  const position = new Map();
  byLane.forEach((laneNodes, laneIndex) => {
    // Order each lane by its neighbours' position so links stay untangled.
    const scored = laneNodes.map((node) => {
      const peers = flow.links
        .filter((l) => l.target === node.id || l.source === node.id)
        .map((l) => (l.target === node.id ? l.source : l.target))
        .map((id) => position.get(id)?.row)
        .filter((row) => row !== undefined);
      const bary = peers.length ? peers.reduce((a, b) => a + b, 0) / peers.length : Number.MAX_SAFE_INTEGER;
      const weight = node.pnlUsd ?? node.receivedUsd ?? node.fundedUsd ?? 0;
      return { node, bary, weight };
    });
    scored.sort((a, b) => a.bary - b.bary || Math.abs(b.weight) - Math.abs(a.weight));

    const offset = (Math.max(rows, 4) - scored.length) / 2;
    scored.forEach((entry, index) => {
      const row = offset + index;
      position.set(entry.node.id, {
        row,
        x: PAD.left + laneIndex * laneGap,
        y: PAD.top + row * ROW,
        node: entry.node,
      });
    });
  });

  // ---- Scaffolding -----------------------------------------------------

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'xMidYMin meet',
    role: 'img',
    'aria-label':
      'Fund flow from origin sources through funders to traders and exit wallets, with USD values on each link',
  });

  const defs = svgEl('defs');
  defs.innerHTML = `
    <marker id="flowArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor" opacity="0.9"/>
    </marker>`;
  svg.append(defs);

  const scene = svgEl('g', { class: 'scene' });
  const laneLayer = svgEl('g');
  const linkLayer = svgEl('g');
  const nodeLayer = svgEl('g');
  scene.append(laneLayer, linkLayer, nodeLayer);
  svg.append(scene);

  lanes.forEach((label, index) => {
    const x = PAD.left + index * laneGap;
    const header = svgEl('text', { class: 'flow__lane', x: x + NODE_W / 2, y: 58 });
    header.textContent = `${label.toUpperCase()} (${byLane[index].length})`;
    laneLayer.append(header);
    if (index) {
      laneLayer.append(
        svgEl('line', {
          class: 'flow__divider',
          x1: x - (laneGap - NODE_W) / 2,
          x2: x - (laneGap - NODE_W) / 2,
          y1: 68,
          y2: height - 12,
        })
      );
    }
  });

  // ---- Links -----------------------------------------------------------

  const maxUsd = Math.max(...flow.links.map((l) => Math.abs(l.usd || 0)), 1);
  const linkEls = [];

  for (const link of flow.links) {
    const from = position.get(link.source);
    const to = position.get(link.target);
    if (!from || !to) continue;

    const x1 = from.x + NODE_W;
    const y1 = from.y + NODE_H / 2;
    const x2 = to.x;
    const y2 = to.y + NODE_H / 2;
    const mid = (x1 + x2) / 2;

    const group = svgEl('g', { class: `flowlink flowlink--${link.kind}` });
    const path = svgEl('path', {
      d: `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`,
      'stroke-width': (1.2 + Math.sqrt(Math.abs(link.usd || 0) / maxUsd) * 5).toFixed(2),
      'marker-end': 'url(#flowArrow)',
    });
    group.append(path);

    if (link.usd !== null && link.usd !== undefined) {
      const label = svgEl('text', {
        class: 'flowlink__value',
        x: mid,
        y: (y1 + y2) / 2 - 5,
      });
      label.textContent = usdCompact(link.usd);
      group.append(label);
    }

    group.addEventListener('pointerenter', (event) => showTip(event, linkTip(link)));
    group.addEventListener('pointermove', moveTip);
    group.addEventListener('pointerleave', hideTip);

    linkLayer.append(group);
    linkEls.push({ link, group });
  }

  // ---- Nodes -----------------------------------------------------------

  const nodeEls = [];

  for (const { node, x, y } of position.values()) {
    const color = LANE_COLOR[node.kind] || 'var(--series-other)';
    const group = svgEl('g', {
      class: 'flownode',
      transform: `translate(${x} ${y})`,
      tabindex: '0',
      role: 'button',
    });

    group.append(
      svgEl('rect', {
        width: NODE_W,
        height: NODE_H,
        rx: 9,
        fill: `color-mix(in oklab, ${color} 20%, var(--surface-1))`,
        stroke: color,
        'stroke-width': node.kind === 'trader' ? 2 : 1.4,
        style: `color:${color}`,
      })
    );

    const addr = svgEl('text', { class: 'flownode__addr', x: 9, y: 16 });
    addr.textContent = shortAddress(node.id, 6);
    group.append(addr);

    const meta = svgEl('text', { class: 'flownode__meta', x: 9, y: 30 });
    meta.textContent = nodeSubtitle(node);
    group.append(meta);

    // PNL is the number people came for - put it on the node, colour-and-signed.
    const value = nodeValue(node);
    if (value) {
      const badge = svgEl('text', {
        class: `flownode__value flownode__value--${value.tone}`,
        x: NODE_W - 9,
        y: 30,
        'text-anchor': 'end',
      });
      badge.textContent = value.text;
      group.append(badge);
    }

    const tag = svgEl('text', { class: 'flownode__tag', x: NODE_W - 9, y: 16, 'text-anchor': 'end' });
    tag.textContent = node.cluster || node.label || '';
    group.append(tag);

    group.addEventListener('pointerenter', (event) => showTip(event, nodeTip(node)));
    group.addEventListener('pointermove', moveTip);
    group.addEventListener('pointerleave', hideTip);
    group.addEventListener('focus', (event) => showTip(event, nodeTip(node)));
    group.addEventListener('blur', hideTip);
    group.addEventListener('click', (event) => {
      event.stopPropagation();
      isolate(node);
      onSelect?.(node);
    });
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        isolate(node);
        onSelect?.(node);
      }
    });

    nodeLayer.append(group);
    nodeEls.push({ node, group });
  }

  // ---- Isolate a path --------------------------------------------------

  let focused = null;

  function isolate(node) {
    focused = focused === node ? null : node;
    if (!focused) {
      for (const { group } of nodeEls) group.classList.remove('is-dimmed', 'is-focused');
      for (const { group } of linkEls) group.classList.remove('is-dimmed');
      return;
    }

    // Walk the flow both ways so the whole chain through this wallet lights up.
    const keep = new Set([focused.id]);
    const walk = (id, direction) => {
      for (const link of flow.links) {
        const [from, to] = direction === 'up' ? [link.target, link.source] : [link.source, link.target];
        if (from === id && !keep.has(to)) {
          keep.add(to);
          walk(to, direction);
        }
      }
    };
    walk(focused.id, 'up');
    walk(focused.id, 'down');

    for (const { node: n, group } of nodeEls) {
      group.classList.toggle('is-dimmed', !keep.has(n.id));
      group.classList.toggle('is-focused', n.id === focused.id);
    }
    for (const { link, group } of linkEls) {
      group.classList.toggle('is-dimmed', !(keep.has(link.source) && keep.has(link.target)));
    }
  }

  svg.addEventListener('click', () => {
    if (focused) isolate(focused);
  });

  // ---- Pan / zoom ------------------------------------------------------

  const view = { scale: 1, x: 0, y: 0 };
  const applyView = () =>
    scene.setAttribute('transform', `translate(${view.x} ${view.y}) scale(${view.scale})`);

  function zoomBy(factor, ox = width / 2, oy = height / 2) {
    const next = Math.max(0.35, Math.min(4, view.scale * factor));
    const ratio = next / view.scale;
    view.x = ox - (ox - view.x) * ratio;
    view.y = oy - (oy - view.y) * ratio;
    view.scale = next;
    applyView();
  }

  const controls = el('div', { class: 'viz__controls' }, [
    el('button', { type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in', text: '+', onClick: () => zoomBy(1.25) }),
    el('button', { type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out', text: '−', onClick: () => zoomBy(0.8) }),
    el('button', {
      type: 'button',
      title: 'Reset view',
      'aria-label': 'Reset view',
      text: '↺',
      onClick: () => {
        view.scale = 1;
        view.x = 0;
        view.y = 0;
        applyView();
        isolate(focused);
      },
    }),
  ]);

  function toLocal(event) {
    const rect = svg.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * width,
      y: ((event.clientY - rect.top) / rect.height) * height,
    };
  }

  svg.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const point = toLocal(event);
      zoomBy(event.deltaY < 0 ? 1.12 : 0.89, point.x, point.y);
    },
    { passive: false }
  );

  const pointers = new Map();
  let panFrom = null;
  let pinchFrom = null;

  svg.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.flownode')) return;
    pointers.set(event.pointerId, event);
    svg.setPointerCapture(event.pointerId);
    if (pointers.size === 1) {
      panFrom = { x: event.clientX, y: event.clientY, vx: view.x, vy: view.y };
      svg.classList.add('is-dragging');
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchFrom = { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), scale: view.scale };
      panFrom = null;
    }
  });

  svg.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, event);
    if (pinchFrom && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      zoomBy(Math.max(0.35, Math.min(4, pinchFrom.scale * (dist / pinchFrom.dist))) / view.scale);
      return;
    }
    if (panFrom) {
      const rect = svg.getBoundingClientRect();
      view.x = panFrom.vx + (event.clientX - panFrom.x) * (width / rect.width);
      view.y = panFrom.vy + (event.clientY - panFrom.y) * (height / rect.height);
      applyView();
    }
  });

  const endPointer = (event) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinchFrom = null;
    if (pointers.size === 0) {
      panFrom = null;
      svg.classList.remove('is-dragging');
    }
  };
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);
  svg.addEventListener('pointerleave', hideTip);

  stage.append(svg);
  container.append(
    stage,
    el('div', { class: 'flowlegend' }, [
      el('h4', { text: 'Lanes' }),
      el(
        'ul',
        {},
        [
          ['origin', 'Origin source'],
          ['funder', 'Direct funder'],
          ['trader', 'Trader'],
          ['exit', 'Exit wallet'],
        ].map(([kind, label]) =>
          el('li', {}, [
            el('i', { class: 'swatch', style: `background:${LANE_COLOR[kind]}` }),
            label,
          ])
        )
      ),
      controls,
    ])
  );

  return { destroy: hideTip, isolate };
}

// ---- Labels and tooltips -----------------------------------------------

function nodeSubtitle(node) {
  // Token amounts come from the ledger and are always known, so lead with them
  // where USD may be missing.
  if (node.kind === 'trader') {
    return `${amount(node.tokensIn)} in / ${amount(node.tokensOut)} out`;
  }
  if (node.kind === 'exit') return `${node.sourceCount || 0} source${node.sourceCount === 1 ? '' : 's'}`;
  return `${node.fundedCount || 0} wallet${node.fundedCount === 1 ? '' : 's'} - ${amount(node.tokensOut)} sold`;
}

function nodeValue(node) {
  const pnl = node.kind === 'trader' ? node.pnlUsd : node.attributedPnlUsd;
  if (pnl !== null && pnl !== undefined) {
    return {
      text: `${pnl >= 0 ? '+' : '-'}${usdCompact(Math.abs(pnl))}`,
      tone: pnl > 0 ? 'pos' : pnl < 0 ? 'neg' : 'neutral',
    };
  }
  // No PNL on this chain does not mean nothing is known - fall back to what was
  // provably moved out.
  if (node.kind === 'exit' && node.receivedUsd !== null && node.receivedUsd !== undefined) {
    return { text: usdCompact(node.receivedUsd), tone: 'neutral' };
  }
  if (node.withdrawnUsd !== null && node.withdrawnUsd !== undefined) {
    return { text: `out ${usdCompact(node.withdrawnUsd)}`, tone: 'neutral' };
  }
  return null;
}

function row(label, value) {
  return `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(String(value))}</dd>`;
}

function nodeTip(node) {
  const rows = [];
  if (node.kind === 'trader') {
    rows.push(
      row('Invested', node.investedUsd === null ? '-' : usdCompact(node.investedUsd)),
      row('Realized', node.realizedUsd === null ? '-' : usdCompact(node.realizedUsd)),
      row('Still holding', node.currentValueUsd === null ? '-' : usdCompact(node.currentValueUsd)),
      row('PNL', node.pnlUsd === null ? '-' : usdCompact(node.pnlUsd)),
      row('PNL %', percent(node.pnlPct, 1)),
      row(`${node.symbol || 'Token'} bought`, amount(node.tokensIn)),
      row(`${node.symbol || 'Token'} sold`, amount(node.tokensOut)),
      row('Still held', amount(node.remaining)),
      row('Value moved out', node.withdrawnUsd === null || node.withdrawnUsd === undefined ? '-' : usdCompact(node.withdrawnUsd))
    );
    if (node.cluster) rows.push(row('Cluster', node.cluster));
    if (node.timeCluster) rows.push(row('Timing group', node.timeCluster));
    if (node.sniper) rows.push(row('Entry', 'Sniped near mint'));
  } else if (node.kind === 'exit') {
    rows.push(
      row('Received', node.receivedUsd === null ? '-' : usdCompact(node.receivedUsd)),
      row('From wallets', node.sourceCount || 0),
      row('PNL of payers', node.attributedPnlUsd === null ? '-' : usdCompact(node.attributedPnlUsd))
    );
  } else {
    rows.push(
      row('Funded out', node.fundedUsd === null ? '-' : usdCompact(node.fundedUsd)),
      row('Wallets funded', node.fundedCount || 0),
      row('Tokens bought', amount(node.tokensIn)),
      row('Tokens sold', amount(node.tokensOut)),
      row(
        'Value extracted',
        node.withdrawnUsd === null || node.withdrawnUsd === undefined
          ? '-'
          : usdCompact(node.withdrawnUsd)
      ),
      row('PNL of funded', node.attributedPnlUsd === null ? '-' : usdCompact(node.attributedPnlUsd))
    );
  }

  return `<h5>${escapeHtml(node.label || node.kind)}</h5>
    <div class="addr muted">${escapeHtml(node.id)}</div>
    <dl style="margin-top:.35rem">${rows.join('')}</dl>`;
}

function linkTip(link) {
  const rows = [row('Flow', link.kind)];
  if (link.usd !== null && link.usd !== undefined) rows.push(row('USD', usdCompact(link.usd)));
  if (link.native) rows.push(row('Native', `${amount(link.native, 6)} ETH`));
  if (link.txCount) rows.push(row('Transfers', link.txCount));
  if (link.block) rows.push(row('Block', `#${Number(link.block).toLocaleString()}`));
  return `<h5>${escapeHtml(shortAddress(link.source))} &rarr; ${escapeHtml(shortAddress(link.target))}</h5>
    <dl style="margin-top:.35rem">${rows.join('')}</dl>`;
}

function showTip(event, html) {
  const tip = $('#viztip');
  if (!tip || !html) return;
  tip.innerHTML = html;
  tip.style.display = 'block';
  moveTip(event);
}

function moveTip(event) {
  const tip = $('#viztip');
  if (!tip || tip.style.display !== 'block') return;
  const rect = tip.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(event.clientX + 14, window.innerWidth - rect.width - 8))}px`;
  tip.style.top = `${Math.max(8, Math.min(event.clientY + 14, window.innerHeight - rect.height - 8))}px`;
}

function hideTip() {
  const tip = $('#viztip');
  if (tip) tip.style.display = 'none';
}
