-- Records the migrations that schema.sql already contains.
--
-- For a database just created from schema.sql, and only that one. Without this record the next
-- `wrangler d1 migrations apply` would start from 0001 and stop at the first column that already
-- exists. On an existing database it would do harm: a migration marked here is never applied.
--
-- The table is the one Wrangler keeps for itself. A new migration goes into schema.sql and here.
CREATE TABLE IF NOT EXISTS d1_migrations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);

INSERT OR IGNORE INTO d1_migrations (name) VALUES
    ('0001_stripe_payment_ledger.sql'),
    ('0002_device_possession.sql'),
    ('0003_stripe_dispute_lifecycle.sql'),
    ('0004_google_play_purchase_ledger.sql'),
    ('0005_machine_anchor.sql'),
    ('0006_device_admin_profile.sql'),
    ('0007_device_country.sql'),
    ('0008_admin_operations.sql'),
    ('0009_device_pairing.sql'),
    ('0010_device_provisioning.sql'),
    ('0011_provisioning_key_labels.sql'),
    ('0012_provisioning_list_label.sql'),
    ('0013_provisioning_proof_nonces.sql'),
    ('0014_device_sync.sql');
