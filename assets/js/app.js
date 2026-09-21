/** App controller: mode, search, routing, loading states and tab rendering. */

import { addressUrl, analyze, health, replayScan, scanHistory, tokenUrl } from './api.js';
import { $, $$, clear, copyText, el, icon } from './dom.js';
import { addressHint, duration, integer, isValidAddress, relativeTime } from './format.js';
import { tokenTabs } from './views/token.js';
import { walletTabs } from './views/wallet.js';
import { multiTabs } from './views/multi.js';
import { MAX_WALLETS, createWalletInput } from './ui/walletinput.js';

const MODES = {
  wallet: {
    chip: 'WALLET',
    placeholder: 'Paste a wallet address (0x...)',
    cta: 'Trace wallet',
    title: 'Trace a wallet',
    lead: 'Follow the money backwards. FundTrace walks a wallet up its funding chain, finds every sibling wallet financed by the same source, and lays the whole network out as a graph you can drag.',
    hint: 'Paste a {chain} wallet address to begin.',
    steps: [
      'Indexing native and token transfers',
      'Walking the funding chain backwards',
      'Finding wallets funded by the same source',
      'Scoring clustering and pass-through signals',
    ],
  },
  multi: {
    chip: 'WALLETS',
    placeholder: 'Add wallets below, or paste one here and press Add wallet',
    cta: 'Trace wallets',
    title: 'Trace a set of wallets',
    lead: 'Add wallets row by row, paste a whole list, or upload a CSV. FundTrace traces every one of them two levels back up its funding chain and reports how they are related to each other - shared funders, direct transfers and shared counterparties.',
    hint: `Add at least two wallets - up to ${MAX_WALLETS} per scan.`,
    steps: [
      'Indexing transfers for every wallet',
      'Walking each funding chain two levels back',
      'Matching funders across the set',
      'Finding direct transfers and shared counterparties',
      'Grouping the wallets that connect',
    ],
  },
  ca: {
    chip: 'CONTRACT',
    placeholder: 'Paste a token contract address (0x...)',
    cta: 'Analyze contract',
    title: 'Map a token',
    lead: 'Every holder as a bubble sized by supply share, coloured by who funded them. Clusters, snipers, deployer behaviour and the full transfer ledger, computed from indexed chain data.',
    hint: 'Paste a {chain} token contract address to begin.',
    steps: [
      'Indexing the full ERC-20 transfer ledger',
      'Building holder balances and rankings',
      'Tracing how each trader was funded',
      'Grouping wallets into funding clusters',
      'Laying out the bubblemap',
    ],
  },
};

const state = {
  mode: 'wallet',
  chain: 'robinhood',
  chains: [],
  family: 'evm',
  historyEnabled: false,
  // Why the selected chain is unusable, if it is. A dead chain outranks every
  // other hint: without it the console says "Ready to scan" about a chain that
  // will refuse the scan.
  chainError: null,
  data: null,
  activeTab: 0,
  controller: null,
  stepTimer: null,
  wallets: null,
};

/** The chain the picker is on, or a safe stand-in before /api/health answers. */
function chainInfo() {
  return (
    state.chains.find((chain) => chain.id === state.chain) || {
      id: state.chain,
      label: state.chain,
      family: state.family,
      modes: ['wallet', 'multi', 'ca'],
      nativeSymbol: 'ETH',
    }
  );
}

const dom = {};

function cacheDom() {
  dom.hero = $('#hero');
  dom.heroTitle = $('#heroTitle');
  dom.heroLead = $('#heroLead');
  dom.heroHint = $('#heroHint');
  dom.loader = $('#loader');
  dom.loaderTitle = $('#loaderTitle');
  dom.loaderStep = $('#loaderStep');
  dom.result = $('#result');
  dom.resultTitle = $('#resultTitle');
  dom.resultAddr = $('#resultAddr');
  dom.resultMeta = $('#resultMeta');
  dom.tabs = $('#tabs');
  dom.tabBar = $('#tabBar');
  dom.tabsMore = $('#tabsMore');
  dom.tabsMoreCount = $('#tabsMoreCount');
  dom.tabSheet = $('#tabSheet');
  dom.tabSheetList = $('#tabSheetList');
  dom.panes = $('#panes');
  dom.input = $('#searchInput');
  dom.clear = $('#searchClear');
  dom.go = $('#goButton');
  dom.goLabel = $('#goLabel');
  dom.chip = $('#modeChip');
  dom.chainPill = $('#chainPill');
  dom.chainText = $('#chainText');
  dom.explorerLink = $('#explorerLink');
  dom.searchField = $('.searchfield');
  dom.searchRow = $('#searchRow');
  dom.chainSelect = $('#chainSelect');
  dom.historyToggle = $('#historyToggle');
  dom.historyBox = $('#historyBox');
  dom.historyList = $('#historyList');
  dom.historyHint = $('#historyHint');
}

