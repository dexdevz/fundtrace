/**
 * Local dev server - static files plus the /api handlers, no Vercel login needed.
 *
 *   node scripts/dev-server.js            # real Alchemy data (needs ALCHEMY_API_KEY)
 *   node scripts/dev-server.js --mock     # synthetic fixtures, no API key, no credits
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mockAnalyze, mockHealth, mockScanGet, mockScanList, rememberScan } from './mock.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.PORT || 3000);
const MOCK = process.argv.includes('--mock') || process.env.MOCK === '1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Minimal shim of the Vercel response helpers the handlers use. */
function shim(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    json(res, res.statusCode || 200, body);
    return res;
  };
  return res;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname.startsWith('/api/')) {
    try {
      if (MOCK) {
        if (url.pathname === '/api/health') {
          return json(res, 200, mockHealth(url.searchParams.get('chain') || 'robinhood'));
        }
        if (url.pathname === '/api/analyze') {
          const body = await readBody(req);
          const result = mockAnalyze(body);
          if (result.error) return json(res, 400, result);
          // Mock history lives in memory, so the history UI is developable too.
          rememberScan(result);
          return json(res, 200, { ...result, history: { enabled: true, persisted: true } });
        }
        if (url.pathname === '/api/scans') {
          const trace = url.searchParams.get('trace');
          if (trace) {
            const scan = mockScanGet(trace);
            return json(res, scan ? 200 : 404, scan || { error: 'No scan is stored under that trace id.' });
          }
          return json(res, 200, {
            enabled: true,
            scans: mockScanList({
              chain: url.searchParams.get('chain'),
              address: url.searchParams.get('address'),
              limit: url.searchParams.get('limit'),
            }),
          });
        }
        return json(res, 404, { error: 'Unknown endpoint' });
      }

      const name = url.pathname.replace('/api/', '');
      const module = await import(`../api/${name}.js`);
      req.body = req.method === 'POST' ? await readBody(req) : {};
      await module.default(req, shim(res));
    } catch (error) {
      json(res, 500, { error: error.message });
    }
    return;
  }

  // Static files, path-traversal guarded.
  const requested = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = join(ROOT, normalize(requested).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  try {
    const file = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] || 'application/octet-stream',
      // Never cache in dev - stale ES modules make edits look like they did nothing.
      'cache-control': 'no-store, must-revalidate',
    });
    res.end(file);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  }
});

server.listen(PORT, () => {
  console.log(`FundTrace dev server on http://localhost:${PORT}${MOCK ? '  (mock data)' : ''}`);
});
