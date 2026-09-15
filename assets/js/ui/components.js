/** Shared presentational pieces: tiles, panels, badges, risk cards, cells. */

import { addressUrl, txUrl } from '../api.js';
import { copyText, el, icon } from '../dom.js';
import {
  amount,
  escapeHtml,
  percent,
  shortAddress,
  shortHash,
  usd,
  usdSigned,
} from '../format.js';

export function panel({ title, subtitle, actions, body, flush = false, id }) {
  const head = el('div', { class: 'panel__head' }, [
    el('div', {}, [el('h3', { text: title }), subtitle ? el('p', { text: subtitle }) : null]),
  ]);
  if (actions) {
    head.append(el('div', { class: 'spacer' }), ...[].concat(actions));
  }
  return el('section', { class: 'panel', id: id || null }, [
    head,
    el('div', { class: flush ? 'panel__body panel__body--flush' : 'panel__body' }, [body]),
  ]);
}

/**
 * A panel whose body is a visualisation. The render call is deferred to a
 * microtask so the pane is in the document - the graph surface measures its own
 * container to pick a coordinate space, and cannot do that before it is there.
 */
export function vizPanel({ title, subtitle, render, id }) {
  const host = el('div');
  const node = panel({ title, subtitle, flush: true, body: host, id });
  queueMicrotask(() => render(host));
  return node;
}

export function tiles(items) {
  return el(
    'div',
    { class: 'tiles' },
    items.map((item) =>
      el('div', { class: `tile ${item.tone ? `tile--${item.tone}` : ''}`, title: item.help || '' }, [
        el('div', { class: 'tile__label', text: item.label }),
        el('div', { class: 'tile__value', html: item.value ?? '-' }),
        item.sub ? el('div', { class: 'tile__sub', html: item.sub }) : null,
      ])
    )
  );
}

export function emptyState(message, iconName = 'empty') {
  return el('div', {
    class: 'empty',
    html: `${icon(iconName, 26)}<p>${escapeHtml(message)}</p>`,
  });
}

export function note(message) {
  return el('div', { class: 'note', html: message });
}

/** Address cell: monospace link to the explorer plus a copy affordance. */
export function addressCell(address, { label, tags = [], link = true } = {}) {
  if (!address) return el('span', { class: 'muted', text: '-' });
  const wrap = el('span', { style: 'display:inline-flex;align-items:center;gap:.35rem' });
  const text = label || shortAddress(address, 8);
  if (link) {
    wrap.append(
      el('a', {
        class: 'addr addr--link',
        href: addressUrl(address),
        target: '_blank',
        rel: 'noopener noreferrer',
        title: address,
        text,
      })
    );
  } else {
    wrap.append(el('span', { class: 'addr', title: address, text }));
  }
  wrap.append(
    el('button', {
      class: 'btn btn--sm btn--ghost',
      type: 'button',
      style: 'padding:.1rem .25rem;border-color:transparent',
      title: 'Copy address',
      'aria-label': `Copy ${address}`,
      html: icon('copy', 12),
      onClick: (event) => {
        event.stopPropagation();
        copyText(address, 'Address copied');
      },
    })
  );
  if (tags.length) wrap.append(tagList(tags));
  return wrap;
}

export function hashCell(hash) {
  if (!hash) return el('span', { class: 'muted', text: '-' });
  return el('a', {
    class: 'addr addr--link',
    href: txUrl(hash),
    target: '_blank',
    rel: 'noopener noreferrer',
    title: hash,
    text: shortHash(hash),
  });
}

const TAG_TONE = {
  deployer: 'critical',
  creator: 'critical',
  early: 'warning',
  burn: 'other',
  diamond: 's3',
  distributor: 's2',
  sniper: 'warning',
};

export function tagList(tags) {
  if (!tags?.length) return el('span', { class: 'muted', text: '' });
  return el(
    'span',
    { class: 'badgelist' },
    tags.map((tag) =>
      el('span', { class: `badge badge--${TAG_TONE[tag] || 'other'}`, text: tag })
    )
  );
}

/** Cluster identity is carried by the id text, with colour as reinforcement only. */
export function clusterBadges(clusters, timeCluster) {
  const list = el('span', { class: 'badgelist' });
  for (const cluster of clusters || []) {
    const slot = cluster.colorIndex < 3 ? `s${cluster.colorIndex + 1}` : 'other';
    list.append(
      el('span', { class: `badge badge--${slot}`, title: `Shared ${cluster.level} funder: ${cluster.source}` }, [
        el('i', {
          class: 'badge__swatch',
          style: `background:var(--series-${cluster.colorIndex < 3 ? cluster.colorIndex + 1 : 'other'})`,
        }),
        `${cluster.id} x${cluster.size}`,
      ])
    );
  }
  if (timeCluster) {
    list.append(el('span', { class: 'badge badge--warning', title: 'Funded in a tight block window' }, [timeCluster]));
  }
  if (!list.children.length) return el('span', { class: 'muted', text: '-' });
  return list;
}

