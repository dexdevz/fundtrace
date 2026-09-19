/**
 * Scan history.
 *
 *   GET /api/scans                       the most recent scans
 *   GET /api/scans?chain=base            ... on one chain
 *   GET /api/scans?address=0x..          ... that included this wallet
 *   GET /api/scans?trace=ft_...          replay one scan exactly as served
 *   GET /api/scans?related=0x..          every wallet ever grouped with this one
 *   GET /api/scans?recurring=1           clusters seen in more than one scan
 *
 * Reads only. Scans are written by /api/analyze, and nothing here deletes.
 */

import { getChain, isChain, isValidAddress, normalizeAddress } from './_lib/chains.js';
import { dbEnabled, getScan, listScans, recurringGroups, walletRelations } from './_lib/db.js';
import { isTraceId } from './_lib/trace.js';

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'This endpoint accepts GET requests only.' });
  }

  if (!dbEnabled()) {
    return res.status(503).json({
      enabled: false,
      error:
        'Scan history is not configured for this deployment. Set DATABASE_URL and run the migration to turn it on.',
      code: 'NO_DATABASE',
    });
  }

  const url = new URL(req.url, 'http://localhost');
  const params = url.searchParams;
  const chainId = params.get('chain');

  if (chainId && !isChain(chainId)) {
    return res.status(400).json({ error: `Unknown chain "${chainId}".` });
  }

  try {
    const trace = params.get('trace');
    if (trace) {
      if (!isTraceId(trace)) return res.status(400).json({ error: 'That is not a FundTrace trace id.' });
      const scan = await getScan(trace);
      if (!scan) return res.status(404).json({ error: 'No scan is stored under that trace id.' });
      return res.status(200).json(scan);
    }

    if (params.get('recurring')) {
      return res.status(200).json({
        enabled: true,
        groups: await recurringGroups({ limit: params.get('limit') }),
      });
    }

    const related = params.get('related');
    if (related) {
      const chain = getChain(chainId);
      if (!isValidAddress(related, chain)) {
        return res.status(400).json({ error: 'Provide a valid address for the selected chain.' });
      }
      return res.status(200).json({
        enabled: true,
        address: normalizeAddress(related, chain),
        peers: await walletRelations(normalizeAddress(related, chain), { limit: params.get('limit') }),
      });
    }

    const address = params.get('address');
    const chain = getChain(chainId);
    return res.status(200).json({
      enabled: true,
      scans: await listScans({
        limit: params.get('limit'),
        chain: chainId || null,
        address: address ? normalizeAddress(address, chain) : null,
      }),
    });
  } catch (error) {
    return res.status(502).json({
      enabled: true,
      error: error?.message || String(error),
      code: 'DB_UNAVAILABLE',
    });
  }
}
