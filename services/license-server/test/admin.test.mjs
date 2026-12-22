/**
 * The admin panel's access control and key generation.
 *
 * What this protects is the ability to give the product away for free, so the token check gets more
 * attention than the features behind it.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { grantDevice, isAdmin } from '../src/admin.js';
import { adminPage } from '../src/admin-page.js';

/** A minimal stand-in for a Worker request: only the headers are read. */
function request(authorization) {
  return { headers: { get: (name) => (name === 'authorization' ? authorization : null) } };
}

const env = { ADMIN_TOKEN: 'a-long-random-admin-token-value' };

test('the correct token is accepted', () => {
  assert.equal(isAdmin(request(`Bearer ${env.ADMIN_TOKEN}`), env), true);
});

test('a wrong token is refused', () => {
  assert.equal(isAdmin(request('Bearer wrong-token-of-same-length!!'), env), false);
});

test('no token is refused', () => {
  assert.equal(isAdmin(request(null), env), false);
  assert.equal(isAdmin(request(''), env), false);
  assert.equal(isAdmin(request('Bearer '), env), false);
});

test('a token without the Bearer prefix is refused', () => {
  assert.equal(isAdmin(request(env.ADMIN_TOKEN), env), false);
});

/**
 * A prefix of the real token must not pass.
 *
 * This is what a character-at-a-time guess looks like, and the length check plus the constant-time
 * comparison are what stop it.
 */
test('a correct prefix is refused', () => {
  assert.equal(isAdmin(request('Bearer a-long-random'), env), false);
});

/**
 * With no token configured, nothing is admin.
 *
 * An unconfigured Worker must fail closed. Treating "no token set" as "no check needed" would leave
 * the panel open to anyone who found the URL — and that is exactly the state a fresh deployment is
 * in before the secret is set.
 */
test('an unconfigured server refuses everyone', () => {
  assert.equal(isAdmin(request('Bearer anything'), {}), false);
  assert.equal(isAdmin(request('Bearer anything'), { ADMIN_TOKEN: '' }), false);
});

test('the admin page carries no token of its own', () => {
  const page = adminPage();

  // The page is served to anyone who asks — it is a login box. It must therefore contain nothing
  // that would be useful to somebody who has not signed in.
  assert.ok(!page.includes(env.ADMIN_TOKEN));
  assert.ok(page.includes('Token de acesso'), 'it should ask for one');
});

test('the generated inline admin script is valid JavaScript', () => {
  const html = adminPage();
  const script = html.split('<script>')[1]?.split('</script>')[0];
  assert.ok(script, 'the page must contain its controller script');
  assert.doesNotThrow(() => new Script(script, { filename: 'admin-inline.js' }));
});

test('a stored admin session can verify after refresh', () => {
  const page = adminPage();
  assert.ok(
    page.indexOf('let lastStatus = 0') < page.indexOf('if (token) { verify(); }'),
    'request state must exist before automatic verification starts',
  );
});

test('the admin page escapes values from the database', () => {
  const page = adminPage();

  // Notes are free text typed by hand, and device ids come from the database. The panel builds its
  // table with string concatenation, so an escape function has to exist and be used.
  assert.ok(page.includes('function esc('), 'the panel must escape what it renders');
  assert.ok(page.includes('esc(device.note'), 'notes are free text and must be escaped');
  assert.ok(page.includes('esc(device.device_id)'), 'device ids must be escaped');
});

test('the token is kept in session storage, not a cookie', () => {
  const page = adminPage();

  // A cookie on this origin would be sent with every request to the customer-facing pages too,
  // which have no business seeing an admin credential.
  assert.ok(page.includes('sessionStorage'), 'expected sessionStorage');
  assert.ok(!page.includes('document.cookie'), 'the token must not live in a cookie');
});

test('the admin panel identifies hardware and separates support actions', () => {
  const page = adminPage();

  for (const field of ['manufacturer', 'model', 'os_version', 'app_version', 'last_seen_at', 'source', 'activation_country', 'last_country']) {
    assert.ok(page.includes(field), `the device card should render ${field}`);
  }
  assert.ok(page.includes('Detalhes e histórico'));
  assert.ok(page.includes('Bloquear'));
  assert.ok(page.includes('Apagar da lista'));
  assert.ok(page.includes('Restaurar na lista'));
  assert.ok(page.includes('País da ativação'));
  assert.ok(page.includes('Último país de uso'));
  assert.ok(page.includes('IP e localização exata não são armazenados'));
});