// ---------- Chain ----------

function renderChains() {
  clear(dom.chainSelect);
  for (const chain of state.chains) {
    dom.chainSelect.append(
      el('option', { value: chain.id, selected: chain.id === state.chain || null, text: chain.label })
    );
  }
}

/**
 * Hide the modes this chain cannot serve, and move the reader out of one they
 * are already in. Runs on every chain change and again when the chain list
 * arrives, so a deep link to a Solana scan never shows a contract tab.
 */
function applyChainModes() {
  const allowed = chainInfo().modes || ['wallet', 'multi', 'ca'];
  for (const button of $$('.modeswitch button')) {
    button.hidden = !allowed.includes(button.dataset.mode);
  }
  if (!allowed.includes(state.mode)) {
    setMode('wallet');
    return false;
  }
  return true;
}

function setChain(chainId, { rerun = false } = {}) {
  state.chain = chainId;
  const chain = chainInfo();
  state.family = chain.family || 'evm';
  state.wallets?.setFamily(state.family);

  if (!applyChainModes()) return;

  setMode(state.mode, { preserveInput: true });
  pollHealth();
  if (state.historyEnabled) loadHistory();
  if (rerun && !dom.result.hidden) run();
}

// ---------- Mode ----------

function setMode(mode, { preserveInput = false } = {}) {
  state.mode = mode;
  const config = MODES[mode];

  for (const button of $$('.modeswitch button')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }

  const isMulti = mode === 'multi';
  const chain = chainInfo();
  dom.chip.textContent = config.chip;
  dom.input.placeholder =
    state.family === 'svm'
      ? config.placeholder.replace('(0x...)', '(base58)').replace('0x...', 'base58 address')
      : config.placeholder;
  dom.goLabel.textContent = config.cta;
  dom.heroTitle.textContent = config.title;
  dom.heroLead.textContent = config.lead;

  // Multi mode swaps the single-address field for the wallet list builder, so
  // the scan button is left alone on its row and takes the full width.
  dom.searchField.hidden = isMulti;
  dom.searchRow.classList.toggle('searchrow--solo', isMulti);
  state.wallets?.setVisible(isMulti);

  if (!preserveInput) dom.input.value = '';
  showHero();
  syncInput();
  updateHash();
}

function syncInput() {
  if (state.mode === 'multi') return syncWallets();
  const value = dom.input.value.trim();
  dom.clear.classList.toggle('is-visible', !!value);
  dom.go.disabled = !value;
  if (dom.hero.hidden) return;
  if (state.chainError) {
    setHint(state.chainError, 'error');
  } else if (!value) {
    setHint(chainHint(state.mode));
  } else if (!isValidAddress(value, state.family)) {
    setHint(addressHint(state.family), 'error');
  } else {
    setHint(`Ready to scan on ${chainInfo().label}.`);
  }
}

/** CTA + hint for multi mode, driven by the wallet list rather than the field. */
function syncWallets(summary) {
  const list = summary || summarizeCurrentWallets();
  const count = list.valid.length;
  dom.go.disabled = count < 2;
  dom.goLabel.textContent = count < 2 ? MODES.multi.cta : `Trace ${count} wallets`;
  if (dom.hero.hidden) return;
  if (state.chainError) {
    setHint(state.chainError, 'error');
  } else if (list.invalid.length) {
    setHint(
      `${list.invalid.length} entr${list.invalid.length === 1 ? 'y is' : 'ies are'} not a valid EVM address - fix or remove them.`,
      'error'
    );
  } else if (count < 2) {
    setHint(chainHint('multi'));
  } else {
    setHint(`Ready to trace ${count} wallets and map how they relate.`);
  }
}

