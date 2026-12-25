/** What the administrator sees and what the panel's own sign-in protects. */

import { strict as assert } from 'node:assert';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import vm from 'node:vm';
import { adminPage } from '../src/admin-page.js';
import worker from '../src/index.js';
import {
  DAY, addKey, environment, events, identity, post, proofBody, refund, pay, register,
} from './support/local.mjs';

const TOKEN = 'fixture-admin-token-with-entropy';

function adminEnvironment(extra = {}) {
  return environment({
    ADMIN_TOKEN: TOKEN,
    ADMIN_MFA_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
    ...extra,
  });
}

/** One admin request. A body makes it a POST, as in the panel. */
async function admin(env, path, body, session = '', token = TOKEN) {
  const response = await worker.fetch(new Request(`https://local.test${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${token}`, 'x-admin-session': session,
      'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.1',
    },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { status: response.status, body: await response.json() };
}

function totp(secret, now = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map((letter) => alphabet.indexOf(letter).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  const value = digest.readUInt32BE(digest[19] & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

/** A code that none of the three accepted windows would take. */
function wrongCode(secret) {
  const accepted = [-30000, 0, 30000].map((shift) => totp(secret, Date.now() + shift));
  return ['000000', '000001', '000002', '000003'].find((code) => !accepted.includes(code));
}

/** Enrols and signs in; answers the session token and the TOTP secret. */
async function signIn(env) {
  const setup = await admin(env, '/admin/mfa/setup', {});
  const code = totp(setup.body.secret);
  assert.equal((await admin(env, '/admin/mfa/confirm', { code })).status, 200);
  const session = await admin(env, '/admin/session', { actor: 'Lucas', code });
  assert.equal(session.status, 200);
  return { session: session.body.token, secret: setup.body.secret };
}

async function customer(env, columns = {}) {
  const who = await identity(randomUUID());
  await register(env, who);
  for (const [column, value] of Object.entries(columns)) {
    env.DB.exec(`UPDATE devices SET ${column} = ? WHERE device_id = ?`, value, who.deviceId);
  }
  return who;
}

const inDays = (days) => new Date(Date.now() + days * DAY).toISOString();

// --- Sign-in ---------------------------------------------------------------

test('a session opened before MFA is enrolled opens the enrolment and nothing else', async () => {
  const env = adminEnvironment();
  const early = await admin(env, '/admin/session', { actor: 'Lucas' });
  assert.equal(early.status, 200);
  assert.equal(early.body.mfa, false);

  for (const path of ['/admin/summary', '/admin/backup', '/admin/keys', '/admin/finance']) {
    const refused = await admin(env, path, undefined, early.body.token);
    assert.equal(refused.status, 403, path);
    assert.equal(refused.body.error, 'mfa_setup_required');
  }
  const alert = env.DB.row("SELECT severity FROM security_alerts WHERE kind = 'ADMIN_SESSION_WITHOUT_MFA'");
  assert.equal(alert?.severity, 'CRITICAL');

  // The owner is not locked out: the same token still enrols, and then everything opens.
  const { session } = await signIn(env);
  assert.equal((await admin(env, '/admin/summary', undefined, session)).status, 200);
  assert.equal(
    (await admin(env, '/admin/summary', undefined, early.body.token)).status, 401,
    'the early session must not become one that passed MFA',
  );
});

test('a wrong token is not told whether MFA is enrolled', async () => {
  const env = adminEnvironment();
  const refused = await admin(env, '/admin/summary', undefined, '', 'some-other-token');
  assert.equal(refused.status, 401);
  assert.equal(refused.body.error, 'unauthorized');
});

test('after enrolment the confirm endpoint does not check codes', async () => {
  const env = adminEnvironment();
  const { secret } = await signIn(env);
  for (const code of [totp(secret), wrongCode(secret)]) {
    const answer = await admin(env, '/admin/mfa/confirm', { code });
    assert.equal(answer.status, 409);
    assert.equal(answer.body.error, 'mfa_already_enabled');
  }
});

test('wrong codes during enrolment are recorded and raise the alert', async () => {
  const env = adminEnvironment();
  const setup = await admin(env, '/admin/mfa/setup', {});
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await admin(env, '/admin/mfa/confirm', { code: wrongCode(setup.body.secret) })).status, 401);
  }
  assert.ok(env.DB.row("SELECT id FROM security_alerts WHERE kind = 'REPEATED_ADMIN_LOGIN_FAILURES'"));
});

test('both places that check a code share one limit', async () => {
  const keys = [];
  const env = adminEnvironment({
    ADMIN_RATE_LIMITER: { limit: async ({ key }) => { keys.push(key); return { success: true }; } },
  });
  await admin(env, '/admin/session', { code: '000000' });
  await admin(env, '/admin/mfa/confirm', { code: '000000' });
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

test('signing out ends the session on the server', async () => {
  const env = adminEnvironment();
  const { session } = await signIn(env);
  // The session alone gives itself up: the panel may already have forgotten the token.
  const left = await admin(env, '/admin/logout', {}, session, '');
  assert.equal(left.status, 200);
  assert.equal((await admin(env, '/admin/summary', undefined, session)).status, 401);
});

// --- Finding customers -----------------------------------------------------

test('the search finds a customer by name, e-mail, order and note', async () => {
  const env = adminEnvironment();
  const { session } = await signIn(env);
  const who = await customer(env);
  await customer(env);
  const saved = await admin(env, '/admin/support', {
    device: who.deviceId, displayName: 'TV da sala', customerName: 'João Ávila',
    customerEmail: 'joao.avila.com.um.endereco.bem.comprido@exemplo-de-dominio.com.br',
    orderReference: 'PED-7781', supportNote: 'troca de televisão',
  }, session);
  assert.equal(saved.status, 200);

  for (const term of [
    'João', 'joão', 'JOÃO ÁVILA', 'PED-7781', 'ped-7781', 'tv da SALA', 'TELEVISÃO',
    'joao.avila.com.um.endereco.bem.comprido@exemplo-de-dominio.com.br', who.deviceId.toLowerCase(),
  ]) {
    const found = await admin(env, `/admin/search?q=${encodeURIComponent(term)}`, undefined, session);
    assert.deepEqual(found.body.devices.map((row) => row.device_id), [who.deviceId], term);
  }
  // A wildcard typed by hand is text, not a pattern that matches everyone.
  const none = await admin(env, '/admin/search?q=%25', undefined, session);
  assert.equal(none.body.devices.length, 0);
});

test('the list of devices about to expire is the figure that opens it', async () => {
  const env = adminEnvironment();
  const { session } = await signIn(env);
  const soon = await customer(env, { status: 'ACTIVE', expires_at: inDays(3) });
  await customer(env, { trial_ends_at: inDays(-200) });
  await customer(env, { status: 'ACTIVE', expires_at: inDays(90) });
  await customer(env, { status: 'REVOKED', expires_at: inDays(2) });

  const summary = await admin(env, '/admin/summary', undefined, session);
  const list = await admin(env, '/admin/list?status=EXPIRING&sort=expiring', undefined, session);
  assert.equal(summary.body.expiringSoon, 1);
  assert.equal(list.body.total, 1);
  assert.deepEqual(list.body.devices.map((row) => row.device_id), [soon.deviceId]);
});

test('a device released by hand says so, also after its time runs out', async () => {
  const env = adminEnvironment();
  const { session } = await signIn(env);
  const source = async (who) => (await admin(
    env, `/admin/device?device=${who.deviceId}`, undefined, session,
  )).body.device.source;

  const who = await customer(env);
  assert.equal(await source(who), 'TRIAL');
  await admin(env, '/admin/grant', { device: who.deviceId, days: 365, note: 'pagou em dinheiro' }, session);
  assert.equal(await source(who), 'MANUAL');
  env.DB.exec("UPDATE devices SET status = 'EXPIRED' WHERE device_id = ?", who.deviceId);
  assert.equal(await source(who), 'MANUAL');

  const payer = await customer(env);
  await pay(env, payer.deviceId, 'granted_payer');
  await admin(env, '/admin/grant', { device: payer.deviceId, days: 5, note: 'cortesia' }, session);
  assert.equal(await source(payer), 'STRIPE');
});

test('daily use does not push the purchase out of the history', async () => {
  const env = adminEnvironment();
  const { session } = await signIn(env);
  const who = await customer(env);
  await pay(env, who.deviceId, 'history');
  for (let day = 1; day <= 60; day += 1) {
    env.DB.exec(
      "INSERT INTO events (device_id, kind, created_at) VALUES (?, 'validated', ?)", who.deviceId, inDays(day),
    );
  }

  const details = await admin(env, `/admin/device?device=${who.deviceId}`, undefined, session);
  const kinds = details.body.events.map((event) => event.kind);
  assert.ok(kinds.includes('purchased'), 'the purchase explains why the device is active');
  assert.ok(!kinds.includes('validated'));
  const backup = await admin(env, '/admin/backup', undefined, session);
  assert.ok(backup.body.events.every((event) => event.kind !== 'validated'));
});

test('checking the licence again on the same day adds no event', async () => {
  const env = adminEnvironment();
  const who = await customer(env);
  for (let check = 0; check < 3; check += 1) {
    const answer = await worker.fetch(post('/v1/validate', await proofBody(who, 'validate')), env);
    assert.equal(answer.status, 200);
  }
  const validations = () => events(env, who.deviceId).filter((kind) => kind === 'validated').length;
  assert.equal(validations(), 1);

  env.DB.exec("UPDATE events SET created_at = ? WHERE kind = 'validated'", inDays(-1));
  await worker.fetch(post('/v1/validate', await proofBody(who, 'validate')), env);
  assert.equal(validations(), 2, 'one per day, not one for ever');
});

// --- Money, keys and support -----------------------------------------------

test('abandoned checkouts are counted apart from payments', async () => {
  const env = adminEnvironment();
  const { session } = await signIn(env);
  const who = await customer(env);
  await pay(env, who.deviceId, 'payer');
  await refund(env, 'payer');
  for (let index = 0; index < 210; index += 1) {
    env.DB.exec(
      `INSERT INTO payments (checkout_session_id, device_id, product_id, status, amount_minor, currency, created_at, updated_at)
       VALUES (?, ?, 'iptvburo-device-2y', 'PENDING', 990, 'eur', ?, ?)`,
      `cs_open_${index}`, who.deviceId, inDays(1), inDays(1),
    );
  }

  const finance = (await admin(env, '/admin/finance', undefined, session)).body;
  assert.equal(finance.monthly.reduce((sum, month) => sum + month.payments, 0), 1);
  assert.equal(finance.openCheckouts, 210);
  assert.notEqual(finance.stripe[0].status, 'PENDING', 'the real payment stays inside the limit');
});

test('unused keys stay in reach however many were made after them', async () => {
  const env = adminEnvironment();
  const { session } = await signIn(env);
  addKey(env, 'FREE-2222', 30);
  env.DB.exec("UPDATE redemption_keys SET created_at = ?", inDays(-300));
  for (let index = 0; index < 600; index += 1) {
    const code = `USED-${String(index).padStart(4, '0')}`;
    addKey(env, code, 30);
    env.DB.exec("UPDATE redemption_keys SET redeemed_by = 'X' WHERE key_code = ?", code);
  }

  const list = (await admin(env, '/admin/keys', undefined, session)).body;
  assert.equal(list.keys[0].key_code, 'FREE-2222');
  assert.equal(list.total, 601);
  assert.ok(list.keys.length < list.total, 'guard: the list is truncated, and says of how many');
});

test('a mistyped e-mail is refused and the saved details stay', async () => {
  const env = adminEnvironment();
  const { session } = await signIn(env);
  const who = await customer(env, {
    customer_email: 'maria@example.com', customer_name: 'Maria Souza',
  });

  const refused = await admin(env, '/admin/support', {
    device: who.deviceId, customerName: 'Outra', customerEmail: 'maria@x',
  }, session);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'bad_email');
  const row = env.DB.row('SELECT customer_email, customer_name FROM devices WHERE device_id = ?', who.deviceId);
  assert.equal(row.customer_email, 'maria@example.com');
  assert.equal(row.customer_name, 'Maria Souza');

  const cleared = await admin(env, '/admin/support', { device: who.deviceId, customerEmail: '  ' }, session);
  assert.equal(cleared.status, 200, 'an empty field still clears it');
});

// --- The page itself -------------------------------------------------------

/** The panel's script over a page that remembers what was written to each element. */
function panel(respond) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      const classes = new Set(id === 'panel' ? ['hidden'] : []);
      elements.set(id, {
        value: '', innerHTML: '', textContent: '', focus() {}, scrollIntoView() {},
        setAttribute() {}, removeAttribute() {},
        classList: {
          add: (name) => classes.add(name), remove: (name) => classes.delete(name),
          contains: (name) => classes.has(name),
        },
      });
    }
    return elements.get(id);
  };
  const stored = new Map();
  const requests = [];
  const alerts = [];
  const context = vm.createContext({
    document: { getElementById: element, addEventListener() {}, createElement: () => ({}) },
    sessionStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, value),
      removeItem: (key) => stored.delete(key),
    },
    fetch: async (path, options = {}) => {
      requests.push({ path, options });
      const [status, body] = respond(path);
      return { ok: status < 400, status, json: async () => body };
    },
    alert: (text) => alerts.push(text), confirm: () => true, prompt: () => '', console, setTimeout, Intl, URL,
  });
  vm.runInContext(/<script>([\s\S]*?)<\/script>/.exec(adminPage())[1], context);
  return { context, element, requests, alerts, stored };
}

