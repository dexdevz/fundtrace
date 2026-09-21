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
    const { message, code } = explain(error, chain);
    return res.status(502).json({
      ...base,
      ok: false,
      configured: true,
      error: message,
      code,
      detail: error?.message || String(error),
      latencyMs: Date.now() - started,
      rpcHost: safeHost(chain),
    });
  }
}

/**
 * "Unreachable" is rarely the useful word. One Alchemy key only serves the
 * networks its app has enabled, so the common failure on a newly added chain is
 * a rejected key rather than an outage - and the fix is in a dashboard, not a
 * retry. Say which it is.
 */
function explain(error, chain) {
  const detail = error?.message || String(error);
  const status = error?.upstreamStatus;
  const override = `RPC_URL_${chain.id.toUpperCase()}`;

  if (status === 401 || status === 403 || /must be authenticated|unauthoriz|forbidden|api key/i.test(detail)) {
    return {
      code: 'KEY_REJECTED',
      message: `${chain.label} rejected the API key. One key only serves the networks its provider app has enabled - enable ${chain.label} on that app, or set ${override} to an endpoint that serves it.`,
    };
  }
  if (status === 404 || /method not found|not supported|unsupported/i.test(detail)) {
    return {
      code: 'WRONG_ENDPOINT',
      message: `The host answered but does not speak the ${chain.family === 'svm' ? 'Solana' : 'EVM'} JSON-RPC API that ${chain.label} needs. Check ${override}.`,
    };
  }
  if (/budget|abort|timeout/i.test(detail)) {
    return { code: 'TIMEOUT', message: `${chain.label} did not answer in time.` };
  }
  return { code: 'UNREACHABLE', message: `${chain.label} is unreachable: ${detail}` };
}

/** Never echo the API key back to the client - only the host it would go to. */
function safeHost(chain) {
  try {
    return new URL(rpcUrlFor(chain, '')).host;
  } catch {
    return null;
  }
}