function summarizeCurrentWallets() {
  const valid = state.wallets ? state.wallets.addresses() : [];
  return { valid, invalid: [], duplicates: [], empty: 0 };
}

/** A mode's hint, with the chain it is actually about. */
function chainHint(mode) {
  return MODES[mode].hint.replace('{chain}', chainInfo().label);
}

function setHint(message, tone = 'info') {
  dom.heroHint.textContent = message;
  dom.heroHint.dataset.tone = tone;
}

// ---------- View switching ----------

function showHero() {
  dom.hero.hidden = false;
  dom.loader.hidden = true;
  dom.result.hidden = true;
  document.body.classList.remove('has-result');
  stopSteps();
}

function showLoader() {
  const config = MODES[state.mode];
  dom.hero.hidden = true;
  dom.result.hidden = true;
  dom.loader.hidden = false;
  document.body.classList.remove('has-result');
  const chainLabel = chainInfo().label;
  dom.loaderTitle.textContent =
    state.mode === 'wallet'
      ? `Tracing wallet on ${chainLabel}`
      : state.mode === 'multi'
        ? `Tracing wallets on ${chainLabel}`
        : `Analyzing contract on ${chainLabel}`;

  let index = 0;
  dom.loaderStep.textContent = config.steps[0];
  stopSteps();
  state.stepTimer = setInterval(() => {
    index = Math.min(index + 1, config.steps.length - 1);
    dom.loaderStep.textContent = config.steps[index];
  }, 2600);
}

function stopSteps() {
  if (state.stepTimer) clearInterval(state.stepTimer);
  state.stepTimer = null;
}

function showResult() {
  dom.hero.hidden = true;
  dom.loader.hidden = true;
  dom.result.hidden = false;
  document.body.classList.add('has-result');
  stopSteps();
}

// ---------- Scan ----------

async function run(addressOverride) {
  if (state.mode === 'multi') return runMulti();
  const address = (addressOverride || dom.input.value).trim();
  if (!isValidAddress(address, state.family)) {
    setHint(addressHint(state.family), 'error');
    dom.input.focus();
    return;
  }
  dom.input.value = address;

  state.controller?.abort();
  state.controller = new AbortController();

  showLoader();
  updateHash();

  try {
    const data = await analyze({
      mode: state.mode,
      address,
      chain: state.chain,
      signal: state.controller.signal,
    });
    state.data = data;
    state.activeTab = 0;
    renderResult(data);
    showResult();
  } catch (error) {
    if (error.name === 'AbortError') return;
    showHero();
    setHint(error.message || 'The scan failed.', 'error');
  }
}

async function runMulti() {
  const addresses = state.wallets?.addresses() || [];
  if (addresses.length < 2) {
    setHint('Add at least two valid wallet addresses to trace relationships.', 'error');
    state.wallets?.focus();
    return;
  }

  state.controller?.abort();
  state.controller = new AbortController();

  showLoader();
  updateHash();

  try {
    const data = await analyze({
      mode: 'multi',
      addresses,
      chain: state.chain,
      signal: state.controller.signal,
    });
    state.data = data;
    state.activeTab = 0;
    renderResult(data);
    showResult();
    if (data.history?.persisted) loadHistory();
  } catch (error) {
    if (error.name === 'AbortError') return;
    showHero();
    setHint(error.message || 'The scan failed.', 'error');
  }
}

// ---------- Scan history ----------

async function loadHistory() {
  const body = await scanHistory({ limit: 12, chain: state.chain });
  state.historyEnabled = body.enabled !== false;
  dom.historyToggle.hidden = !state.historyEnabled;
  if (!state.historyEnabled) return;

  clear(dom.historyList);
  const scans = body.scans || [];
  if (!scans.length) {
    dom.historyList.append(
      el('p', {
        class: 'walletbox__hint',
        text: body.error
          ? `History is configured but unavailable: ${body.error}`
          : `No scans stored for ${chainInfo().label} yet.`,
      })
    );
    return;
  }

  for (const scan of scans) {
    const label =
      scan.mode === 'multi'
        ? `${integer(scan.wallet_count || 0)} wallets - ${integer(scan.group_count || 0)} group${
            scan.group_count === 1 ? '' : 's'
          }`
        : scan.mode === 'ca'
          ? `Contract ${shorten(scan.address)}`
          : `Wallet ${shorten(scan.address)}`;

    dom.historyList.append(
      el('button', { class: 'historyrow', type: 'button', onClick: () => openTrace(scan.trace_id) }, [
        el('span', { class: 'badge', text: scan.mode.toUpperCase() }),
        el('span', { text: label }),
        scan.risk_band && scan.risk_band !== 'clean'
          ? el('span', { class: `badge badge--${scan.risk_band === 'high' ? 'critical' : 'warning'}`, text: scan.risk_band })
          : null,
        el('span', { class: 'historyrow__trace', text: scan.trace_id }),
        el('span', { class: 'historyrow__when', text: relativeTime(new Date(scan.created_at).getTime()) }),
      ])
    );
  }
}

