/**
 * Create (or bring up to date) the scan-history schema.
 *
 *   DATABASE_URL=postgres://... node scripts/migrate.js
 *
 * Every statement is `if not exists`, so running it twice is a no-op and it is
 * safe to run on every deploy.
 */

import { closePool, databaseUrl, ensureSchema, query } from '../api/_lib/db.js';

const url = databaseUrl();
if (!url) {
  console.error('DATABASE_URL is not set. Point it at your Postgres instance and run again.');
  process.exit(1);
}

try {
  console.log(`Migrating ${redact(url)}`);
  await ensureSchema();

  const { rows } = await query(
    `select table_name, (select count(*) from information_schema.columns c
                         where c.table_name = t.table_name) as columns
     from information_schema.tables t
     where table_schema = 'public' and table_name in ('scans','scan_wallets','scan_groups')
     order by table_name`
  );
  for (const row of rows) console.log(`  ${row.table_name} (${row.columns} columns)`);

  const counts = await query(
    `select (select count(*) from scans) as scans,
            (select count(*) from scan_wallets) as wallets,
            (select count(*) from scan_groups) as groups`
  );
  const { scans, wallets, groups } = counts.rows[0];
  console.log(`Ready. ${scans} scans, ${wallets} wallet rows, ${groups} group rows.`);
} catch (error) {
  console.error('Migration failed:', error?.message || error);
  process.exitCode = 1;
} finally {
  await closePool();
}

/** Never print the password back at whoever ran this. */
function redact(value) {
  try {
    const parsed = new URL(value);
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    return 'the configured database';
  }
}
