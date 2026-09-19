import { Deadline, Rpc, keyFromEnv } from './_lib/rpc.js';
import {
  DEFAULT_CHAIN,
  explorerFor,
  explorerPaths,
  getChain,
  isChain,
  isValidAddress,
  normalizeAddress,
} from './_lib/chains.js';
import { analyzeWallet } from './_lib/wallet.js';
import { analyzeToken } from './_lib/token.js';
import { MAX_WALLETS, analyzeMulti } from './_lib/multi.js';
import { analyzeSvmWallet } from './_lib/solana.js';
import { dbEnabled, saveScan } from './_lib/db.js';
import { newTraceId } from './_lib/trace.js';

// Leave headroom under the 60s function limit so we can always serialise a response.
const BUDGET_MS = Number(process.env.SCAN_BUDGET_MS || 50000);

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'This endpoint accepts POST requests only.' });
  }

  const started = Date.now();
  const traceId = newTraceId(started);

  try {
    const key = keyFromEnv();
    if (!key) {
      return res.status(500).json({
        error:
          'ALCHEMY_API_KEY is not configured for this deployment. Add it in the project environment variables and redeploy.',
        code: 'MISSING_API_KEY',
      });
    }

    const body = await readBody(req);
    const { mode, address, addresses, depth } = body;
    const chainId = body.chain || DEFAULT_CHAIN;

    if (!isChain(chainId)) {
      return res.status(400).json({ error: `Unknown chain "${chainId}".` });
    }
    const chain = getChain(chainId);

    if (!['wallet', 'ca', 'multi'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be "wallet", "ca" or "multi".' });
    }
    if (mode === 'ca' && chain.family !== 'evm') {
      return res.status(400).json({
        error: `Contract mode reads an ERC-20 ledger, which ${chain.label} does not have. Trace a wallet instead.`,
        code: 'MODE_UNSUPPORTED',
      });
    }

    const shape =
      chain.family === 'svm'
        ? 'a base58 account address'
        : 'a valid EVM address (0x + 40 hex characters)';

    let targets = [];
    if (mode === 'multi') {
      const list = [...new Set((Array.isArray(addresses) ? addresses : []).map((value) => normalizeAddress(value, chain)))];
      const invalid = list.filter((value) => !isValidAddress(value, chain));
      if (invalid.length) {
        return res.status(400).json({
          error: `${invalid.length} of the submitted ${
            invalid.length === 1 ? 'entries is not' : 'entries are not'
          } ${shape}.`,
        });
      }
      if (list.length < 2) {
        return res
          .status(400)
          .json({ error: 'Multi-wallet mode needs at least two distinct wallet addresses.' });
      }
      targets = list.slice(0, MAX_WALLETS);
    } else if (!isValidAddress(address, chain)) {
      return res.status(400).json({ error: `Provide ${shape}.` });
    }

    const rpc = new Rpc(key, new Deadline(BUDGET_MS), { concurrency: 8, chain });
    const target = normalizeAddress(address, chain);

    const data =
      mode === 'multi'
        ? await analyzeMulti(rpc, targets)
        : mode === 'ca'
          ? await analyzeToken(rpc, target)
          : chain.family === 'svm'
            ? await analyzeSvmWallet(rpc, target, { depth: clampDepth(depth) })
            : await analyzeWallet(rpc, target, { depth: clampDepth(depth) });

    const elapsedMs = Date.now() - started;
    const payload = {
      ...data,
      traceId,
      chain: chain.id,
      chainLabel: chain.label,
      nativeSymbol: chain.nativeSymbol,
      explorer: explorerFor(chain),
      explorerPaths: explorerPaths(chain),
      elapsedMs,
      rpcCalls: rpc.calls,
      rpcErrors: rpc.errors,
    };

    // History is a convenience, never a precondition: a database that is down
    // must not cost the caller a scan it already paid for.
    let history = { persisted: false, enabled: dbEnabled() };
    if (dbEnabled()) {
      try {
        const saved = await saveScan(traceId, payload, { elapsedMs });
        history = { ...history, ...saved };
      } catch (error) {
        history = { ...history, persisted: false, error: error?.message || String(error) };
        console.error(`[${traceId}] scan not persisted:`, error?.message || error);
      }
    }

    return res.status(200).json({ ...payload, history });
  } catch (error) {
    const status = error?.status || 500;
    const message = error?.message || String(error);
    const friendly = /api key|unauthorized|401|403/i.test(message)
      ? 'The Alchemy API key was rejected. Check that the key is valid for the selected chain.'
      : message;
    return res.status(status).json({ error: friendly, traceId, elapsedMs: Date.now() - started });
  }
}

function clampDepth(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(6, Math.round(n)));
}
