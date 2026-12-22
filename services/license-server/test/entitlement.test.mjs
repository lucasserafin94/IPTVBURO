/**
 * Who owns how much time, when more than one thing decides it.
 *
 * A licence can come from a card, a Play purchase, a key or the administrator, and be reversed by a
 * refund or a dispute. Each of these tests is a customer who lost time they had paid for, or kept
 * time that had been given back, because one of those paths looked only at itself.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { grantDevice, normaliseRedemptionKey, revokeDevice, transferLicence } from '../src/admin.js';
import worker from '../src/index.js';
import {
  addKey, DAY, device, dispute, environment, events, form, identity, licence, pay, post, proofBody,
  refund, register,
} from './support/local.mjs';

const MACHINE = '51515151-5151-4151-8151-515151515151';
const OTHER_MACHINE = '61616161-6161-4161-8161-616161616161';

const redeem = async (env, who, key) =>
  worker.fetch(post('/v1/redeem', { ...(await proofBody(who, 'redeem')), key }), env);
const keyInfo = async (env, who, key) =>
  (await worker.fetch(post('/v1/key-info', { ...(await proofBody(who, 'validate')), key }), env)).json();
const daysLeft = (row) => Math.round((Date.parse(row.expires_at) - Date.now()) / DAY);

async function registered(installationId = MACHINE) {
  const env = environment();
  const who = await identity(installationId);
  await register(env, who);
  return { env, who };
}

/* ---- a reinstall changes the device code ---- */

test('retyping your key after a reinstall brings the licence to the new code', async () => {
  const { env, who: before } = await registered();
  addKey(env, 'AAAA-BBBB', 365);
  assert.equal((await redeem(env, before, 'AAAA-BBBB')).status, 200);
  await pay(env, before.deviceId, 'moved', Date.now() + 2000);

  const after = await identity(MACHINE);
  await register(env, after);
  assert.equal(device(env, after.deviceId).status, 'TRIAL', 'registering alone must move nothing');
  assert.equal((await keyInfo(env, after, 'AAAA-BBBB')).state, 'yours');

  const response = await redeem(env, after, 'AAAA-BBBB');
  assert.equal(response.status, 200);
  assert.equal((await licence(response)).state, 'ACTIVE');
  assert.equal(daysLeft(device(env, after.deviceId)), 730);

  const old = device(env, before.deviceId);
  assert.equal(old.status, 'REVOKED');
  assert.ok(old.archived_at, 'the old code is retired');
  assert.equal(events(env, before.deviceId).at(-1), 'transferred_out');
  assert.equal(events(env, after.deviceId).at(-1), 'transferred_in');

  // The purchase came along, so giving the money back still ends the licence it paid for.
  assert.equal((await refund(env, 'moved')).revoked, true);
  assert.equal(device(env, after.deviceId).status, 'REFUNDED');
});

test('a key is still refused on another machine, or from a blocked code', async () => {
  const { env, who: owner } = await registered();
  addKey(env, 'AAAA-BBBB', 365);
  await redeem(env, owner, 'AAAA-BBBB');

  const stranger = await identity(OTHER_MACHINE);
  await register(env, stranger);
  assert.equal((await keyInfo(env, stranger, 'AAAA-BBBB')).state, 'in_use');
  assert.equal((await redeem(env, stranger, 'AAAA-BBBB')).status, 409);

  // Blocked, then reinstalled: the key must not be a way around the block.
  await revokeDevice(owner.deviceId, 'chargeback', env);
  const after = await identity(MACHINE);
  await register(env, after);
  assert.equal((await redeem(env, after, 'AAAA-BBBB')).status, 409);
  assert.equal(device(env, after.deviceId).status, 'TRIAL');
});