function shorten(address) {
  if (!address) return '-';
  return `${address.slice(0, 8)}...${address.slice(-4)}`;
}

/** Replay a stored scan: no chain work, the payload is served exactly as it was. */
async function openTrace(traceId) {
  showLoader();
  try {
    const data = await replayScan(traceId);
    if (data.chain && data.chain !== state.chain) {
      state.chain = data.chain;
      state.family = data.family || 'evm';
      renderChains();
    }
    state.mode = data.mode;
    state.data = data;
    state.activeTab = 0;
    renderResult(data);
    showResult();
    history.replaceState(null, '', `#/t/${traceId}`);
  } catch (error) {
    showHero();
    setHint(error.message || 'That scan could not be replayed.', 'error');
  }
}

// ---------- Result rendering ----------

function renderResult(data) {
  const isToken = data.mode === 'ca';
  const isMulti = data.mode === 'multi';
  const title = isToken
    ? `${data.meta?.name || 'Unnamed token'}${data.meta?.symbol ? ` (${data.meta.symbol})` : ''}`
    : isMulti
      ? 'Multi-wallet trace'
      : 'Wallet analysis';

  dom.resultTitle.textContent = title;

  clear(dom.resultAddr);
  if (isMulti) {
    const list = data.addresses || [];
    dom.resultAddr.append(
      el('span', {
        class: 'addr',
        text: list.length > 3 ? `${list.slice(0, 3).join(', ')} +${list.length - 3} more` : list.join(', '),
        title: list.join('\n'),
      }),
      el('button', {
        class: 'btn btn--sm btn--ghost',
        type: 'button',
        title: 'Copy every traced address',
        html: `${icon('copy', 13)} Copy list`,
        onClick: () => copyText(list.join('\n'), `${list.length} addresses copied`),
      })
    );
  } else {
    dom.resultAddr.append(
      el('span', { class: 'addr', text: data.address }),
      el('button', {
        class: 'btn btn--sm btn--ghost',
        type: 'button',
        title: 'Copy address',
        html: icon('copy', 13),
        onClick: () => copyText(data.address, 'Address copied'),
      }),
      el('a', {
        class: 'btn btn--sm btn--ghost',
        href: isToken ? tokenUrl(data.address) : addressUrl(data.address),
        target: '_blank',
        rel: 'noopener noreferrer',
        title: 'Open in the block explorer',
        html: `${icon('external', 13)} Explorer`,
      })
    );
  }

  clear(dom.resultMeta);
  // Node.append stringifies null, so filter before spreading.
  dom.resultMeta.append(
    ...[
      data.chainLabel || data.chain
        ? el('span', { class: 'badge badge--s1', text: data.chainLabel || data.chain })
        : null,
      data.traceId ? tracePill(data) : null,
      data.storedAt
        ? el('span', { class: 'badge', text: `Replayed from ${relativeTime(new Date(data.storedAt).getTime())}` })
        : null,
      el('span', { class: 'badge', text: `${integer(data.rpcCalls || 0)} RPC calls` }),
      el('span', { class: 'badge', text: duration(data.elapsedMs) }),
      isMulti
        ? el('span', { class: 'badge', text: `${integer(data.summary?.walletCount || 0)} wallets` })
        : null,
      isMulti && data.requested > (data.summary?.walletCount || 0)
        ? el('span', {
            class: 'badge badge--warning',
            text: `First ${integer(data.maxWallets)} of ${integer(data.requested)} traced`,
          })
        : null,
      data.truncated || data.stats?.truncated
        ? el('span', { class: 'badge badge--warning', text: 'Partial history' })
        : null,
    ].filter(Boolean)
  );

  const tabs = isToken ? tokenTabs(data) : isMulti ? multiTabs(data) : walletTabs(data);
  renderTabs(tabs);
}

