/**
 * Scan history in Postgres.
 *
 * Three tables, and the split between them is the point:
 *
 *   scans         one row per scan, keyed by trace id, with the whole response
 *                 as jsonb so a scan can be replayed exactly as it was served.
 *   scan_wallets  one row per wallet in that scan - the queryable index. This
 *                 is what answers "where else have I seen this address".
 *   scan_groups   one row per group, carrying a stable group_key.
 *
 * That group_key matters. G1 is a per-scan ordinal: the first group this scan
 * happened to find. It says nothing across scans. group_key is a hash of the
 * group's sorted members, so the same set of wallets keys the same way every
 * time and "has this cluster shown up before" is one query.
 *
 * Persistence is never allowed to fail a scan. Every write is wrapped by the
 * caller and the response reports whether it landed.
 */

import { createHash } from 'node:crypto';

let poolPromise = null;

export function databaseUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
}

export function dbEnabled() {
  return !!databaseUrl();
}

/**
 * `pg` is loaded lazily and by name, so a deployment without a database never
 * pays for the dependency and never fails to boot if it is not installed.
 */
async function getPool() {
  if (!dbEnabled()) return null;
  if (!poolPromise) {
    poolPromise = (async () => {
      const { default: pg } = await import('pg');
      const sslMode = (process.env.DATABASE_SSL || '').toLowerCase();
      return new pg.Pool({
        connectionString: databaseUrl(),
        // Serverless invocations are short and many; a small pool per instance
        // plus a pooled connection string is the combination that survives.
        max: Number(process.env.DATABASE_POOL_MAX || 3),
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 6_000,
        ssl:
          sslMode === 'disable'
            ? false
            : { rejectUnauthorized: sslMode !== 'no-verify' },
      });
    })();
  }
  return poolPromise;
}

export async function query(text, params = []) {
  const pool = await getPool();
  if (!pool) throw new Error('No DATABASE_URL is configured.');
  return pool.query(text, params);
}

export async function closePool() {
  if (!poolPromise) return;
  const pool = await poolPromise;
  poolPromise = null;
  await pool?.end();
}

// ---------- Schema ----------

export const SCHEMA_SQL = `
create table if not exists scans (
  trace_id     text primary key,
  mode         text not null,
  chain        text not null,
  family       text not null,
  address      text,
  requested    integer,
  wallet_count integer,
  group_count  integer,
  pair_count   integer,
  risk_score   integer,
  risk_band    text,
  elapsed_ms   integer,
  rpc_calls    integer,
  truncated    boolean not null default false,
  created_at   timestamptz not null default now(),
  payload      jsonb not null
);
create index if not exists scans_created_idx on scans (created_at desc);
create index if not exists scans_chain_created_idx on scans (chain, created_at desc);
create index if not exists scans_address_idx on scans (address);

create table if not exists scan_wallets (
  trace_id       text not null references scans (trace_id) on delete cascade,
  address        text not null,
  chain          text not null,
  group_id       text,
  group_key      text,
  links          integer not null default 0,
  l1_funder      text,
  l2_funder      text,
  first_ts       timestamptz,
  native_balance double precision,
  tx_count       integer,
  primary key (trace_id, address)
);
create index if not exists scan_wallets_address_idx on scan_wallets (address);
create index if not exists scan_wallets_chain_address_idx on scan_wallets (chain, address);
create index if not exists scan_wallets_group_key_idx on scan_wallets (group_key);
create index if not exists scan_wallets_l1_idx on scan_wallets (l1_funder);

create table if not exists scan_groups (
  trace_id   text not null references scans (trace_id) on delete cascade,
  group_id   text not null,
  group_key  text not null,
  chain      text not null,
  size       integer not null,
  pair_count integer,
  strength   integer,
  sources    text[],
  members    text[],
  primary key (trace_id, group_id)
);
create index if not exists scan_groups_key_idx on scan_groups (group_key);
`;

export async function ensureSchema() {
  await query(SCHEMA_SQL);
}

// ---------- Row building (pure) ----------

/**
 * Identity of a set of wallets, independent of which scan found them or what
 * order they came back in.
 */
