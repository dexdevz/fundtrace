/** Thin client for the analysis endpoints. */

const state = { explorer: 'https://robinhoodchain.blockscout.com' };

export function addressUrl(address) {
  return `${state.explorer}/address/${address}`;
}

export function txUrl(hash) {
  return `${state.explorer}/tx/${hash}`;
}

export function tokenUrl(address) {
  return `${state.explorer}/token/${address}`;
}

export async function health() {
  try {
    const response = await fetch('/api/health', { headers: { accept: 'application/json' } });
    const body = await response.json();
    if (body.explorer) state.explorer = body.explorer;
    return body;
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

export async function analyze({ mode, address, addresses, signal }) {
  const response = await fetch('/api/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(mode === 'multi' ? { mode, addresses } : { mode, address }),
    signal,
  });

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`The server returned an unreadable response (HTTP ${response.status}).`);
  }

  if (!response.ok) throw Object.assign(new Error(body.error || 'Scan failed'), { code: body.code });
  if (body.explorer) state.explorer = body.explorer;
  return body;
}