/**
 * The trace id, and whether it is stored. A dashed pill means the scan ran but
 * no history is configured, so the id lives only in this session and the logs.
 */
function tracePill(data) {
  const stored = data.history?.persisted || !!data.storedAt;
  const pill = el('span', {
    class: 'tracepill',
    'data-stored': String(stored),
    title: stored
      ? 'Stored - this trace id replays the scan exactly as it was served'
      : 'Not stored: scan history is not configured for this deployment, so this id is only in the response and the logs',
  }, [data.traceId]);
  pill.append(
    el('button', {
      class: 'btn btn--sm btn--ghost',
      type: 'button',
      style: 'padding:.05rem .25rem;border-color:transparent',
      title: 'Copy the trace id',
      html: icon('copy', 11),
      onClick: () => copyText(data.traceId, 'Trace id copied'),
    })
  );
  return pill;
}

function renderTabs(tabs) {
  clear(dom.tabs);
  clear(dom.panes);
  clear(dom.tabSheetList);

  const panes = tabs.map((tab, index) => {
    const pane = el('section', {
      class: `pane ${index === state.activeTab ? 'is-active' : ''}`,
      id: `pane-${tab.id}`,
      role: 'tabpanel',
      'aria-labelledby': `tab-${tab.id}`,
      tabindex: '0',
    });
    if (index === state.activeTab) pane.append(tab.render());
    else pane.dataset.pending = 'true';
    dom.panes.append(pane);
    return { pane, tab };
  });

  tabs.forEach((tab, index) => {
    const count =
      tab.count !== undefined && tab.count !== null
        ? el('span', { class: 'tab__count', text: integer(tab.count) })
        : null;

    const button = el('button', {
      class: 'tab',
      type: 'button',
      role: 'tab',
      id: `tab-${tab.id}`,
      'aria-controls': `pane-${tab.id}`,
      'aria-selected': String(index === state.activeTab),
    }, [tab.label, count]);
    button.addEventListener('click', () => selectTab(index, tabs, panes));
    dom.tabs.append(button);

    // The same sections as a list, for when the rail is too narrow to show
    // them. Built here so the two can never drift apart.
    const item = el('button', {
      class: 'tabsheet__item',
      type: 'button',
      'aria-current': String(index === state.activeTab),
    }, [
      tab.label,
      tab.count !== undefined && tab.count !== null
        ? el('span', { class: 'tab__count', text: integer(tab.count) })
        : null,
    ]);
    item.addEventListener('click', () => {
      closeTabSheet();
      selectTab(index, tabs, panes);
    });
    dom.tabSheetList.append(item);
  });

  dom.tabsMoreCount.textContent = String(tabs.length);
  syncTabOverflow();
  requestAnimationFrame(() => {
    syncTabOverflow();
    centerActiveTab();
  });
}

/**
 * Tell the rail - and the reader - whether there are tabs off either edge.
 * Without this the bar looks like the whole set, and on a phone that means four
 * of seven sections may as well not exist.
 */
function syncTabOverflow() {
  const rail = dom.tabs;
  if (!rail) return;
  const slack = rail.scrollWidth - rail.clientWidth;
  const overflowing = slack > 4;

  const atStart = rail.scrollLeft <= 4;
  const atEnd = rail.scrollLeft >= slack - 4;
  rail.dataset.overflow = !overflowing ? 'none' : atStart ? 'end' : atEnd ? 'start' : 'both';
  dom.tabBar.dataset.overflowing = String(overflowing);

  measureTabBar();
}

/** Publish the bar's real height so content can clear it. */
function measureTabBar() {
  const height = dom.tabBar?.offsetHeight || 0;
  if (height) document.documentElement.style.setProperty('--tabbar-height', `${height}px`);
}

/** Scroll the rail, and only the rail, so the selected tab is reachable. */
function centerActiveTab() {
  const rail = dom.tabs;
  const active = rail?.querySelector('.tab[aria-selected="true"]');
  if (!rail || !active) return;
  const target = active.offsetLeft - (rail.clientWidth - active.offsetWidth) / 2;
  rail.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
}

