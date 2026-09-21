/**
 * Alchemy JSON-RPC client.
 *
 * Everything the analyzers do is fanned out through here so retries, request
 * concurrency and the serverless time budget are enforced in exactly one place.
 * The client is chain-aware: it holds the chain it was built for, so a caller
 * never has to thread the RPC host and the analyzers can branch on family.
 */

import { DEFAULT_CHAIN, explorerFor, getChain, rpcUrlFor } from './chains.js';

const ZERO = '0x0000000000000000000000000000000000000000';

export const ZERO_ADDRESS = ZERO;

export function keyFromEnv() {
  return (
    process.env.ALCHEMY_API_KEY ||
    process.env.ALCHEMY_HOOD_KEY ||
    process.env.HOOD_ALCHEMY_KEY ||
    process.env.ALCHEMY_KEY ||
    ''
  );
}

export function rpcBase(chainId = DEFAULT_CHAIN) {
  // The key is appended by rpcUrlFor; this is only ever used for host display.
  return rpcUrlFor(getChain(chainId), '');
}

export function explorerUrl(chainId = DEFAULT_CHAIN) {
  return explorerFor(getChain(chainId));
}

/** Wall-clock budget so a slow chain degrades into partial results, not a 504. */
export class Deadline {
  constructor(ms) {
    this.end = Date.now() + ms;
  }
  left() {
    return this.end - Date.now();
  }
  expired(headroomMs = 0) {
    return this.left() <= headroomMs;
  }
}

export class Rpc {
  constructor(key, deadline, { concurrency = 8, chain = DEFAULT_CHAIN } = {}) {
    this.key = key;
    this.chain = typeof chain === 'string' ? getChain(chain) : chain;
    this.family = this.chain.family;
    this.url = rpcUrlFor(this.chain, key);
    this.deadline = deadline || new Deadline(50_000);
    this.concurrency = concurrency;
    this.calls = 0;
    this.errors = 0;
    this.active = 0;
    this.queue = [];
  }

  /** Simple semaphore: Alchemy rate-limits hard when a scan fans out wide. */
  async #slot() {
    if (this.active < this.concurrency) {
      this.active++;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.active++;
  }

  #release() {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }

  async call(method, params, { retries = 2, critical = true } = {}) {
    await this.#slot();
    try {
      let lastError;
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (this.deadline.expired(1_000)) {
          if (critical) throw new Error('Scan time budget exhausted');
          return null;
        }
        try {
          this.calls++;
          const controller = new AbortController();
          const timer = setTimeout(
            () => controller.abort(),
            Math.max(2_000, Math.min(20_000, this.deadline.left()))
          );
          const res = await fetch(this.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: this.calls, method, params }),
            signal: controller.signal,
          }).finally(() => clearTimeout(timer));

          if (res.status === 429 || res.status >= 500) {
            throw new Error(`Upstream ${res.status}`);
          }
          // A 4xx is the host refusing, not failing: retrying cannot fix a
          // rejected key, and the body is often HTML or bare text, so parsing
          // it as JSON would bury the reason under a syntax error.
          if (!res.ok) {
            const detail = describeRejection(await res.text().catch(() => ''));
            throw Object.assign(
              new Error(`The RPC host rejected the request (HTTP ${res.status})${detail ? `: ${detail}` : ''}`),
              { permanent: true, upstreamStatus: res.status }
            );
          }
          const json = await res.json();
          if (json.error) {
            const message = json.error.message || 'RPC error';
            // Unsupported methods will never succeed - fail fast instead of retrying.
            if (/not (supported|available)|method not found|unsupported/i.test(message)) {
              throw Object.assign(new Error(message), { permanent: true });
            }
            throw new Error(message);
          }
          return json.result;
        } catch (err) {
          lastError = err;
          this.errors++;
          if (err.permanent || attempt === retries) break;
          await sleep(220 * (attempt + 1) + Math.random() * 150);
        }
      }
      if (critical) throw lastError;
      return null;
    } finally {
      this.#release();
    }
  }

  /** Never throws - used for enrichment that must not sink an otherwise good scan. */
  soft(method, params, retries = 1) {
    return this.call(method, params, { retries, critical: false }).catch(() => null);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The most useful sentence in an error body, whatever shape it arrived in. */
function describeRejection(body) {
  const text = String(body || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message || parsed?.message || parsed?.error;
    if (message) return String(message).slice(0, 160);
  } catch {
    // Not JSON - fall through to the text itself.
  }
  return text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** Bounded-parallel map that preserves input order. */
export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Paginated alchemy_getAssetTransfers.
 * Returns `{ items, truncated }` so callers can tell the user their view is partial.
 */
export async function assetTransfers(rpc, options, { maxPages = 6, cap = 6000 } = {}) {
  const items = [];
  let pageKey;
  let pages = 0;
  let truncated = false;

  do {
    if (rpc.deadline.expired(3_000)) {
      truncated = true;
      break;
    }
    const params = {
      fromBlock: '0x0',
      toBlock: 'latest',
      withMetadata: true,
      excludeZeroValue: true,
      maxCount: '0x3e8',
      order: 'asc',
      ...options,
    };
    if (pageKey) params.pageKey = pageKey;

    const result = await rpc.call('alchemy_getAssetTransfers', [params]);
    items.push(...(result?.transfers || []));
    pageKey = result?.pageKey;
    pages++;
    if (items.length >= cap) {
      truncated = true;
      break;
    }
  } while (pageKey && pages < maxPages);

  return { items, truncated: truncated || !!pageKey };
}