test('deleting a device is presented as audited archival rather than physical deletion', () => {
  const page = adminPage();

  assert.ok(page.includes("api('/admin/archive'"));
  assert.ok(page.includes('histórico será preservado'));
  assert.ok(page.includes('impedir novo teste gratuito'));
});

test('a manual grant extends a future expiry instead of shortening it', async () => {
  const writes = [];
  const futureExpiry = '2099-01-01T00:00:00.000Z';
  const database = {
    prepare(sql) {
      const statement = {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() { return { expires_at: futureExpiry }; },
        async run() { writes.push({ sql, args: this.args }); },
      };
      return statement;
    },
  };

  await grantDevice('FP86-XARB-9JZW', 30, 'support extension', { DB: database });

  const deviceWrite = writes.find(({ sql }) => sql.includes('INSERT INTO devices'));
  assert.ok(deviceWrite, 'the device must be updated');
  assert.equal(
    deviceWrite.args[4],
    new Date(Date.parse(futureExpiry) + 30 * 86400000).toISOString(),
    'the new days should start after the time already owned',
  );
});

test('a manual grant rejects unbounded durations', async () => {
  await assert.rejects(
    grantDevice('FP86-XARB-9JZW', 36500, 'not actually unlimited', { DB: {} }),
    /between 1 and 3650/,
  );
});

test('o painel lê os campos que provisioningStatus realmente devolve', () => {
  const page = adminPage();

  /*
    O painel lia `info.created_at` e `info.applied_at`, mas provisioningStatus
    devolve `createdAt` e `appliedAt`. Ler o nome errado dá `undefined`, e o
    formatador transforma `undefined` em "—", então a linha dizia "enviado —,
    aguardando o cliente" e parecia que a data não existia. Um defeito que só se
    vê olhando para a tela, o que é exatamente o que um teste deve substituir.
  */
  assert.ok(!page.includes('info.created_at'), 'snake_case não existe nesse objeto');
  assert.ok(!page.includes('info.applied_at'), 'snake_case não existe nesse objeto');
  assert.ok(page.includes('info.createdAt'), 'a data do envio tem de aparecer');
  assert.ok(page.includes('info.appliedAt'), 'a data da aplicação também');
});

test('a lista enviada pode ser removida mesmo depois de aplicada', () => {
  const page = adminPage();

  /*
    Quem vende precisa poder trocar a lista de um cliente por outra. Se o botão
    só aparecesse enquanto o envio está pendente, uma lista já aplicada ficaria
    presa: não haveria como remover nem como mandar outra por cima.
  */
  assert.ok(page.includes('clearProvisioningUi'), 'existe a ação de remover');
  const block = page.split('function provisioningBlock')[1].split('function provisioningStateLabel')[0];
  assert.ok(
    block.includes("(info ? ' <button"),
    'o botão aparece para qualquer registro, não só para o pendente',
  );
  assert.ok(
    !block.includes("info.state === 'PENDING' ? ' <button"),
    'condicionar ao pendente prenderia uma lista já aplicada',
  );
});

/*
  Todo campo que o painel lê tem de existir na página.

  "Nome da lista" foi acrescentado ao envio sem nunca ser desenhado: o leitor
  chamava getElementById num id que a marcação não produzia, e o envio inteiro
  morria em `.value` de null. Quem vende via um formulário sem o campo e um botão
  que não fazia nada.
*/
test('cada campo lido pelo painel existe no formulário', () => {
  const page = adminPage();

  const read = [...page.matchAll(/getElementById\('(prov-[a-z]+)-' \+ key\)/g)]
    .map((match) => match[1]);
  assert.ok(read.length >= 4, 'o envio de lista deixou de ler campos');

  for (const id of new Set(read)) {
    assert.ok(
      page.includes(`id="${id}-' + key + '"`),
      `o painel lê ${id} mas nunca desenha esse campo`,
    );
  }
});

test('the panel says when a sent list expired, and which versions never fetch one', () => {
  const page = adminPage();

  assert.ok(page.includes("if (state === 'EXPIRED') return '<span class=\"tag over\">EXPIROU, envie de novo</span>'"));
  assert.ok(page.includes('senha apagada depois de 30 dias sem o aparelho buscar'));
  assert.ok(page.includes('As versões do aplicativo depois da 4.5.0 não recebem listas enviadas por aqui.'));
});
