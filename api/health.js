import { Deadline, Rpc, explorerUrl, keyFromEnv, rpcBase } from './_lib/rpc.js';
import { hexToNumber } from './_lib/util.js';

/** Lightweight readiness probe: is the key present and is the chain reachable? */
export default async function handler(req, res) {
  const key = keyFromEnv();
  const base = rpcBase();

  if (!key) {
    return res.status(503).json({
      ok: false,
      configured: false,
      error: 'ALCHEMY_API_KEY is not set for this deployment.',
      rpcHost: safeHost(base),
      explorer: explorerUrl(),
    });
  }

  const started = Date.now();
  try {
    const rpc = new Rpc(key, new Deadline(8000), { concurrency: 2 });
    const [blockHex, chainIdHex] = await Promise.all([
      rpc.call('eth_blockNumber', []),
      rpc.soft('eth_chainId', []),
    ]);
    return res.status(200).json({
      ok: true,
      configured: true,
      blockHeight: hexToNumber(blockHex),
      chainId: chainIdHex ? hexToNumber(chainIdHex) : null,
      latencyMs: Date.now() - started,
      rpcHost: safeHost(base),
      explorer: explorerUrl(),
    });
  } catch (error) {
    return res.status(502).json({
      ok: false,
      configured: true,
      error: error?.message || String(error),
      latencyMs: Date.now() - started,
      rpcHost: safeHost(base),
      explorer: explorerUrl(),
    });
  }
}

/** Never echo the API key back to the client. */
function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}