test('a transfer keeps the later date and gives up when a device changed meanwhile', async () => {
  const { env, who: from } = await registered();
  const to = await identity(OTHER_MACHINE);
  await register(env, to);
  await grantDevice(from.deviceId, 10, 'short', env);
  await grantDevice(to.deviceId, 100, 'long', env);

  assert.equal((await transferLicence(from.deviceId, from.deviceId, '', env)).error, 'same_device');
  assert.equal((await transferLicence(from.deviceId, 'AAAA-AAAA-AAAA', '', env)).error, 'not_registered');

  const batch = env.DB.batch.bind(env.DB);
  env.DB.batch = async (statements) => {
    env.DB.exec("UPDATE devices SET status = 'REFUNDED' WHERE device_id = ?", from.deviceId);
    return batch(statements);
  };
  assert.equal((await transferLicence(from.deviceId, to.deviceId, '', env)).error, 'device_changed');
  assert.equal(events(env, to.deviceId).includes('transferred_in'), false);
  assert.equal((await transferLicence(from.deviceId, to.deviceId, '', env)).error, 'nothing_to_transfer');

  env.DB.batch = batch;
  env.DB.exec("UPDATE devices SET status = 'ACTIVE' WHERE device_id = ?", from.deviceId);
  assert.equal((await transferLicence(from.deviceId, to.deviceId, 'new TV', env)).ok, true);
  assert.equal(daysLeft(device(env, to.deviceId)), 100);

  // The date left on the retired row belongs to the other device now.
  await grantDevice(from.deviceId, 5, 'goodwill', env);
  assert.equal(daysLeft(device(env, from.deviceId)), 5);
});

/* ---- manual grants ---- */

test('extra days keep the purchase linked, so a refund still ends the licence', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  assert.equal((await grantDevice(who.deviceId, 30, 'sorry for the outage', env)).ok, true);
  assert.equal(device(env, who.deviceId).stripe_session_id, 'cs_bought');
  assert.equal(daysLeft(device(env, who.deviceId)), 760);

  assert.equal((await refund(env, 'bought')).revoked, true);
  assert.equal(device(env, who.deviceId).status, 'REFUNDED');
});

test('days given after a refund start today and are not tied to the refunded purchase', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  await refund(env, 'bought');
  await grantDevice(who.deviceId, 7, 'goodwill', env);

  const row = device(env, who.deviceId);
  assert.equal(row.status, 'ACTIVE');
  assert.equal(daysLeft(row), 7, 'the refunded two years must not come back');
  assert.equal(row.stripe_session_id, null);
});

test('undoing a mistaken block gives the paid term back', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  await revokeDevice(who.deviceId, 'wrong customer', env);
  await grantDevice(who.deviceId, 1, 'undo', env);
  assert.equal(daysLeft(device(env, who.deviceId)), 731);
  assert.equal(device(env, who.deviceId).stripe_session_id, 'cs_bought');
});

test('a Play refund counts as a refund when days are given afterwards', async () => {
  const { env, who } = await registered();
  env.DB.exec(
    "UPDATE devices SET status = 'REVOKED', expires_at = ? WHERE device_id = ?",
    new Date(Date.now() + 700 * DAY).toISOString(), who.deviceId,
  );
  env.DB.exec(
    "INSERT INTO events (device_id, kind, detail, created_at) VALUES (?, 'google_play_refunded', 'x', ?)",
    who.deviceId, new Date().toISOString(),
  );
  await grantDevice(who.deviceId, 7, 'goodwill', env);
  assert.equal(daysLeft(device(env, who.deviceId)), 7);
});

test('days given while a dispute is open do not cost the term when it is won', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  assert.equal((await dispute(env, 'bought', 'created', 'needs_response')).revoked, true);
  await grantDevice(who.deviceId, 15, 'while we wait', env);
  assert.equal(daysLeft(device(env, who.deviceId)), 15);

  await dispute(env, 'bought', 'closed', 'won');
  const row = device(env, who.deviceId);
  assert.equal(row.status, 'ACTIVE');
  assert.ok(daysLeft(row) >= 730, `the paid term must be back, got ${daysLeft(row)}`);
});

test('granting a code the server has never seen changes nothing and says so', async () => {
  const env = environment();
  const who = await identity(MACHINE);
  assert.deepEqual(
    await grantDevice(who.deviceId, 30, 'typo', env),
    { ok: false, error: 'not_registered', status: 404 },
  );
  assert.equal(device(env, who.deviceId), null);
  assert.deepEqual(events(env, who.deviceId), []);

  // And so the customer who opens the app later is not locked out by a row that got there first.
  await register(env, who);
  assert.equal(device(env, who.deviceId).status, 'TRIAL');
});

/* ---- card payments ---- */

