/**
 * Pairing a television with a phone.
 *
 * Exercises the real fetch handler against Node's in-memory SQLite, like the other Worker tests:
 * no Cloudflare account, no network. What is being checked is mostly what must *not* happen — a
 * payload delivered twice, a code guessed cheaply, a secret readable from the database.
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../src/index.js';
import { PAIRING_INTERNALS } from '../src/pairing.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

class LocalD1Statement {
  constructor(database, sql) {
    this.statement = database.prepare(sql);
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  first() {
    return this.statement.get(...this.values) ?? null;
  }

  all() {
    return { results: this.statement.all(...this.values) };
  }

  run() {
    const result = this.statement.run(...this.values);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

class LocalD1 {
  constructor() {
    this.database = new DatabaseSync(':memory:');
    this.database.exec(SCHEMA);
  }

  prepare(sql) {
    return new LocalD1Statement(this.database, sql);
  }

  close() {
    this.database.close();
  }
}

function createEnv() {
  return { DB: new LocalD1() };
}

function post(path, body) {
  return new Request(`https://iptvburo.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function startPairing(env, kind = 'tmdb_key') {
  const response = await worker.fetch(post('/v1/pair/start', { kind }), env);
  assert.equal(response.status, 200);
  return await response.json();
}

test('a television is given a six digit code it can read out loud', async () => {
  const env = createEnv();
  const started = await startPairing(env);
  assert.match(started.code, /^[0-9]{6}$/);
  assert.equal(started.kind, 'tmdb_key');
  assert.equal(started.expiresInSeconds, PAIRING_INTERNALS.TTL_SECONDS);
  env.DB.close();
});

test('a kind the app does not offer is refused before a row exists', async () => {
  const env = createEnv();
  const response = await worker.fetch(post('/v1/pair/start', { kind: 'arbitrary' }), env);
  assert.equal(response.status, 400);
  const rows = env.DB.prepare('SELECT COUNT(*) AS total FROM pairing_requests').bind().first();
  assert.equal(rows.total, 0);
  env.DB.close();
});

test('the phone sends a key and the television collects it once', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);

  const submitted = await worker.fetch(
    post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'synthetic-tmdb-key' }),
    env,
  );
  assert.equal(submitted.status, 200);

  const claimed = await worker.fetch(post('/v1/pair/claim', { code }), env);
  assert.equal(claimed.status, 200);
  const body = await claimed.json();
  assert.equal(body.status, 'ready');
  assert.equal(body.kind, 'tmdb_key');
  assert.equal(body.payload, 'synthetic-tmdb-key');

  // Delivered once. A second reader must find nothing, not the same secret again.
  const again = await worker.fetch(post('/v1/pair/claim', { code }), env);
  assert.equal(again.status, 404);
  env.DB.close();
});

test('the row is gone the moment it is delivered', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  await worker.fetch(post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'k' }), env);
  await worker.fetch(post('/v1/pair/claim', { code }), env);
  const rows = env.DB.prepare('SELECT COUNT(*) AS total FROM pairing_requests').bind().first();
  assert.equal(rows.total, 0);
  env.DB.close();
});

test('polling before the phone has sent anything is not an error', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  const response = await worker.fetch(post('/v1/pair/claim', { code }), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, 'pending');
  env.DB.close();
});

test('neither the code nor the payload is readable from the database', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  const secret = 'eyJhbGciOiJIUzI1NiJ9.synthetic.token';
  await worker.fetch(post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: secret }), env);

  const row = env.DB.prepare('SELECT * FROM pairing_requests').bind().first();
  const dump = JSON.stringify(row);
  assert.equal(dump.includes(secret), false, 'the payload must not be stored in the clear');
  assert.equal(dump.includes(code), false, 'the code is the key material and must not be stored');
  assert.equal(row.code.length > 6, true, 'the lookup key is a hash, not the code');
  env.DB.close();
});

test('a wrong code cannot read a payload waiting for a different one', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  await worker.fetch(post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'secret' }), env);

  const wrong = String((Number(code) + 1) % 1000000).padStart(6, '0');
  const response = await worker.fetch(post('/v1/pair/claim', { code: wrong }), env);
  assert.equal(response.status, 404);

  // And the real code still works: a failed guess must not consume the payload.
  const claimed = await worker.fetch(post('/v1/pair/claim', { code }), env);
  assert.equal((await claimed.json()).payload, 'secret');
  env.DB.close();
});

test('a second phone cannot overwrite a payload already waiting', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  await worker.fetch(post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'first' }), env);
  const second = await worker.fetch(
    post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'second' }),
    env,
  );
  assert.equal(second.status, 409);

  const claimed = await worker.fetch(post('/v1/pair/claim', { code }), env);
  assert.equal((await claimed.json()).payload, 'first');
  env.DB.close();
});

test('a television waiting for a key is not handed a title to play', async () => {
  const env = createEnv();
  const { code } = await startPairing(env, 'tmdb_key');
  const response = await worker.fetch(
    post('/v1/pair/submit', { code, kind: 'open_title', payload: 'movie:42' }),
    env,
  );
  assert.equal(response.status, 409);

  // Counted as an attempt, because probing somebody else's code looks exactly like this.
  const row = env.DB.prepare('SELECT attempts FROM pairing_requests').bind().first();
  assert.equal(row.attempts, 1);
  env.DB.close();
});

test('guessing runs out of attempts long before the code space does', async () => {
  const env = createEnv();
  const { code } = await startPairing(env, 'tmdb_key');
  for (let attempt = 0; attempt < PAIRING_INTERNALS.MAX_ATTEMPTS; attempt += 1) {
    await worker.fetch(post('/v1/pair/submit', { code, kind: 'open_title', payload: 'x' }), env);
  }
  const response = await worker.fetch(
    post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'real' }),
    env,
  );
  assert.equal(response.status, 429);
  env.DB.close();
});

test('an expired code is refused and swept away', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  env.DB
    .prepare('UPDATE pairing_requests SET expires_at = ?1')
    .bind(new Date(Date.now() - 1000).toISOString())
    .run();

  const response = await worker.fetch(
    post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'late' }),
    env,
  );
  assert.equal(response.status, 404);
  const rows = env.DB.prepare('SELECT COUNT(*) AS total FROM pairing_requests').bind().first();
  assert.equal(rows.total, 0, 'expired rows do not accumulate');
  env.DB.close();
});

test('a payload larger than any real credential is refused', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  const response = await worker.fetch(
    post('/v1/pair/submit', {
      code,
      kind: 'tmdb_key',
      payload: 'x'.repeat(PAIRING_INTERNALS.MAX_PAYLOAD_LENGTH + 1),
    }),
    env,
  );
  assert.equal(response.status, 400);
  env.DB.close();
});

test('a malformed code never reaches the database', async () => {
  const env = createEnv();
  for (const code of ['', '12345', '1234567', 'abcdef', "1' OR '1'='1"]) {
    const response = await worker.fetch(
      post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'x' }),
      env,
    );
    assert.equal(response.status, 400, `refused: ${code}`);
  }
  env.DB.close();
});

test('the v4 token that motivated this fits through intact', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  // The shape of a TMDb v4 read token: three base64url segments, 239 characters in practice.
  const token = `${'e'.repeat(20)}.${'y'.repeat(180)}.${'s'.repeat(37)}`;
  assert.equal(token.length, 239);

  await worker.fetch(post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: token }), env);
  const claimed = await worker.fetch(post('/v1/pair/claim', { code }), env);
  assert.equal((await claimed.json()).payload, token);
  env.DB.close();
});

test('two televisions polling the same code do not both walk away with it', async () => {
  const env = createEnv();
  const { code } = await startPairing(env);
  await worker.fetch(post('/v1/pair/submit', { code, kind: 'tmdb_key', payload: 'once' }), env);

  const [first, second] = await Promise.all([
    worker.fetch(post('/v1/pair/claim', { code }), env),
    worker.fetch(post('/v1/pair/claim', { code }), env),
  ]);
  const bodies = [await first.json(), await second.json()];
  const delivered = bodies.filter((body) => body.status === 'ready');
  assert.equal(delivered.length, 1, 'exactly one reader receives the payload');
  env.DB.close();
});

function form(path, fields) {
  return new Request(`https://iptvburo.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

test('the phone page sends a key through the same checks as the endpoint', async () => {
  const env = createEnv();
  const { code } = await startPairing(env, 'tmdb_key');

  const response = await worker.fetch(
    form('/parear', { lang: 'pt', code, value: 'chave-sintetica' }),
    env,
  );
  assert.equal(response.status, 200);

  const claimed = await worker.fetch(post('/v1/pair/claim', { code }), env);
  assert.equal((await claimed.json()).payload, 'chave-sintetica');
  env.DB.close();
});

test('the phone page does not have to know which key the television asked for', async () => {
  const env = createEnv();
  // The television is waiting for a critics key; the person just pastes "the key".
  const { code } = await startPairing(env, 'critics_key');
  const response = await worker.fetch(form('/parear', { lang: 'pt', code, value: 'omdb' }), env);
  assert.equal(response.status, 200);

  const row = env.DB.prepare('SELECT attempts FROM pairing_requests').bind().first();
  assert.equal(row.attempts, 0, 'a phone that cannot know the kind is not charged an attempt');
  env.DB.close();
});

test('the phone page says which thing went wrong, in the visitor language', async () => {
  const env = createEnv();
  const badCode = await worker.fetch(form('/parear', { lang: 'pt', code: '12', value: 'x' }), env);
  assert.equal(badCode.status, 400);
  assert.match(await badCode.text(), /seis d/i);

  const unknown = await worker.fetch(
    form('/parear', { lang: 'en', code: '000001', value: 'x' }),
    env,
  );
  assert.equal(unknown.status, 400);
  assert.match(await unknown.text(), /not found or expired/i);
  env.DB.close();
});

test('the phone page is a plain form that works without scripting', async () => {
  const env = createEnv();
  const response = await worker.fetch(new Request('https://iptvburo.test/parear'), env);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /<form method="POST" action="\/parear"/);
  assert.match(body, /inputmode="numeric"/);
  assert.equal(body.includes('<script'), false, 'nothing here should need JavaScript');
  env.DB.close();
});

test('the open-title QR explains that the phone is sending a title link, not an API key', async () => {
  const env = createEnv();
  const response = await worker.fetch(
    new Request('https://iptvburo.test/parear?code=246810&kind=open_title&lang=en'),
    env,
  );
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /title link/i);
  assert.doesNotMatch(body, /TMDb or OMDb key/i);
  assert.match(body, /name="kind" value="open_title"/);
  assert.equal(body.includes('<script'), false, 'title pairing remains a no-script form');
  env.DB.close();
});

test('codes are drawn without the bias a modulo would introduce', async () => {
  // Not a statistical test: rejection sampling is the thing being asserted, and what is checkable
  // cheaply is that the generator spans the range and does not repeat itself trivially.
  const seen = new Set();
  for (let draw = 0; draw < 500; draw += 1) {
    const code = PAIRING_INTERNALS.generateCode();
    assert.match(code, /^[0-9]{6}$/);
    seen.add(code);
  }
  assert.equal(seen.size > 450, true, 'draws are not collapsing onto a few values');
});

test('the payload key comes from the code, so the wrong code decrypts nothing', async () => {
  const encrypted = await PAIRING_INTERNALS.encryptPayload('123456', 'secret');
  const right = await PAIRING_INTERNALS.decryptPayload('123456', encrypted.payload, encrypted.nonce);
  const wrong = await PAIRING_INTERNALS.decryptPayload('654321', encrypted.payload, encrypted.nonce);
  assert.equal(right, 'secret');
  assert.equal(wrong, null);
});

test('each row gets its own nonce', async () => {
  const first = await PAIRING_INTERNALS.encryptPayload('123456', 'secret');
  const second = await PAIRING_INTERNALS.encryptPayload('123456', 'secret');
  assert.notEqual(first.nonce, second.nonce, 'a reused nonce with a related key is the failure');
  assert.notEqual(first.payload, second.payload);
});

test('addresses of one IPv6 /64 are counted as one guesser', async () => {
  const env = createEnv();
  const bucketFor = async (address) => {
    let seen;
    const limited = { ...env, REGISTRATION_RATE_LIMITER: { limit: async ({ key }) => { seen = key; return { success: false }; } } };
    const request = form('/pair', { lang: 'pt', code: '123456', value: 'chave-sintetica' });
    request.headers.set('cf-connecting-ip', address);
    assert.equal((await worker.fetch(request, limited)).status, 429);
    return seen;
  };
  const home = await bucketFor('2001:db8:0:12::1');
  assert.equal(await bucketFor('2001:db8:0:12:ffff:1:2:3'), home);
  assert.equal(await bucketFor('2001:0DB8:0000:0012::abcd'), home, 'the same network written out');
  assert.equal(await bucketFor('2001:db8::12:0:0:0:9'), home, 'the same network shortened elsewhere');
  assert.notEqual(await bucketFor('2001:db8:0:13::1'), home);
  assert.notEqual(await bucketFor('192.0.2.10'), await bucketFor('192.0.2.11'));
  assert.equal(await bucketFor('::ffff:192.0.2.10'), await bucketFor('192.0.2.10'));
  env.DB.close();
});

test('the web form is rate limited like the app, in one shared bucket', async () => {
  const env = createEnv();
  const keys = [];
  env.REGISTRATION_RATE_LIMITER = {
    limit: async ({ key }) => {
      keys.push(key);
      return { success: false };
    },
  };
  const { code } = await startPairing({ ...env, REGISTRATION_RATE_LIMITER: undefined }, 'tmdb_key');

  /*
    Sem limite, o formulário deixava varrer os um milhão de códigos de um
    endereço só. E contando /pair, /parear e /v1/pair/submit em separado, quem
    alternasse entre eles teria o triplo de tentativas.
  */
  for (const path of ['/pair', '/parear']) {
    const request = form(path, { lang: 'pt', code, value: 'chave-sintetica' });
    request.headers.set('cf-connecting-ip', '192.0.2.10');
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 429, path);
  }
  assert.equal(new Set(keys).size, 1, 'one bucket for every way of guessing a code');

  // Opening the page is not a guess.
  const page = await worker.fetch(new Request('https://iptvburo.test/parear'), env);
  assert.equal(page.status, 200);
  env.DB.close();
});

test('an oversized body is dropped without being read whole', async () => {
  const env = createEnv();
  for (const path of ['/v1/pair/start', '/v1/pair/submit', '/v1/pair/claim']) {
    let read = 0;
    const chunk = new TextEncoder().encode(' '.repeat(4096));
    // No declared length, as a chunked upload arrives.
    const body = new ReadableStream({
      pull(controller) {
        read += chunk.byteLength;
        if (read > 1024 * 1024) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const response = await worker.fetch(new Request(`https://iptvburo.test${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half',
    }), env);
    assert.equal(response.status, 400, path);
    assert.equal((await response.json()).error, 'malformed_body');
    assert.ok(read < 64 * 1024, `${path} read ${read} bytes`);
  }
});

test('the longest payload still fits, also when every character is escaped', async () => {
  const env = createEnv();
  const started = await (await worker.fetch(post('/v1/pair/start', { kind: 'tmdb_key' }), env)).json();
  const escaped = '\\u0041'.repeat(1024);
  const response = await worker.fetch(new Request('https://iptvburo.test/v1/pair/submit', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: `{"code":"${started.code}","payload":"${escaped}"}`,
  }), env);
  assert.equal(response.status, 200);
});
