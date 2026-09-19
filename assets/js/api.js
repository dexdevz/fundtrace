/** Thin client for the analysis endpoints. */

// Explorers disagree on their URL shapes - Solscan wants /account/, the EVM
// explorers want /address/ - so the server sends the shapes with every payload
// and every link in the UI is built from whatever the last response said.
const state = {
  explorer: 'https://robinhoodchain.blockscout.com',
  paths: { address: '/address/', tx: '/tx/', token: '/token/' },
};

function link(kind, value) {
  if (!value) return state.explorer;
  const path = state.paths[kind] || `/${kind}/`;
  return path.startsWith('http') ? `${path}${value}` : `${state.explorer}${path}${value}`;
}

export function addressUrl(address) {
  return link('address', address);
}

export function txUrl(hash) {
  return link('tx', hash);
}

export function tokenUrl(address) {
  return link('token', address);
}

function absorb(body) {
  if (body?.explorer) state.explorer = body.explorer;
  if (body?.explorerPaths) {
    state.paths = Object.fromEntries(
      Object.entries(body.explorerPaths).map(([kind, url]) => [
        kind,
        url.startsWith(state.explorer) ? url.slice(state.explorer.length) : url,
      ])
    );
  }
  return body;
}

export async function health(chain) {
  try {
    const response = await fetch(`/api/health${chain ? `?chain=${encodeURIComponent(chain)}` : ''}`, {
      headers: { accept: 'application/json' },
    });
    return absorb(await response.json());
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** Scan history. Every call resolves - a deployment without a database is fine. */
export async function scanHistory(params = {}) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== null && value !== undefined && value !== '')
  );
  try {
    const response = await fetch(`/api/scans?${query}`, { headers: { accept: 'application/json' } });
    const body = await response.json();
    if (!response.ok) return { enabled: body.enabled !== false, error: body.error, scans: [] };
    return body;
  } catch (error) {
    return { enabled: false, error: error.message, scans: [] };
  }
}

export async function replayScan(traceId) {
  const response = await fetch(`/api/scans?trace=${encodeURIComponent(traceId)}`, {
    headers: { accept: 'application/json' },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'That scan could not be loaded.');
  return absorb(body);
}

export async function analyze({ mode, address, addresses, chain, signal }) {
  const response = await fetch('/api/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(mode === 'multi' ? { mode, addresses, chain } : { mode, address, chain }),
    signal,
  });

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`The server returned an unreadable response (HTTP ${response.status}).`);
  }

  if (!response.ok) throw Object.assign(new Error(body.error || 'Scan failed'), { code: body.code });
  return absorb(body);
}
