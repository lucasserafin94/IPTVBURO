/**
 * Who owns how much time, when more than one thing decides it.
 *
 * A licence can come from a card, a Play purchase, a key or the administrator, and be reversed by a
 * refund or a dispute. Each of these tests is a customer who lost time they had paid for, or kept
 * time that had been given back, because one of those paths looked only at itself.
 */

import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { grantDevice, normaliseRedemptionKey, revokeDevice, transferLicence } from '../src/admin.js';
import { purchaseTokenHash, sealGooglePurchaseToken } from '../src/google-play.js';
import worker, { reconcileGooglePlayPurchases } from '../src/index.js';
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

/** The settings Play checks need, with keys made for the run. */
const playEnvironment = () => ({
  GOOGLE_TOKEN_ENCRYPTION_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
  GOOGLE_PLAY_PACKAGE_NAME: 'com.lucasserafin94.iptvburo',
  GOOGLE_PLAY_PRODUCT_ID: 'iptvburo_730_days',
  GOOGLE_PLAY_PURCHASE_OPTION_ID: 'buy-730-days',
  GOOGLE_PLAY_ACCEPT_TEST_PURCHASES: 'false',
  GOOGLE_SERVICE_ACCOUNT_EMAIL: 'fixture@example.iam.gserviceaccount.com',
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

/** Google saying the same [state] about every purchase. */
const googleAnswers = (t, state) => t.mock.method(globalThis, 'fetch', async (url) =>
  Response.json(String(url) === 'https://oauth2.googleapis.com/token'
    ? { access_token: 'fixture-access-token-with-safe-length' }
    : {
      productLineItem: [{
        productId: 'iptvburo_730_days',
        productOfferDetails: { purchaseOptionId: 'buy-730-days', quantity: 1, refundableQuantity: 1 },
      }],
      purchaseStateContext: { purchaseState: state },
      obfuscatedExternalAccountId: 'a'.repeat(64),
    }));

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

test('refunding a payment moved onto a device with an older one leaves only the older', async () => {
  const { env, who: from } = await registered();
  const to = await identity(OTHER_MACHINE);
  await register(env, to);
  await pay(env, to.deviceId, 'older', Date.now() - 600 * DAY);
  await pay(env, from.deviceId, 'newer');
  assert.equal((await transferLicence(from.deviceId, to.deviceId, '', env)).ok, true);
  assert.equal(daysLeft(device(env, to.deviceId)), 730);

  assert.equal((await dispute(env, 'newer', 'created', 'needs_response')).revoked, false);
  assert.equal(daysLeft(device(env, to.deviceId)), 130);
  await dispute(env, 'newer', 'closed', 'won');
  assert.equal(daysLeft(device(env, to.deviceId)), 730);

  assert.equal((await refund(env, 'newer')).revoked, false);
  assert.equal(device(env, to.deviceId).status, 'ACTIVE');
  assert.equal(daysLeft(device(env, to.deviceId)), 130);
  assert.equal((await refund(env, 'older')).revoked, true);
});

test('a refund after a transfer between a card and a Play purchase leaves the other', async (t) => {
  const playDevice = async (env, installationId, token, completedAt) => {
    const who = await identity(installationId);
    await register(env, who);
    const expiresAt = new Date(completedAt + 730 * DAY).toISOString();
    const completed = new Date(completedAt).toISOString();
    env.DB.exec(
      `INSERT INTO google_play_purchases (purchase_token_hash, token_ciphertext, device_id, product_id,
         purchase_option_id, obfuscated_account_id, status, acknowledgement_state,
         purchase_completed_at, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, 'p', 'o', ?, 'PURCHASED', 'A', ?, ?, ?, ?)`,
      await purchaseTokenHash(token), await sealGooglePurchaseToken(token, env.GOOGLE_TOKEN_ENCRYPTION_KEY),
      who.deviceId, 'a'.repeat(64), completed, expiresAt, completed, completed,
    );
    env.DB.exec(
      `UPDATE devices SET status = 'ACTIVE', purchased_at = ?, expires_at = ?,
         google_purchase_token_hash = ? WHERE device_id = ?`,
      completed, expiresAt, await purchaseTokenHash(token), who.deviceId,
    );
    return who;
  };

  // The card gave the longer term: giving it back leaves the Play purchase.
  const first = await registered();
  const env = first.env;
  Object.assign(env, playEnvironment());
  await pay(env, first.who.deviceId, 'card');
  const onPlay = await playDevice(env, OTHER_MACHINE, 'opaque-play-token-older-0001', Date.now() - 600 * DAY);
  await transferLicence(first.who.deviceId, onPlay.deviceId, '', env);
  assert.equal((await refund(env, 'card')).revoked, false);
  let row = device(env, onPlay.deviceId);
  assert.equal(row.status, 'ACTIVE');
  assert.equal(daysLeft(row), 130);
  assert.equal(row.google_purchase_token_hash, await purchaseTokenHash('opaque-play-token-older-0001'));

  // And the other way round.
  const newerPlay = await playDevice(
    env, '71717171-7171-4171-8171-717171717171', 'opaque-play-token-newer-0002', Date.now() - DAY,
  );
  const onCard = await identity('81818181-8181-4181-8181-818181818181');
  await register(env, onCard);
  await pay(env, onCard.deviceId, 'older', Date.now() - 600 * DAY);
  await transferLicence(newerPlay.deviceId, onCard.deviceId, '', env);
  assert.equal(daysLeft(device(env, onCard.deviceId)), 729);
  googleAnswers(t, 'CANCELLED');
  await reconcileGooglePlayPurchases(env);
  row = device(env, onCard.deviceId);
  assert.equal(row.status, 'ACTIVE');
  assert.equal(row.stripe_session_id, 'cs_older');
  assert.equal(daysLeft(row), 130);
  assert.equal(device(env, onPlay.deviceId).status, 'REVOKED', 'nothing else was paid for there');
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

test('winning a dispute returns the term after the days given meanwhile ran out', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  await dispute(env, 'bought', 'created', 'needs_response');
  await grantDevice(who.deviceId, 15, 'while we wait', env);
  env.DB.exec("UPDATE devices SET expires_at = '2026-08-02T00:00:00.000Z' WHERE device_id = ?", who.deviceId);
  const asked = await worker.fetch(post('/v1/validate', await proofBody(who, 'validate')), env);
  assert.equal((await licence(asked)).state, 'EXPIRED');

  assert.equal((await dispute(env, 'bought', 'closed', 'won')).restored, true);
  const row = device(env, who.deviceId);
  assert.equal(row.status, 'ACTIVE');
  assert.ok(daysLeft(row) >= 730, `the paid term must be back, got ${daysLeft(row)}`);
});

test('winning a dispute returns the term after the payment used meanwhile was refunded', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'first', Date.now() - 100 * DAY);
  await pay(env, who.deviceId, 'second');
  await dispute(env, 'second', 'created', 'needs_response');
  assert.equal((await refund(env, 'first')).revoked, true);
  assert.equal((await dispute(env, 'second', 'closed', 'won')).restored, true);
  assert.equal(device(env, who.deviceId).status, 'ACTIVE');
  assert.equal(daysLeft(device(env, who.deviceId)), 730);
});

test('a lost dispute, or a manual block, still ends the licence for good', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  await dispute(env, 'bought', 'created', 'needs_response');
  await grantDevice(who.deviceId, 15, 'while we wait', env);
  assert.equal((await dispute(env, 'bought', 'closed', 'lost')).restored, false);
  assert.equal(daysLeft(device(env, who.deviceId)), 15);

  const other = await identity(OTHER_MACHINE);
  await register(env, other);
  await pay(env, other.deviceId, 'blocked');
  await dispute(env, 'blocked', 'created', 'needs_response');
  await revokeDevice(other.deviceId, 'abuse', env);
  assert.equal((await dispute(env, 'blocked', 'closed', 'won')).restored, false);
  assert.equal(device(env, other.deviceId).status, 'REVOKED');
});