test('the panel leads to the enrolment instead of saying the token is wrong', async () => {
  const page = panel((path) => {
    if (path === '/admin/session') return [200, { token: 'early', actor: 'Lucas', mfa: false }];
    if (path === '/admin/mfa/status') return [200, { enabled: false, available: true }];
    return [403, { error: 'mfa_setup_required' }];
  });
  page.element('token').value = 'x';
  await page.context.signIn();
  assert.match(page.element('enrol').innerHTML, /Iniciar configuração MFA/);
  assert.equal(page.element('loginError').textContent, '');
  assert.ok(page.element('panel').classList.contains('hidden'));
});

test('the panel names the missing secret when enrolment is impossible', async () => {
  const page = panel((path) => (path === '/admin/mfa/status'
    ? [200, { enabled: false, available: false }] : [403, { error: 'mfa_setup_required' }]));
  await page.context.verify();
  assert.match(page.element('enrol').innerHTML, /ADMIN_MFA_ENCRYPTION_KEY/);
});

test('leaving clears the page and gives up the session it had', async () => {
  const page = panel(() => { throw new Error('offline'); });
  vm.runInContext("token = 'x'; adminSession = 'live-session';", page.context);
  page.element('results').innerHTML = 'Maria Souza';
  page.context.signOut();
  const logout = page.requests.find((request) => request.path === '/admin/logout');
  assert.equal(logout?.options.headers['x-admin-session'], 'live-session');
  assert.equal(page.element('results').innerHTML, '');
  assert.equal(vm.runInContext('token + adminSession', page.context), '');
});

