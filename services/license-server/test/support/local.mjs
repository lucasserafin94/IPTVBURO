/** A local D1 over SQLite, and requests signed the way the apps and Stripe sign them. */

import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { LICENSE_PRODUCT } from '../../src/checkout.js';
import worker from '../../src/index.js';
import { generateKeyPair } from '../../src/signing.js';

export const SCHEMA = readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8');
export const DAY = 24 * 60 * 60 * 1000;
const WEBHOOK_SECRET = 'local-fixture-webhook-signing-secret';
const signingKeys = await generateKeyPair();

class Statement {
  constructor(owner, sql) {
    this.owner = owner;
    this.sql = sql;
    this.statement = owner.database.prepare(sql);
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async first() {
    return this.statement.get(...this.values) ?? null;
  }

  async all() {
    return { results: this.statement.all(...this.values) };
  }

  async run() {
    this.owner.beforeWrite?.(this.sql);
    return this.write();
  }

  write() {
    const result = this.statement.run(...this.values);
    return { meta: { changes: Number(result.changes ?? 0) } };
  }
}

export class LocalD1 {
  constructor(schema = SCHEMA) {
    this.database = new DatabaseSync(':memory:');
    this.database.exec(schema);
    /** Called with the SQL of each write outside a batch: the place to land a concurrent change. */
    this.beforeWrite = null;
  }

  prepare(sql) {
    return new Statement(this, sql);
  }

  async batch(statements) {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => statement.write());
      this.database.exec('COMMIT');
      return results;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  row(sql, ...values) {
    const found = this.database.prepare(sql).get(...values);
    return found ? { ...found } : null;
  }

  rows(sql, ...values) {
    return this.database.prepare(sql).all(...values).map((found) => ({ ...found }));
  }

  exec(sql, ...values) {
    this.database.prepare(sql).run(...values);
  }
}

export function environment(extra = {}) {
  return {
    DB: new LocalD1(),
    SIGNING_KEY: signingKeys.privateKeyPkcs8Base64,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_SECRET_KEY: 'local-fixture-api-key',
    STRIPE_MODE: 'test',
    ...extra,
  };
}

const base64 = (bytes) => Buffer.from(bytes).toString('base64');

/** An identity of the shape the client produces, derived the way the server re-derives it. */
export async function identity(installationId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', Buffer.concat([publicKey, Buffer.from(installationId)])),
  );
  const bits = [...digest].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  const code = Array.from(
    { length: 12 },
    (_, index) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Number.parseInt(bits.slice(index * 5, index * 5 + 5), 2)],
  ).join('');
  return {
    installationId,
    deviceId: `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`,
    privateKey: pair.privateKey,
    publicKey: base64(publicKey),
  };
}

let counter = 0;

export async function proofBody(who, action, registration = false) {
  counter += 1;
  const nonce = `n${counter.toString(36)}`.padStart(22, '0');
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    who.privateKey,
    new TextEncoder().encode(`iptvburo-device-proof-v1\n${action}\n${who.deviceId}\n${nonce}`),
  );
  return {
    deviceId: who.deviceId,
    nonce,
    proof: Buffer.from(signature).toString('base64url'),
    ...(registration ? { installationId: who.installationId, publicKey: who.publicKey } : {}),
  };
}

export function post(path, body, headers = {}) {
  return new Request(`https://local.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

export function form(path, fields, headers = {}) {
  return new Request(`https://local.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

export async function register(env, who, extra = {}) {
  const response = await worker.fetch(
    post('/v1/register', { ...(await proofBody(who, 'register', true)), ...extra }), env,
  );
  assert.equal(response.status, 200, await response.clone().text());
  return response;
}

/** The licence a signed response carries. */
export async function licence(response) {
  const body = await response.json();
  return JSON.parse(body.payload);
}

export function addKey(env, code, days) {
  env.DB.exec(
    "INSERT INTO redemption_keys (key_code, grant_days, created_at) VALUES (?, ?, '2026-08-01T00:00:00.000Z')",
    code, days,
  );
}

export function device(env, deviceId) {
  return env.DB.row('SELECT * FROM devices WHERE device_id = ?', deviceId);
}

export function events(env, deviceId) {
  return env.DB.rows('SELECT kind FROM events WHERE device_id = ? ORDER BY id', deviceId).map((row) => row.kind);
}

/** Delivers a signed Stripe event and returns the parsed answer. */
export async function stripe(env, type, object, created = Date.now()) {
  counter += 1;
  const payload = JSON.stringify({
    id: `evt_local_${counter}`,
    type,
    created: Math.floor(created / 1000),
    livemode: false,
    data: { object },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${payload}`).digest('hex');
  const response = await worker.fetch(new Request('https://local.test/v1/stripe-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${signature}` },
    body: payload,
  }), env);
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json();
}

/** A completed card payment, named by one word that makes its Stripe ids. */
export function pay(env, deviceId, name, at = Date.now()) {
  return stripe(env, 'checkout.session.completed', {
    id: `cs_${name}`,
    object: 'checkout.session',
    mode: 'payment',
    payment_status: 'paid',
    payment_intent: `pi_${name}`,
    currency: 'eur',
    amount_total: 990,
    metadata: {
      device_id: deviceId,
      product_id: LICENSE_PRODUCT.id,
      grant_days: String(LICENSE_PRODUCT.grantDays),
      currency: 'eur',
      amount_minor: '990',
    },
  }, at);
}

export function refund(env, name) {
  return stripe(env, 'charge.refunded', {
    id: `ch_${name}`,
    payment_intent: `pi_${name}`,
    amount: 990,
    amount_refunded: 990,
    refunded: true,
    currency: 'eur',
    metadata: {},
  });
}

export function dispute(env, name, type, status) {
  return stripe(env, `charge.dispute.${type}`, {
    id: `dp_${name}`,
    object: 'dispute',
    charge: `ch_${name}`,
    payment_intent: `pi_${name}`,
    amount: 990,
    currency: 'eur',
    status,
    created: Math.floor(Date.now() / 1000),
    metadata: {},
  });
}