function openTabSheet() {
  dom.tabSheet.hidden = false;
  dom.tabsMore.setAttribute('aria-expanded', 'true');
  dom.tabSheetList.querySelector('[aria-current="true"]')?.focus();
}

function closeTabSheet({ restoreFocus = false } = {}) {
  if (dom.tabSheet.hidden) return;
  dom.tabSheet.hidden = true;
  dom.tabsMore.setAttribute('aria-expanded', 'false');
  if (restoreFocus) dom.tabsMore.focus();
}

function selectTab(index, tabs, panes) {
  state.activeTab = index;
  $$('.tab', dom.tabs).forEach((button, i) =>
    button.setAttribute('aria-selected', String(i === index))
  );
  $$('.tabsheet__item', dom.tabSheetList).forEach((item, i) =>
    item.setAttribute('aria-current', String(i === index))
  );
  centerActiveTab();
  panes.forEach(({ pane, tab }, i) => {
    pane.classList.toggle('is-active', i === index);
    // Panes render lazily: graphs and long tables only build when first opened.
    if (i === index && pane.dataset.pending === 'true') {
      delete pane.dataset.pending;
      pane.append(tab.render());
    }
  });
  if (window.innerWidth <= 760) {
    dom.result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// ---------- Deep links ----------

function updateHash() {
  // A wallet list never goes in the URL - it would not survive a paste anyway.
  const address = state.mode === 'multi' ? '' : dom.input.value.trim();
  const base = `#/${state.chain}/${state.mode}`;
  const next = address ? `${base}/${address}` : base;
  if (window.location.hash !== next) {
    history.replaceState(null, '', next);
  }
}

/**
 * Two routes: a trace id replays a stored scan, and chain/mode/address opens a
 * fresh one. The chain segment is optional so older links still work.
 */
function readHash() {
  const hash = window.location.hash;

  const trace = hash.match(/^#\/t\/(ft_[0-9a-z]+_[0-9a-f]+)/);
  if (trace) return { trace: trace[1] };

  const match = hash.match(/^#\/(?:([a-z]+)\/)?(wallet|multi|ca)(?:\/([1-9A-HJ-NP-Za-km-z0-9x]{32,44}))?/);
  if (!match) return null;
  return { chain: match[1] || null, mode: match[2], address: match[3] || null };
}

// ---------- Chain status ----------

async function pollHealth() {
  const status = await health(state.chain);

  // The chain list is served, not hardcoded, so adding a chain server-side puts
  // it in the picker without shipping new frontend code.
  if (status.chains?.length) {
    const changed = status.chains.length !== state.chains.length;
    state.chains = status.chains;
    if (changed || !dom.chainSelect.options.length) renderChains();
    state.family = chainInfo().family || state.family;
    state.wallets?.setFamily(state.family);
    applyChainModes();
  }

  if (status.history) {
    state.historyEnabled = !!status.history.enabled;
    dom.historyToggle.hidden = !state.historyEnabled;
  }

  const label = status.chainLabel || chainInfo().label;
  if (status.ok) {
    state.chainError = null;
    dom.chainPill.dataset.state = 'up';
    dom.chainText.textContent = `${label} - ${status.blockLabel || 'block'} ${integer(status.blockHeight)}`;
    dom.chainPill.title = `${status.rpcHost || ''}${status.latencyMs ? ` - ${status.latencyMs}ms` : ''}`;
  } else if (status.configured === false) {
    state.chainError = status.error || 'No API key is configured for this deployment.';
    dom.chainPill.dataset.state = 'down';
    dom.chainText.textContent = 'API key not configured';
    dom.chainPill.title = state.chainError;
  } else {
    // The reason is in the response; hiding it behind one word is what makes
    // this look like an outage when it is usually a key that needs enabling.
    state.chainError = status.error || `${label} is unreachable.`;
    dom.chainPill.dataset.state = 'down';
    dom.chainText.textContent =
      status.code === 'KEY_REJECTED' ? `${label} key rejected` : `${label} unreachable`;
    dom.chainPill.title = `${state.chainError}${status.rpcHost ? `\n\nEndpoint: ${status.rpcHost}` : ''}${
      status.detail && status.detail !== status.error ? `\n\n${status.detail}` : ''
    }`;
  }

  // The hint line is the only place the reason is readable without hovering.
  syncInput();
  if (status.explorer) dom.explorerLink.href = status.explorer;
}

// ---------- Boot ----------

function boot() {
  cacheDom();

  state.wallets = createWalletInput({
    onChange: (summary) => syncWallets(summary),
    onSubmit: () => run(),
    family: state.family,
  });

  dom.chainSelect.addEventListener('change', () => setChain(dom.chainSelect.value));

  // The rail's overflow state changes with the viewport, with the scroll
  // position, and with however many tabs the current mode has.
  dom.tabs.addEventListener('scroll', syncTabOverflow, { passive: true });
  window.addEventListener('resize', () => {
    syncTabOverflow();
    centerActiveTab();
  });

  dom.tabsMore.addEventListener('click', () =>
    dom.tabSheet.hidden ? openTabSheet() : closeTabSheet({ restoreFocus: true })
  );
  $('#tabSheetClose').addEventListener('click', () => closeTabSheet({ restoreFocus: true }));
  dom.tabSheet.addEventListener('click', (event) => {
    // Only the backdrop closes; a tap inside the panel is aimed at a section.
    if (event.target === dom.tabSheet) closeTabSheet({ restoreFocus: true });
  });

  dom.historyToggle.addEventListener('click', () => {
    dom.historyBox.hidden = !dom.historyBox.hidden;
    if (!dom.historyBox.hidden) loadHistory();
  });
  $('#historyClose').addEventListener('click', () => {
    dom.historyBox.hidden = true;
  });

  for (const button of $$('.modeswitch button')) {
    button.addEventListener('click', () => setMode(button.dataset.mode));
  }

  dom.input.addEventListener('input', () => {
    syncInput();
    updateHash();
  });
  dom.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') run();
  });
  dom.clear.addEventListener('click', () => {
    dom.input.value = '';
    syncInput();
    showHero();
    updateHash();
    dom.input.focus();
  });
  dom.go.addEventListener('click', () => run());
  $('#newScan').addEventListener('click', () => {
    if (state.mode === 'multi') {
      showHero();
      updateHash();
      syncInput();
      state.wallets.focus();
      return;
    }
    dom.input.value = '';
    syncInput();
    showHero();
    updateHash();
    dom.input.focus();
  });
  $('#rescan').addEventListener('click', () => run());

  for (const sample of $$('[data-sample]')) {
    sample.addEventListener('click', () => {
      setMode(sample.dataset.mode, { preserveInput: true });
      dom.input.value = sample.dataset.sample;
      syncInput();
      run();
    });
  }

  document.addEventListener('keydown', (event) => {
    if ((event.key === '/' || (event.key === 'k' && (event.metaKey || event.ctrlKey))) &&
        document.activeElement !== dom.input) {
      event.preventDefault();
      if (state.mode === 'multi') {
        state.wallets.focus();
        return;
      }
      dom.input.focus();
      dom.input.select();
    }
    if (event.key === 'Escape') {
      closeTabSheet({ restoreFocus: true });
      if (document.activeElement === dom.input) dom.input.blur();
    }
  });

  // A hash typed, pasted or reached with the back button must load that scan.
  // Our own updateHash uses replaceState, which fires nothing, so this only
  // ever runs for navigation the reader drove.
  window.addEventListener('hashchange', () => {
    const next = readHash();
    if (!next) return;

    if (next.trace) {
      if (state.data?.traceId !== next.trace) openTrace(next.trace);
      return;
    }
    if (next.chain && next.chain !== state.chain) {
      state.chain = next.chain;
      state.family = chainInfo().family || state.family;
      state.wallets?.setFamily(state.family);
      renderChains();
      pollHealth();
    }
    if (next.mode && next.mode !== state.mode) setMode(next.mode, { preserveInput: true });
    if (next.address && next.address !== dom.input.value.trim()) {
      dom.input.value = next.address;
      syncInput();
      run(next.address);
    }
  });

  const route = readHash();
  if (route?.chain) state.chain = route.chain;
  setMode(route?.mode || 'wallet');
  renderChains();

  // Health resolves the chain list; only then is it safe to validate an address
  // from the URL against the right shape, so the first scan waits for it.
  pollHealth().then(() => {
    if (route?.trace) return openTrace(route.trace);
    if (route?.address) {
      dom.input.value = route.address;
      syncInput();
      run(route.address);
    }
    if (state.historyEnabled) loadHistory();
  });
  setInterval(pollHealth, 60_000);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