test('a grant that fails says why', async () => {
  const page = panel(() => [404, { error: 'not_registered' }]);
  page.element('grantDevice').value = 'AAAA-BBBB-CCCC';
  page.element('days').value = '30';
  await page.context.grant();
  assert.match(page.element('grantResult').innerHTML, /ainda não apareceu no servidor/);
});

test('a grant shows the date it ends on, which may be more than the days typed', async () => {
  const page = panel((path) => (path === '/admin/grant'
    ? [200, { ok: true, days: 7, expiresAt: '2028-01-02T00:00:00.000Z' }] : [200, { devices: [], total: 0 }]));
  page.element('grantDevice').value = 'AAAA-BBBB-CCCC';
  page.element('grantDays').value = '7';
  await page.context.grant();
  assert.match(page.element('grantResult').innerHTML, /Liberado por 7 dias\. Licença válida até .*2028/);
  assert.match(adminPage(), /bloqueado à mão, voltam também os dias que ele ainda tinha/);
});

test('a licence is transferred from the panel', async () => {
  const page = panel((path) => (path === '/admin/transfer'
    ? [200, { ok: true, expiresAt: '2028-01-02T00:00:00.000Z' }] : [200, { devices: [], total: 0 }]));
  page.element('transferFrom').value = 'aaaa-aaaa-aaaa';
  page.element('transferTo').value = 'BBBB-BBBB-BBBB';
  page.element('transferNote').value = 'reinstalou';
  await page.context.transfer();
  const sent = page.requests.find((request) => request.path === '/admin/transfer');
  assert.deepEqual(JSON.parse(sent.options.body), {
    from: 'AAAA-AAAA-AAAA', to: 'BBBB-BBBB-BBBB', note: 'reinstalou',
  });
  assert.match(page.element('transferResult').innerHTML, /Licença transferida/);
});