test('the term a won dispute returns is stored together with the processed event', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  await dispute(env, 'bought', 'created', 'needs_response');
  await grantDevice(who.deviceId, 15, 'while we wait', env);
  // A write of its own could fail after the event was marked processed, and Stripe would not retry.
  env.DB.beforeWrite = (sql) => {
    if (/UPDATE devices/.test(sql)) throw new Error('D1_ERROR');
  };
  await dispute(env, 'bought', 'closed', 'won');
  assert.ok(daysLeft(device(env, who.deviceId)) >= 730);
});

test('a Play purchase that never completed does not cost a key its term', async (t) => {
  const { env, who } = await registered();
  Object.assign(env, playEnvironment());
  const token = 'opaque-play-token-pending-0003';
  env.DB.exec(
    `INSERT INTO google_play_purchases (purchase_token_hash, token_ciphertext, device_id, product_id,
       purchase_option_id, obfuscated_account_id, status, acknowledgement_state, created_at, updated_at)
     VALUES (?, ?, ?, 'p', 'o', ?, 'PENDING', 'A', ?, ?)`,
    await purchaseTokenHash(token), await sealGooglePurchaseToken(token, env.GOOGLE_TOKEN_ENCRYPTION_KEY),
    who.deviceId, 'a'.repeat(64), new Date().toISOString(), new Date().toISOString(),
  );
  addKey(env, 'AAAA-BBBB', 730);
  await redeem(env, who, 'AAAA-BBBB');
  googleAnswers(t, 'CANCELLED');
  assert.deepEqual(await reconcileGooglePlayPurchases(env), { checked: 1, changed: 1 });
  assert.equal(device(env, who.deviceId).status, 'ACTIVE');
  assert.equal(events(env, who.deviceId).at(-1), 'google_play_not_applied');

  await revokeDevice(who.deviceId, 'wrong customer', env);
  await grantDevice(who.deviceId, 1, 'undo', env);
  assert.equal(daysLeft(device(env, who.deviceId)), 731);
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

test('days given before two reinstalls survive the refund of a duplicate payment', async () => {
  const { env, who: first } = await registered();
  await pay(env, first.deviceId, 'first', Date.now() - 10 * DAY);
  await grantDevice(first.deviceId, 30, 'extra', env);
  const second = await identity(MACHINE);
  await register(env, second);
  await transferLicence(first.deviceId, second.deviceId, '', env, new Date(Date.now() + 1));
  const third = await identity(MACHINE);
  await register(env, third);
  await transferLicence(second.deviceId, third.deviceId, '', env, new Date(Date.now() + 2));
  // Days given to a retired code afterwards are not part of what moved.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await grantDevice(first.deviceId, 90, 'goodwill', env);

  await pay(env, third.deviceId, 'second');
  await refund(env, 'second');
  assert.equal(daysLeft(device(env, third.deviceId)), 750);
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

test('the payment alerts are stored together with the processed event', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'newer');
  // A write of its own could fail after the event was marked processed, and Stripe would not retry.
  env.DB.beforeWrite = (sql) => {
    if (/security_alerts/.test(sql)) throw new Error('D1_ERROR');
  };
  await pay(env, who.deviceId, 'again', Date.now() + 2000);
  await pay(env, who.deviceId, 'older', Date.now() - 2 * DAY);
  assert.deepEqual(
    env.DB.rows('SELECT kind FROM security_alerts ORDER BY id').map((row) => row.kind),
    ['DUPLICATE_PAYMENT', 'PAYMENT_NOT_APPLIED'],
  );
});

test('an ordinary first payment raises no alert', async () => {
  const { env, who } = await registered();
  await pay(env, who.deviceId, 'bought');
  assert.deepEqual(env.DB.rows('SELECT kind FROM security_alerts'), []);
});

test('a code retired by a transfer is not sold to, and a payment already under way is reported', async (t) => {
  const { env, who: before } = await registered();
  await grantDevice(before.deviceId, 30, 'start', env);
  const after = await identity(MACHINE);
  await register(env, after);
  await transferLicence(before.deviceId, after.deviceId, '', env);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('{}', { status: 500 });
  });

  for (const [language, expected] of [
    ['pt', /Este código foi substituído/],
    ['en', /This code has been replaced/],
    ['de', /Dieser Code wurde ersetzt/],
    ['it', /Questo codice è stato sostituito/],
    ['es', /Este código ha sido sustituido/],
  ]) {
    const page = await (await worker.fetch(
      new Request(`https://local.test/comprar?device=${before.deviceId}&lang=${language}`), env,
    )).text();
    assert.match(page, expected);
    assert.doesNotMatch(page, /action="\/checkout"/);
    assert.ok(!page.includes(after.deviceId), 'the new code is not given to whoever has the old one');
  }
  const stale = await worker.fetch(form('/checkout', { device: before.deviceId, lang: 'en' }), env);
  assert.equal(stale.status, 409);
  assert.equal(calls, 0, 'Stripe must not be asked for a session');

  // A Checkout opened before the transfer can still be paid.
  await pay(env, before.deviceId, 'late', Date.now() + 2000);
  const alert = env.DB.row('SELECT * FROM security_alerts');
  assert.equal(alert?.kind, 'PAYMENT_ON_ARCHIVED_DEVICE');
  assert.equal(alert.device_id, before.deviceId);
  const thanks = await worker.fetch(new Request(
    `https://local.test/obrigado?device=${before.deviceId}&session_id=cs_late&lang=en`,
  ), env);
  assert.match(await thanks.text(), /Payment received/);

  // What the alert asks for: the paid term reaches the code in use.
  assert.equal((await transferLicence(before.deviceId, after.deviceId, '', env)).ok, true);
  assert.equal(daysLeft(device(env, after.deviceId)), 730);
  assert.equal(device(env, after.deviceId).stripe_session_id, 'cs_late');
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
