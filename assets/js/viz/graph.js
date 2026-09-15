/**
 * Shared interactive graph surface for the bubblemap and the trace view.
 *
 * Owns the SVG scaffolding, pan/zoom (wheel, drag, two-finger pinch), node
 * dragging, hover tooltips and focus dimming. Callers supply nodes/links plus
 * the styling and tooltip callbacks.
 */

import { $, clear, el, svgEl } from '../dom.js';
import { forceLayout } from './force.js';

const VIEW_H = 560;
const MIN_W = 420;
const MAX_W = 1700;

/**
 * Match the coordinate space to the container's real aspect ratio. A fixed wide
 * viewBox letterboxes hard on a phone, wasting most of the graph's height.
 */
function viewportWidth(container) {
  const rect = container.getBoundingClientRect();
  if (!rect.width || !rect.height) return 1100;
  return Math.round(Math.max(MIN_W, Math.min(MAX_W, VIEW_H * (rect.width / rect.height))));
}

export function renderGraph(container, config) {
  const {
    nodes,
    links,
    legend = [],
    hint,
    nodeRadius = () => 8,
    nodeFill = () => 'var(--surface-3)',
    nodeStroke = () => 'var(--series-1)',
    nodeLabel = () => '',
    edgeClass = (link) => `edge edge--${link.kind || 'transfer'}`,
    edgeWidth = () => 1.4,
    edgeOpacity = (link) => (link.kind === 'funding' ? 0.9 : 0.26),
    tooltip = () => '',
    onSelect,
    linkDistance,
    charge,
    centerStrength,
    // Runs once the coordinate space is known, so a caller can pin nodes or
    // hand each one its own gravity centre before the simulation starts.
    beforeLayout,
    // Static captions drawn in the scene - group titles over a bubble pack.
    annotations,
  } = config;

  clear(container);
  container.classList.add('viz');

  const VIEW_W = viewportWidth(container);

  if (!nodes.length) {
    container.classList.remove('viz');
    container.append(
      el('div', { class: 'empty', text: 'Not enough linked activity to draw a graph.' })
    );
    return { destroy() {} };
  }

  const svg = svgEl('svg', {
    viewBox: `0 0 ${VIEW_W} ${VIEW_H}`,
    preserveAspectRatio: 'xMidYMid meet',
    role: 'img',
    'aria-label': config.ariaLabel || 'Network graph of wallet relationships',
  });

  const defs = svgEl('defs');
  defs.innerHTML = `
    <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor" opacity="0.85"/>
    </marker>
    <filter id="nodeGlow" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="5" result="blur"/>
      <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>`;
  svg.append(defs);

  const scene = svgEl('g', { class: 'scene' });
  const edgeLayer = svgEl('g', { class: 'edges' });
  const nodeLayer = svgEl('g', { class: 'nodes' });
  const noteLayer = svgEl('g', { class: 'annotations' });
  scene.append(edgeLayer, noteLayer, nodeLayer);
  svg.append(scene);

  const controls = el('div', { class: 'viz__controls' }, [
    ctrlButton('+', 'Zoom in', () => {
      userMovedView = true;
      zoomBy(1.25);
    }),
    ctrlButton('−', 'Zoom out', () => {
      userMovedView = true;
      zoomBy(0.8);
    }),
    ctrlButton('↺', 'Reset view', () => {
      userMovedView = false;
      resetView();
    }),
  ]);

  container.append(svg, controls);

  if (legend.length) {
    container.append(
      el('div', { class: 'viz__legend' }, [
        el('h4', { text: 'Legend' }),
        el(
          'ul',
          {},
          legend.map((item) =>
            el('li', {}, [
              el('i', {
                class: `swatch ${item.line ? 'swatch--line' : ''} ${item.dashed ? 'swatch--dashed' : ''}`,
                style: `background:${item.color};color:${item.color}`,
              }),
              item.label,
            ])
          )
        ),
      ])
    );
  }
  if (hint) container.append(el('div', { class: 'viz__hint', text: hint }));

  // ---- Layout ----

  for (const node of nodes) node.r = nodeRadius(node);
  beforeLayout?.(nodes, { width: VIEW_W, height: VIEW_H });

  // Captions follow their group's bubbles as the pack settles, so a title never
  // drifts away from the cluster it names.
  const captions = (annotations?.(nodes, { width: VIEW_W, height: VIEW_H }) || []).map((caption) => {
    const text = svgEl('text', { class: 'annotation' });
    text.textContent = caption.text;
    noteLayer.append(text);
    return { ...caption, el: text, x: caption.x ?? VIEW_W / 2, y: caption.y ?? VIEW_H / 2 };
  });

  function placeCaptions() {
    for (const caption of captions) {
      const members = caption.group ? nodes.filter((node) => node.group === caption.group) : nodes;
      if (!members.length) {
        caption.el.setAttribute('display', 'none');
        continue;
      }
      caption.x = members.reduce((sum, node) => sum + node.x, 0) / members.length;
      caption.y = Math.max(...members.map((node) => node.y + (node.r || 0))) + 34;
      caption.el.setAttribute('x', caption.x);
      caption.el.setAttribute('y', caption.y);
    }
  }

  let ticks = 0;
  // Once the reader pans or zooms, stop re-framing under them.
  let userMovedView = false;

  const sim = forceLayout({
    nodes,
    links,
    width: VIEW_W,
    height: VIEW_H,
    linkDistance,
    charge,
    centerStrength,
    onTick: () => {
      draw();
      // Re-frame a few times on the way down, not only at rest: a dense graph
      // otherwise sits as a small knot in the middle while it settles, and on a
      // throttled tab "at rest" can be many seconds away.
      ticks++;
      if (!userMovedView && (ticks === 12 || ticks === 40 || ticks === 110)) fitToContent();
    },
    onEnd: () => {
      if (!userMovedView) fitToContent();
    },
  });

  const edgeEls = new Map();
  const nodeEls = new Map();

  for (const link of sim.edges) {
    const line = svgEl('line', {
      class: edgeClass(link),
      'stroke-width': edgeWidth(link),
      'stroke-opacity': edgeOpacity(link),
      'marker-end': link.arrow === false ? null : 'url(#arrow)',
    });
    edgeLayer.append(line);
    edgeEls.set(link, line);
  }

  for (const node of nodes) {
    const group = svgEl('g', { class: 'node', tabindex: '0', role: 'button' });
    const circle = svgEl('circle', {
      r: node.r,
      fill: nodeFill(node),
      stroke: nodeStroke(node),
      style: `color:${nodeStroke(node)}`,
    });
    group.append(circle);

    const label = nodeLabel(node);
    if (label) {
      const text = svgEl('text', { y: node.r + 11 });
      text.textContent = label;
      group.append(text);
    }

    group.addEventListener('pointerenter', (event) => showTip(event, node));
    group.addEventListener('pointermove', (event) => moveTip(event));
    group.addEventListener('pointerleave', hideTip);
    group.addEventListener('focus', (event) => showTip(event, node));
    group.addEventListener('blur', hideTip);
    group.addEventListener('click', (event) => {
      event.stopPropagation();
      focus(node);
      onSelect?.(node);
    });
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        focus(node);
        onSelect?.(node);
      }
    });

    attachNodeDrag(group, node);
    nodeLayer.append(group);
    nodeEls.set(node, group);
  }

  function draw() {
    if (captions.length) placeCaptions();
    for (const [link, line] of edgeEls) {
      line.setAttribute('x1', link.s.x);
      line.setAttribute('y1', link.s.y);
      line.setAttribute('x2', link.t.x);
      line.setAttribute('y2', link.t.y);
    }
    for (const [node, group] of nodeEls) {
      group.setAttribute('transform', `translate(${node.x} ${node.y})`);
    }
  }

  // ---- Focus / dimming ----

  let focused = null;

  function focus(node) {
    focused = focused === node ? null : node;
    const connected = new Set();
    if (focused) {
      connected.add(focused);
      for (const link of sim.edges) {
        if (link.s === focused) connected.add(link.t);
        if (link.t === focused) connected.add(link.s);
      }
    }
    for (const [n, group] of nodeEls) {
      group.classList.toggle('is-dimmed', !!focused && !connected.has(n));
      group.classList.toggle('is-focused', focused === n);
    }
    for (const [link, line] of edgeEls) {
      const on = !focused || link.s === focused || link.t === focused;
      line.classList.toggle('is-dimmed', !on);
    }
  }

  svg.addEventListener('click', () => {
    if (focused) focus(focused);
  });

  // ---- Tooltip ----

  const tip = $('#viztip');

  function showTip(event, node) {
    if (!tip) return;
    const html = tooltip(node);
    if (!html) return;
    tip.innerHTML = html;
    tip.style.display = 'block';
    moveTip(event);
  }

  function moveTip(event) {
    if (!tip || tip.style.display !== 'block') return;
    const pad = 14;
    const rect = tip.getBoundingClientRect();
    const x = Math.min(event.clientX + pad, window.innerWidth - rect.width - 8);
    const y = Math.min(event.clientY + pad, window.innerHeight - rect.height - 8);
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  }

  function hideTip() {
    if (tip) tip.style.display = 'none';
  }

  // ---- Pan / zoom ----

  const view = { scale: 1, x: 0, y: 0 };

  function applyView() {
    scene.setAttribute('transform', `translate(${view.x} ${view.y}) scale(${view.scale})`);
  }

  function zoomBy(factor, originX = VIEW_W / 2, originY = VIEW_H / 2) {
    const next = Math.max(0.25, Math.min(6, view.scale * factor));
    const ratio = next / view.scale;
    view.x = originX - (originX - view.x) * ratio;
    view.y = originY - (originY - view.y) * ratio;
    view.scale = next;
    applyView();
  }

  function resetView() {
    fitToContent();
    sim.reheat(0.55);
  }

  function fitToContent(padding = 34) {
    if (!nodes.length) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
      const r = (node.r || 8) + 16; // leave room for the label under each node
      minX = Math.min(minX, node.x - r);
      minY = Math.min(minY, node.y - r);
      maxX = Math.max(maxX, node.x + r);
      maxY = Math.max(maxY, node.y + r);
    }
    // Captions are part of the picture: framing that crops them loses the split.
    for (const caption of captions) {
      minX = Math.min(minX, caption.x - 90);
      maxX = Math.max(maxX, caption.x + 90);
      minY = Math.min(minY, caption.y - 14);
      maxY = Math.max(maxY, caption.y + 8);
    }

    // The legend sits over the graph: a strip across the bottom on narrow
    // screens, a card in the top-right otherwise. Reserve whichever it is so
    // nothing settles underneath it.
    const rect = container.getBoundingClientRect();
    const unitsPerPixelY = rect.height ? VIEW_H / rect.height : 1;
    const unitsPerPixelX = rect.width ? VIEW_W / rect.width : 1;
    const legendNode = container.querySelector('.viz__legend');
    const legendRect = legendNode?.getBoundingClientRect();
    const bottomStrip = legendNode && getComputedStyle(legendNode).bottom === '0px';
    const reservedH = bottomStrip && legendRect ? legendRect.height * unitsPerPixelY : 0;
    const reservedW = !bottomStrip && legendRect ? legendRect.width * unitsPerPixelX : 0;

    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);
    const availableW = VIEW_W - padding * 2 - reservedW;
    const availableH = VIEW_H - padding * 2 - reservedH;
    const scale = Math.max(0.22, Math.min(2.6, Math.min(availableW / w, availableH / h)));

    view.scale = scale;
    view.x = (VIEW_W - reservedW) / 2 - (minX + w / 2) * scale;
    view.y = (VIEW_H - reservedH) / 2 - (minY + h / 2) * scale;
    applyView();
  }

  function toLocal(event) {
    const rect = svg.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * VIEW_W,
      y: ((event.clientY - rect.top) / rect.height) * VIEW_H,
    };
  }

  svg.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      userMovedView = true;
      const point = toLocal(event);
      zoomBy(event.deltaY < 0 ? 1.12 : 0.89, point.x, point.y);
    },
    { passive: false }
  );

  const pointers = new Map();
  let panFrom = null;
  let pinchFrom = null;

  svg.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.node')) return;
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
      userMovedView = true;
      const target = Math.max(0.25, Math.min(6, pinchFrom.scale * (dist / pinchFrom.dist)));
      zoomBy(target / view.scale, VIEW_W / 2, VIEW_H / 2);
      return;
    }

    if (panFrom) {
      userMovedView = true;
      const rect = svg.getBoundingClientRect();
      const kx = VIEW_W / rect.width;
      const ky = VIEW_H / rect.height;
      view.x = panFrom.vx + (event.clientX - panFrom.x) * kx;
      view.y = panFrom.vy + (event.clientY - panFrom.y) * ky;
      applyView();
    }
  });

  function endPointer(event) {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinchFrom = null;
    if (pointers.size === 0) {
      panFrom = null;
      svg.classList.remove('is-dragging');
    }
  }

  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);
  svg.addEventListener('pointerleave', hideTip);

  function attachNodeDrag(group, node) {
    let dragging = false;
    group.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
      dragging = true;
      node.fixed = true;
      group.setPointerCapture(event.pointerId);
      sim.reheat(0.4);
    });
    group.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      const point = toLocal(event);
      node.fx = (point.x - view.x) / view.scale;
      node.fy = (point.y - view.y) / view.scale;
      node.x = node.fx;
      node.y = node.fy;
      draw();
    });
    const release = (event) => {
      if (!dragging) return;
      dragging = false;
      node.fixed = false;
      node.fx = null;
      node.fy = null;
      try {
        group.releasePointerCapture(event.pointerId);
      } catch {
        /* pointer already released */
      }
      sim.reheat(0.3);
    };
    group.addEventListener('pointerup', release);
    group.addEventListener('pointercancel', release);
  }

  draw();
  fitToContent();

  // Keep the network framed through orientation changes and pane resizes.
  const observer =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (!userMovedView) fitToContent();
        })
      : null;
  observer?.observe(container);

  return {
    focus,
    reheat: (v) => sim.reheat(v),
    destroy() {
      sim.stop();
      observer?.disconnect();
      hideTip();
    },
  };
}

function ctrlButton(label, title, onClick) {
  return el('button', { type: 'button', title, 'aria-label': title, text: label, onClick });
}
