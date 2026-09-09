/**
 * Activity histogram.
 *
 * Value in and value out are opposite polarity, so they sit on one axis either
 * side of a neutral zero line using the documented diverging pair - not two
 * stacked categorical series, and never two y-scales. Hover gives a crosshair
 * and a per-bucket tooltip.
 */

import { $, el, svgEl } from '../dom.js';
import { amount, escapeHtml, integer } from '../format.js';

const W = 900;
const H = 240;
const PAD = { top: 14, right: 12, bottom: 22, left: 46 };

export function renderTimeline(buckets, { label = 'Value moved per block range' } = {}) {
  if (!buckets?.length) {
    return el('div', { class: 'empty', text: 'No block activity to plot.' });
  }

  const wrap = el('div', { class: 'chart' });

  wrap.append(
    el('div', { class: 'chart__legend' }, [
      el('span', {}, [el('i', { style: 'background:var(--flow-in)' }), 'Value in']),
      el('span', {}, [el('i', { style: 'background:var(--flow-out)' }), 'Value out']),
      el('span', { class: 'muted', text: label }),
    ])
  );

  const maxIn = Math.max(...buckets.map((b) => b.inValue || 0), 0);
  const maxOut = Math.max(...buckets.map((b) => b.outValue || 0), 0);
  const peak = Math.max(maxIn, maxOut, 1e-9);

  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const zeroY = PAD.top + (maxOut > 0 ? plotH / 2 : plotH);
  const armIn = zeroY - PAD.top;
  const armOut = PAD.top + plotH - zeroY;
  const slot = plotW / buckets.length;
  const barW = Math.max(2, slot - 2); // 2px surface gap between adjacent bars

  const svg = svgEl('svg', {
    viewBox: `0 0 ${W} ${H}`,
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label': `${label}. ${buckets.length} block buckets.`,
  });

  // Gridlines + value ticks.
  for (const fraction of [0.5, 1]) {
    for (const sign of [-1, 1]) {
      const arm = sign > 0 ? armIn : armOut;
      if (arm <= 0) continue;
      const y = zeroY - sign * arm * fraction;
      svg.append(svgEl('line', { class: 'gridline', x1: PAD.left, x2: W - PAD.right, y1: y, y2: y }));
      const tick = svgEl('text', { class: 'axislabel', x: PAD.left - 6, y: y + 3, 'text-anchor': 'end' });
      tick.textContent = amount(peak * fraction, 2);
      svg.append(tick);
    }
  }

  svg.append(svgEl('line', { class: 'zeroline', x1: PAD.left, x2: W - PAD.right, y1: zeroY, y2: zeroY }));

  const bars = svgEl('g');
  buckets.forEach((bucket, index) => {
    const x = PAD.left + index * slot + (slot - barW) / 2;
    if (bucket.inValue > 0 && armIn > 0) {
      const h = Math.max(2, (bucket.inValue / peak) * armIn);
      bars.append(
        svgEl('rect', { class: 'bar-in', x, y: zeroY - h, width: barW, height: h, rx: Math.min(4, barW / 2) })
      );
    }
    if (bucket.outValue > 0 && armOut > 0) {
      const h = Math.max(2, (bucket.outValue / peak) * armOut);
      bars.append(
        svgEl('rect', { class: 'bar-out', x, y: zeroY, width: barW, height: h, rx: Math.min(4, barW / 2) })
      );
    }
  });
  svg.append(bars);

  // Block-range axis labels: first, middle, last only - never one per bar.
  for (const index of [0, Math.floor(buckets.length / 2), buckets.length - 1]) {
    const bucket = buckets[index];
    if (!bucket) continue;
    const anchor = index === 0 ? 'start' : index === buckets.length - 1 ? 'end' : 'middle';
    const text = svgEl('text', {
      class: 'axislabel',
      x: PAD.left + index * slot + slot / 2,
      y: H - 6,
      'text-anchor': anchor,
    });
    text.textContent = `#${Number(bucket.block).toLocaleString()}`;
    svg.append(text);
  }

  const crosshair = svgEl('line', {
    class: 'crosshair',
    y1: PAD.top,
    y2: PAD.top + plotH,
    x1: 0,
    x2: 0,
  });
  svg.append(crosshair);

  // One transparent hit strip per bucket - hit targets bigger than the marks.
  const hits = svgEl('g');
  buckets.forEach((bucket, index) => {
    const rect = svgEl('rect', {
      class: 'hitzone',
      x: PAD.left + index * slot,
      y: PAD.top,
      width: slot,
      height: plotH,
    });
    rect.addEventListener('pointerenter', (event) => {
      const cx = PAD.left + index * slot + slot / 2;
      crosshair.setAttribute('x1', cx);
      crosshair.setAttribute('x2', cx);
      crosshair.classList.add('is-active');
      showTip(event, bucket);
    });
    rect.addEventListener('pointermove', (event) => moveTip(event));
    rect.addEventListener('pointerleave', () => {
      crosshair.classList.remove('is-active');
      hideTip();
    });
    hits.append(rect);
  });
  svg.append(hits);

  wrap.append(svg);
  return wrap;
}

function showTip(event, bucket) {
  const tip = $('#viztip');
  if (!tip) return;
  tip.innerHTML = `
    <h5>Blocks #${Number(bucket.block).toLocaleString()} - #${Number(bucket.blockEnd).toLocaleString()}</h5>
    <dl>
      <dt>Value in</dt><dd>${escapeHtml(amount(bucket.inValue, 4))}</dd>
      <dt>Value out</dt><dd>${escapeHtml(amount(bucket.outValue, 4))}</dd>
      <dt>Transfers</dt><dd>${escapeHtml(integer(bucket.count))}</dd>
      <dt>Wallets</dt><dd>${escapeHtml(integer(bucket.wallets))}</dd>
    </dl>`;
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