/** Magnitude bar + value. Bar is decoration; the number is the source of truth. */
export function shareCell(value, max = 100) {
  if (value === null || value === undefined) return el('span', { class: 'muted', text: '-' });
  const width = Math.max(2, Math.min(100, (Number(value) / max) * 100));
  return el('span', { class: 'sharecell' }, [
    el('span', { class: 'sharecell__bar' }, [el('span', { style: `width:${width}%` })]),
    el('span', { class: 'num', text: percent(value, 2) }),
  ]);
}

export function signed(value, { suffix = '' } = {}) {
  if (value === null || value === undefined) return el('span', { class: 'muted', text: '-' });
  const n = Number(value);
  const cls = n > 0 ? 'val-pos' : n < 0 ? 'val-neg' : 'muted';
  return el('span', {
    class: `${cls} num`,
    text: `${n > 0 ? '+' : ''}${amount(n, 6)}${suffix}`,
  });
}

/** Signed USD with gain/loss colour. Blank stays blank - never a coloured zero. */
const PNL_BLANK_REASON = {
  'proceeds-unknown': 'This wallet sold, but the sale proceeds are not indexed on this chain, so its PNL cannot be computed.',
  'unpriced-entry': 'No priced purchase leg, so there is no cost basis to measure against.',
};

export function pnlCell(value, { pct = null, basis = null } = {}) {
  if (value === null || value === undefined) {
    return el('span', {
      class: 'muted',
      text: '-',
      title: PNL_BLANK_REASON[basis] || 'Not enough priced data to compute PNL.',
    });
  }
  const n = Number(value);
  const tone = n > 0 ? 'val-pos' : n < 0 ? 'val-neg' : 'muted';
  const node = el('span', { class: `${tone} num`, text: usdSigned(n) });
  if (pct !== null && pct !== undefined && Number.isFinite(Number(pct))) {
    node.append(
      el('span', { class: 'muted', style: 'margin-left:.35rem', text: `(${percent(pct, 1)})` })
    );
  }
  return node;
}

export function usdCell(value) {
  if (value === null || value === undefined) return el('span', { class: 'muted', text: '-' });
  return el('span', { class: 'num', text: usd(value) });
}

/** Winners/losers split for a group of wallets. */
export function winLossCell(totals) {
  if (!totals || !totals.priced) return el('span', { class: 'muted', text: '-' });
  return el('span', { class: 'badgelist' }, [
    el('span', { class: 'badge badge--good', text: `${totals.winners} up` }),
    el('span', { class: 'badge badge--critical', text: `${totals.losers} down` }),
  ]);
}

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };
const BAND_COLOR = {
  clean: 'var(--status-good)',
  low: 'var(--status-warning)',
  medium: 'var(--status-serious)',
  high: 'var(--status-critical)',
};
const BAND_LABEL = {
  clean: 'No signals detected',
  low: 'Low signal',
  medium: 'Elevated signal',
  high: 'Strong signal',
};

export function riskPanel(risk, { title = 'Signals' } = {}) {
  const flags = [...(risk?.flags || [])].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
  );
  const band = risk?.band || 'clean';

  const body = el('div', {}, [
    el('div', { class: 'riskbar' }, [
      el('strong', { style: `color:${BAND_COLOR[band]}`, text: BAND_LABEL[band] }),
      el('div', {
        class: 'riskmeter',
        style: `--pct:${risk?.score || 0};--meter-color:${BAND_COLOR[band]}`,
        role: 'img',
        'aria-label': `Signal score ${risk?.score || 0} out of 100`,
      }),
      el('span', { class: 'num muted', text: `${risk?.score || 0}/100` }),
    ]),
    flags.length
      ? el(
          'div',
          { class: 'riskflags' },
          flags.map((flag) =>
            el('div', { class: 'riskflag', dataset: { severity: flag.severity } }, [
              el('span', { class: 'riskflag__icon', html: icon('alert', 16) }),
              el('div', {}, [
                el('h4', { text: flag.label }),
                el('p', { text: flag.detail }),
              ]),
            ])
          )
        )
      : el('p', {
          class: 'muted',
          style: 'margin-top:.9rem',
          text: 'No clustering, concentration or pass-through patterns were detected in the indexed history.',
        }),
    el('p', {
      class: 'muted',
      style: 'margin-top:.9rem;font-size:var(--step--1)',
      text: 'Signals are heuristics computed from indexed on-chain activity. They describe patterns, not intent.',
    }),
  ]);

  return panel({ title, subtitle: 'Heuristics derived from the indexed transfer history', body });
}
