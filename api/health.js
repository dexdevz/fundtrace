import { Deadline, Rpc, keyFromEnv } from './_lib/rpc.js';
import { DEFAULT_CHAIN, explorerFor, getChain, publicChains, rpcUrlFor } from './_lib/chains.js';
import { dbEnabled } from './_lib/db.js';
import { hexToNumber } from './_lib/util.js';

/**
 * Readiness probe: is the key present, is the requested chain reachable, and is
 * scan history configured? Probing follows `?chain=`, so the UI can check the
 * chain the user actually switched to.
 */
export default async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const chain = getChain(url.searchParams.get('chain') || DEFAULT_CHAIN);
  const key = keyFromEnv();

  const base = {
    chain: chain.id,
    chainLabel: chain.label,
    family: chain.family,
    nativeSymbol: chain.nativeSymbol,
    explorer: explorerFor(chain),
    chains: publicChains(),
    history: { enabled: dbEnabled() },
  };

  if (!key) {
    return res.status(503).json({
      ...base,
      ok: false,
      configured: false,
      error: 'ALCHEMY_API_KEY is not set for this deployment.',
      rpcHost: safeHost(chain),
    });
  }

  const started = Date.now();
  try {
    const rpc = new Rpc(key, new Deadline(8000), { concurrency: 2, chain });

    // The two families do not share a single method for "how far along are you".
    const [height, id] =
      chain.family === 'svm'
        ? await Promise.all([rpc.call('getSlot', []), Promise.resolve(null)])
        : await Promise.all([rpc.call('eth_blockNumber', []), rpc.soft('eth_chainId', [])]);

    return res.status(200).json({
      ...base,
      ok: true,
      configured: true,
      blockHeight: chain.family === 'svm' ? Number(height) : hexToNumber(height),
      blockLabel: chain.family === 'svm' ? 'slot' : 'block',
      chainId: id ? hexToNumber(id) : null,
      latencyMs: Date.now() - started,
      rpcHost: safeHost(chain),
    });
  } catch (error) {
    return res.status(502).json({
      ...base,
      ok: false,
      configured: true,
      error: error?.message || String(error),
      latencyMs: Date.now() - started,
      rpcHost: safeHost(chain),
    });
  }
}

/** Never echo the API key back to the client - only the host it would go to. */
function safeHost(chain) {
  try {
    return new URL(rpcUrlFor(chain, '')).host;
  } catch {
    return null;
  }
}