test('a mistyped e-mail is reported before anything is sent', async () => {
  const page = panel(() => [200, { ok: true }]);
  page.element('support-email-AAAA').value = 'maria@x';
  await page.context.saveSupport('AA-AA');
  assert.match(page.alerts[0] ?? '', /E-mail inválido/);
  assert.equal(page.requests.length, 0);
});

test('Macs have a name and old builds are flagged', () => {
  const { context } = panel(() => [200, {}]);
  assert.equal(context.platformLabel('MACOS'), 'macOS');
  assert.match(adminPage(), /<option value="MACOS">/);
  assert.equal(context.isOutdated({ platform: 'WINDOWS', app_version: '3.9.0' }), true);
  assert.equal(context.isOutdated({ platform: 'MACOS', app_version: '4.4.9' }), true);
  assert.equal(context.isOutdated({ platform: 'ANDROID', app_version: '4.6.1' }), false);
});

test('the filter keeps the list of devices about to expire when it is refreshed', () => {
  assert.match(adminPage(), /<option value="EXPIRING">/);
});

test('every alert and transfer event has a readable name', () => {
  const { context } = panel(() => [200, {}]);
  for (const kind of [
    'PAYMENT_NOT_APPLIED', 'PAYMENT_ON_ARCHIVED_DEVICE', 'DUPLICATE_PAYMENT', 'ADMIN_SESSION_WITHOUT_MFA',
  ]) {
    assert.notEqual(context.alertLabel(kind), kind);
  }
  for (const kind of [
    'transferred_in', 'transferred_out', 'google_play_refunded', 'google_play_cancelled',
    'google_play_not_applied',
  ]) assert.notEqual(context.eventLabel(kind), kind);
});