test('paying does not shorten time a longer key already gave', async () => {
  const { env, who } = await registered();
  addKey(env, 'LLLL-MMMM', 1000);
  await redeem(env, who, 'LLLL-MMMM');
  await pay(env, who.deviceId, 'short', Date.now() + 2000);
  assert.equal(daysLeft(device(env, who.deviceId)), 1000);
  assert.equal(device(env, who.deviceId).stripe_session_id, 'cs_short');
});

test('refunding one of two payments leaves the device running on the other', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'first', Date.now() - 10 * DAY);
  await grantDevice(who.deviceId, 30, 'extra', env);
  await pay(env, who.deviceId, 'second');
  assert.equal(
    env.DB.row("SELECT severity FROM security_alerts WHERE kind = 'DUPLICATE_PAYMENT'")?.severity,
    'CRITICAL',
  );

  assert.equal((await refund(env, 'second')).revoked, false);
  const row = device(env, who.deviceId);
  assert.equal(row.status, 'ACTIVE');
  assert.equal(row.stripe_session_id, 'cs_first');
  assert.equal(daysLeft(row), 750, 'the first purchase, and the days added to it');

  assert.equal((await refund(env, 'first')).revoked, true);
  assert.equal(device(env, who.deviceId).status, 'REFUNDED');
});

test('refunding one of two payments does not lift a manual block', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'first', Date.now() - DAY);
  await pay(env, who.deviceId, 'second');
  await revokeDevice(who.deviceId, 'abuse', env);
  await refund(env, 'second');
  assert.notEqual(device(env, who.deviceId).status, 'ACTIVE');
});

test('disputing one of two payments leaves the other, and winning returns the term', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'first', Date.now() - 100 * DAY);
  await pay(env, who.deviceId, 'second');

  assert.equal((await dispute(env, 'second', 'created', 'needs_response')).revoked, false);
  assert.equal(device(env, who.deviceId).status, 'ACTIVE');
  assert.equal(daysLeft(device(env, who.deviceId)), 630);

  await dispute(env, 'second', 'closed', 'won');
  assert.equal(daysLeft(device(env, who.deviceId)), 730);
  assert.equal(device(env, who.deviceId).stripe_session_id, 'cs_second');
});

test('a dispute opened after it was already settled moves nothing', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'first', Date.now() - DAY);
  await pay(env, who.deviceId, 'second');
  await dispute(env, 'second', 'closed', 'won');
  await dispute(env, 'second', 'created', 'needs_response');
  assert.equal(device(env, who.deviceId).status, 'ACTIVE');
  assert.equal(device(env, who.deviceId).stripe_session_id, 'cs_second');
});

test('a stale purchase page cannot charge a device that is already active', async (t) => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('{}', { status: 500 });
  });

  const active = await worker.fetch(form('/checkout', { device: who.deviceId, lang: 'en' }), env);
  assert.equal(active.status, 409);
  assert.doesNotMatch(await active.text(), /action="\/checkout"/);
  assert.equal(calls, 0, 'Stripe must not be asked for a session');

  // One whose date has passed may buy, even before the app has reported it expired.
  env.DB.exec("UPDATE devices SET expires_at = '2026-08-02T00:00:00.000Z' WHERE device_id = ?", who.deviceId);
  await worker.fetch(form('/checkout', { device: who.deviceId, lang: 'en' }), env);
  assert.ok(calls > 0);
  const page = await worker.fetch(
    new Request(`https://local.test/comprar?device=${who.deviceId}&lang=en`), env,
  );
  assert.match(await page.text(), /action="\/checkout"/);
});

test('a payment that changed nothing raises an alert and is not called unconfirmed', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'newer');
  const older = await pay(env, who.deviceId, 'older', Date.now() - 2 * DAY);
  assert.equal(older.superseded, true);
  const alert = env.DB.row("SELECT * FROM security_alerts WHERE kind = 'PAYMENT_NOT_APPLIED'");
  assert.equal(alert?.severity, 'CRITICAL');
  assert.equal(alert.device_id, who.deviceId);

  for (const [language, expected] of [
    ['pt', /Pagamento recebido/],
    ['en', /Payment received/],
    ['de', /Zahlung eingegangen/],
    ['it', /Pagamento ricevuto/],
  ]) {
    const page = await worker.fetch(new Request(
      `https://local.test/obrigado?device=${who.deviceId}&session_id=cs_older&lang=${language}`,
    ), env);
    assert.equal(page.status, 200);
    assert.match(await page.text(), expected);
  }
});