export function groupKey(chain, members) {
  const canonical = [...members].map(String).sort().join(',');
  return createHash('sha256').update(`${chain}:${canonical}`).digest('hex').slice(0, 32);
}

const toTimestamp = (ms) => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)) : null);

/**
 * Turn a scan response into the rows that index it. Pure on purpose: the tests
 * check the shape of what would be written without touching a database.
 */
export function buildScanRows(traceId, data, { elapsedMs = null } = {}) {
  const chain = data.chain || 'robinhood';
  const isMulti = data.mode === 'multi';

  const keyByGroupId = new Map(
    (data.groups || []).map((group) => [group.id, groupKey(chain, group.wallets)])
  );

  const scan = {
    trace_id: traceId,
    mode: data.mode,
    chain,
    family: data.family || 'evm',
    address: isMulti ? null : data.address || null,
    requested: isMulti ? data.requested ?? null : 1,
    wallet_count: isMulti ? data.summary?.walletCount ?? null : data.mode === 'wallet' ? 1 : null,
    group_count: isMulti ? data.summary?.groupCount ?? null : null,
    pair_count: isMulti ? data.summary?.pairCount ?? null : null,
    risk_score: data.risk?.score ?? null,
    risk_band: data.risk?.band ?? null,
    elapsed_ms: elapsedMs,
    rpc_calls: data.rpcCalls ?? null,
    truncated: !!(data.truncated || data.stats?.truncated),
  };

  let wallets = [];
  if (isMulti) {
    wallets = (data.wallets || []).map((row) => ({
      trace_id: traceId,
      address: row.address,
      chain,
      group_id: row.group || null,
      group_key: row.group ? keyByGroupId.get(row.group) || null : null,
      links: row.links || 0,
      l1_funder: row.l1Funder || null,
      l2_funder: row.l2Funder || null,
      first_ts: toTimestamp(row.firstTs),
      native_balance: row.nativeBalance ?? null,
      tx_count: row.txCount ?? null,
    }));
  } else if (data.mode === 'wallet') {
    wallets = [
      {
        trace_id: traceId,
        address: data.address,
        chain,
        group_id: null,
        group_key: null,
        links: data.siblings?.l1?.length || 0,
        l1_funder: data.funding?.l1Source || null,
        l2_funder: data.funding?.l2Source || null,
        first_ts: toTimestamp(data.summary?.firstTs),
        native_balance: data.summary?.nativeBalance ?? null,
        tx_count: data.summary?.txCount ?? null,
      },
    ];
  }

  const groups = (data.groups || []).map((group) => ({
    trace_id: traceId,
    group_id: group.id,
    group_key: keyByGroupId.get(group.id),
    chain,
    size: group.size,
    pair_count: group.pairCount ?? null,
    strength: group.strength ?? null,
    sources: group.sources || [],
    members: group.wallets || [],
  }));

  return { scan, wallets, groups };
}

/** `insert into t (cols) values ($1,$2),($3,$4)` for a list of same-shaped rows. */
function bulkInsert(table, columns, rows) {
  const params = [];
  const tuples = rows.map((row) => {
    const placeholders = columns.map((column) => {
      params.push(row[column]);
      return `$${params.length}`;
    });
    return `(${placeholders.join(',')})`;
  });
  return {
    text: `insert into ${table} (${columns.join(',')}) values ${tuples.join(',')} on conflict do nothing`,
    params,
  };
}

// ---------- Writes ----------

const SCAN_COLUMNS = [
  'trace_id', 'mode', 'chain', 'family', 'address', 'requested', 'wallet_count',
  'group_count', 'pair_count', 'risk_score', 'risk_band', 'elapsed_ms', 'rpc_calls',
  'truncated', 'payload',
];
const WALLET_COLUMNS = [
  'trace_id', 'address', 'chain', 'group_id', 'group_key', 'links', 'l1_funder',
  'l2_funder', 'first_ts', 'native_balance', 'tx_count',
];
const GROUP_COLUMNS = [
  'trace_id', 'group_id', 'group_key', 'chain', 'size', 'pair_count', 'strength',
  'sources', 'members',
];

