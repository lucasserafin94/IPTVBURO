/** A database made the way the guide says must serve everything the Worker does. */

import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const file = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const migrations = readdirSync(new URL('../migrations/', import.meta.url)).filter((name) => name.endsWith('.sql')).sort();

/** The columns and indexes of the given tables, in a form two databases can be compared by. */
function shape(database, tables) {
  return Object.fromEntries(tables.map((table) => [table, {
    columns: database.prepare(`PRAGMA table_info(${table})`).all().map((column) => ({ ...column })),
    indexes: database.prepare(`PRAGMA index_list(${table})`).all().map((index) => index.name).sort(),
  }]));
}

test('schema.sql alone creates what the later migrations create', () => {
  const fresh = new DatabaseSync(':memory:');
  fresh.exec(file('schema.sql'));

  const migrated = new DatabaseSync(':memory:');
  // Of the older tables these migrations rebuild only the nonce ledger, so that is all they need.
  migrated.exec(`CREATE TABLE device_proof_nonces (
    device_id TEXT NOT NULL, nonce TEXT NOT NULL, action TEXT NOT NULL, used_at TEXT NOT NULL,
    PRIMARY KEY (device_id, nonce))`);
  for (const name of migrations.filter((migration) => migration >= '0009')) migrated.exec(file(`migrations/${name}`));

  const tables = migrated.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((row) => row.name);
  assert.ok(tables.includes('pairing_requests') && tables.includes('sync_records'));
  assert.deepEqual(shape(fresh, tables), shape(migrated, tables));
});

test('a new database records every migration it already contains', () => {
  const fresh = new DatabaseSync(':memory:');
  fresh.exec(file('schema.sql'));
  fresh.exec(file('migrations-baseline.sql'));
  const recorded = fresh.prepare('SELECT name FROM d1_migrations ORDER BY name').all().map((row) => row.name);
  assert.deepEqual(recorded, migrations);
});

test('the guide creates a database that way and asks for every secret the Worker reads', () => {
  const guide = file('IMPLANTAR.md');
  assert.match(guide, /--file=schema\.sql --remote\s+npx wrangler d1 execute \S+ --file=migrations-baseline\.sql --remote/);
  for (const secret of [
    'SIGNING_KEY', 'SIGNING_KEY_ECDSA', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'ADMIN_TOKEN',
    'ADMIN_MFA_ENCRYPTION_KEY', 'PROVISIONING_ENCRYPTION_KEY', 'SYNC_ENCRYPTION_KEY',
    'GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY', 'GOOGLE_TOKEN_ENCRYPTION_KEY',
  ]) {
    assert.ok(guide.includes(`secret put ${secret}`), `${secret} is never created`);
  }
});