/* ---- the app's own questions ---- */

test('a payment landing during a validation is not overwritten by the expiry', async () => {
  const { env, who } = await registered();
  env.DB.exec(
    "UPDATE devices SET trial_ends_at = '2026-08-05T00:00:00.000Z' WHERE device_id = ?", who.deviceId,
  );
  const paidUntil = new Date(Date.now() + 730 * DAY).toISOString();
  env.DB.beforeWrite = (sql) => {
    if (!sql.includes("SET status = 'EXPIRED'")) return;
    env.DB.exec(
      "UPDATE devices SET status = 'ACTIVE', expires_at = ? WHERE device_id = ?", paidUntil, who.deviceId,
    );
  };
  const response = await worker.fetch(post('/v1/validate', await proofBody(who, 'validate')), env);
  assert.equal((await licence(response)).state, 'ACTIVE');
  assert.equal(device(env, who.deviceId).status, 'ACTIVE');
});

test('a trial that ran out is still reported expired', async () => {
  const { env, who } = await registered();
  env.DB.exec(
    "UPDATE devices SET trial_ends_at = '2026-08-05T00:00:00.000Z' WHERE device_id = ?", who.deviceId,
  );
  const response = await worker.fetch(post('/v1/validate', await proofBody(who, 'validate')), env);
  assert.equal((await licence(response)).state, 'EXPIRED');
});

test('your own key is "expired" once what it gave has run out', async () => {
  const { env, who } = await registered();
  addKey(env, 'AAAA-BBBB', 30);
  await redeem(env, who, 'AAAA-BBBB');
  assert.equal((await keyInfo(env, who, 'AAAA-BBBB')).state, 'yours');

  env.DB.exec("UPDATE devices SET expires_at = '2026-08-02T00:00:00.000Z' WHERE device_id = ?", who.deviceId);
  assert.equal((await keyInfo(env, who, 'AAAA-BBBB')).state, 'expired');
  const again = await redeem(env, who, 'AAAA-BBBB');
  assert.equal(again.status, 410);
  assert.equal((await again.json()).error, 'key_expired');
});

test('a key is accepted however the dash was typed', async () => {
  for (const typed of ['abcd2345', ' ABCD 2345 ', 'abcd-2345', 'ABCD–2345', 'ab-cd-23-45']) {
    assert.equal(normaliseRedemptionKey(typed), 'ABCD-2345', typed);
  }
  // Not the shape this server prints: left as typed rather than guessed at.
  assert.equal(normaliseRedemptionKey(' port-al12 '), 'PORT-AL12');
  assert.equal(normaliseRedemptionKey('abc'), 'ABC');
  assert.equal(normaliseRedemptionKey(null), '');

  const { env, who } = await registered();
  addKey(env, 'ABCD-2345', 30);
  addKey(env, 'ABCD-6789', 30);
  assert.equal((await keyInfo(env, who, 'abcd2345')).state, 'available');
  assert.equal((await redeem(env, who, 'abcd2345')).status, 200);
  const page = await worker.fetch(form('/ativar', { device: who.deviceId, key: 'abcd 6789' }), env);
  assert.equal(page.status, 200);
  assert.equal(daysLeft(device(env, who.deviceId)), 60);
});

test('a clock from before the product existed does not use up the trial', async () => {
  const env = environment();
  const who = await identity(MACHINE);
  await register(env, who, { firstSeen: '2018-01-01T00:00:12Z' });
  const trialDays = (row) => Math.round((Date.parse(row.trial_ends_at) - Date.now()) / DAY);
  assert.equal(trialDays(device(env, who.deviceId)), 7);

  // A row an older server stored with that date must not condemn the next reinstall either.
  env.DB.exec(
    "UPDATE devices SET first_seen_at = '2018-01-01T00:00:12.000Z' WHERE device_id = ?", who.deviceId,
  );
  const after = await identity(MACHINE);
  await register(env, after);
  assert.equal(trialDays(device(env, after.deviceId)), 7);
});