export async function saveScan(traceId, data, { elapsedMs = null } = {}) {
  const { scan, wallets, groups } = buildScanRows(traceId, data, { elapsedMs });
  const pool = await getPool();
  if (!pool) return { persisted: false, reason: 'no-database' };

  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `insert into scans (${SCAN_COLUMNS.join(',')})
       values (${SCAN_COLUMNS.map((_, i) => `$${i + 1}`).join(',')})
       on conflict (trace_id) do nothing`,
      [...SCAN_COLUMNS.slice(0, -1).map((column) => scan[column]), JSON.stringify(data)]
    );
    if (wallets.length) {
      const { text, params } = bulkInsert('scan_wallets', WALLET_COLUMNS, wallets);
      await client.query(text, params);
    }
    if (groups.length) {
      const { text, params } = bulkInsert('scan_groups', GROUP_COLUMNS, groups);
      await client.query(text, params);
    }
    await client.query('commit');
    return { persisted: true, wallets: wallets.length, groups: groups.length };
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ---------- Reads ----------

export async function getScan(traceId) {
  const { rows } = await query('select payload, created_at from scans where trace_id = $1', [traceId]);
  if (!rows.length) return null;
  return { ...rows[0].payload, traceId, storedAt: rows[0].created_at };
}

const SUMMARY_COLUMNS = `trace_id, mode, chain, family, address, wallet_count, group_count,
  pair_count, risk_score, risk_band, truncated, created_at`;

export async function listScans({ limit = 20, chain = null, address = null } = {}) {
  const capped = Math.max(1, Math.min(100, Number(limit) || 20));

  if (address) {
    const { rows } = await query(
      `select distinct ${SUMMARY_COLUMNS.split(',').map((c) => `s.${c.trim()}`).join(', ')}
       from scans s
       join scan_wallets w on w.trace_id = s.trace_id
       where w.address = $1 ${chain ? 'and s.chain = $3' : ''}
       order by s.created_at desc
       limit $2`,
      chain ? [address, capped, chain] : [address, capped]
    );
    return rows;
  }

  const { rows } = await query(
    `select ${SUMMARY_COLUMNS} from scans
     ${chain ? 'where chain = $2' : ''}
     order by created_at desc limit $1`,
    chain ? [capped, chain] : [capped]
  );
  return rows;
}

/**
 * Every wallet this address has ever been grouped with, and the scans that said
 * so. This is the question a trace id alone cannot answer.
 */
export async function walletRelations(address, { limit = 200 } = {}) {
  const { rows } = await query(
    `select peer.address, peer.group_id, peer.group_key, peer.trace_id, s.chain, s.created_at
     from scan_wallets self
     join scan_wallets peer
       on peer.trace_id = self.trace_id
      and peer.group_id = self.group_id
      and peer.address <> self.address
     join scans s on s.trace_id = self.trace_id
     where self.address = $1 and self.group_id is not null
     order by s.created_at desc
     limit $2`,
    [address, Math.max(1, Math.min(500, Number(limit) || 200))]
  );
  return rows;
}

/** Clusters of exactly the same membership seen in more than one scan. */
export async function recurringGroups({ limit = 50 } = {}) {
  const { rows } = await query(
    `select k.group_key, k.chain, k.size, k.scans, k.last_seen, pick.members
     from (
       select g.group_key, g.chain,
              max(g.size) as size,
              count(distinct g.trace_id) as scans,
              max(s.created_at) as last_seen
       from scan_groups g
       join scans s on s.trace_id = g.trace_id
       group by g.group_key, g.chain
       having count(distinct g.trace_id) > 1
       order by scans desc, last_seen desc
       limit $1
     ) k
     -- array_agg over text[] builds a 2-D array, which a single subscript reads
     -- as null, so the membership comes from one representative row instead.
     join lateral (
       select g2.members from scan_groups g2
       where g2.group_key = k.group_key and g2.chain = k.chain
       order by g2.size desc
       limit 1
     ) pick on true`,
    [Math.max(1, Math.min(200, Number(limit) || 50))]
  );
  return rows;
}
