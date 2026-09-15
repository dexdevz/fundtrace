import { Deadline, Rpc, explorerUrl, keyFromEnv } from './_lib/rpc.js';
import { isAddress, lower } from './_lib/util.js';
import { analyzeWallet } from './_lib/wallet.js';
import { analyzeToken } from './_lib/token.js';
import { MAX_WALLETS, analyzeMulti } from './_lib/multi.js';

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

  try {
    const key = keyFromEnv();
    if (!key) {
      return res.status(500).json({
        error:
          'ALCHEMY_API_KEY is not configured for this deployment. Add it in the project environment variables and redeploy.',
        code: 'MISSING_API_KEY',
      });
    }

    const { mode, address, addresses, depth } = await readBody(req);

    if (!['wallet', 'ca', 'multi'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be "wallet", "ca" or "multi".' });
    }

    let targets = [];
    if (mode === 'multi') {
      const list = [...new Set((Array.isArray(addresses) ? addresses : []).map(lower))];
      const invalid = list.filter((value) => !isAddress(value));
      if (invalid.length) {
        return res.status(400).json({
          error: `${invalid.length} of the submitted ${
            invalid.length === 1 ? 'entries is not a valid EVM address' : 'entries are not valid EVM addresses'
          } (0x + 40 hex characters).`,
        });
      }
      if (list.length < 2) {
        return res
          .status(400)
          .json({ error: 'Multi-wallet mode needs at least two distinct wallet addresses.' });
      }
      targets = list.slice(0, MAX_WALLETS);
    } else if (!isAddress(address)) {
      return res.status(400).json({ error: 'Provide a valid EVM address (0x + 40 hex characters).' });
    }

    const rpc = new Rpc(key, new Deadline(BUDGET_MS), { concurrency: 8 });
    const target = lower(address);

    const data =
      mode === 'wallet'
        ? await analyzeWallet(rpc, target, { depth: clampDepth(depth) })
        : mode === 'multi'
          ? await analyzeMulti(rpc, targets)
          : await analyzeToken(rpc, target);

    return res.status(200).json({
      ...data,
      explorer: explorerUrl(),
      elapsedMs: Date.now() - started,
      rpcCalls: rpc.calls,
      rpcErrors: rpc.errors,
    });
  } catch (error) {
    const status = error?.status || 500;
    const message = error?.message || String(error);
    const friendly = /api key|unauthorized|401|403/i.test(message)
      ? 'The Alchemy API key was rejected. Check that the key is valid for Robinhood Chain mainnet.'
      : message;
    return res.status(status).json({ error: friendly, elapsedMs: Date.now() - started });
  }
}

function clampDepth(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(6, Math.round(n)));
}
