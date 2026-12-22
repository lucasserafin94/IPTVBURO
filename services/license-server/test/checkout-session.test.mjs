/** What is sent to Stripe when the buy button is pressed. */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import worker from '../src/index.js';
import { environment, form, identity, register } from './support/local.mjs';

/** Presses the buy button and returns the request Stripe would have received. */
async function press(env, who, language, country = 'DE') {
  const original = globalThis.fetch;
  let sent = null;
  globalThis.fetch = async (url, options) => {
    sent = { key: options.headers['idempotency-key'], body: new URLSearchParams(options.body.toString()) };
    return Response.json({ id: `cs_${randomUUID()}`, url: 'https://checkout.stripe.test/session' });
  };
  try {
    const request = form('/checkout', { device: who.deviceId, lang: language });
    Object.defineProperty(request, 'cf', { value: { country } });
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 303);
  } finally {
    globalThis.fetch = original;
  }
  return sent;
}

async function shop() {
  const env = environment({ STRIPE_SECRET_KEY: 'local-fixture' });
  const who = await identity(randomUUID());
  await register(env, who);
  return { env, who };
}

/**
 * Stripe refuses a key it has already seen with a different request, and the customer then reads
 * "could not open payment". A double click must still make one session.
 */
test('the idempotency key changes with the request and only with it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T10:00:01.000Z') });
  const { env, who } = await shop();
  const first = await press(env, who, 'pt');
  assert.equal((await press(env, who, 'pt')).key, first.key, 'a double click is one purchase');
  assert.notEqual((await press(env, who, 'es')).key, first.key, 'another language');
  assert.notEqual((await press(env, who, 'pt', 'BR')).key, first.key, 'another currency');
});

test('a Spanish customer pays on a Spanish page', async () => {
  const { env, who } = await shop();
  const { body } = await press(env, who, 'es');
  assert.equal(body.get('locale'), 'es');
  assert.match(body.get('line_items[0][price_data][product_data][name]'), /2 años/);
  assert.match(body.get('success_url'), /lang=es/);
});
