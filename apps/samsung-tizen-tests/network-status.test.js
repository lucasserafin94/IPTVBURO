/*
  O que BuroNetwork diz quando o servidor não responde 200.

  Contra um servidor HTTP de verdade em 127.0.0.1 e o XMLHttpRequest do jsdom, e
  não um XHR falso: o defeito que este arquivo guarda estava na ordem real dos
  eventos — readyState 4 chega antes de onerror e ontimeout — e um falso que só
  responde 200 nunca o mostraria.
*/
'use strict';

var fs = require('fs');
var http = require('http');
var path = require('path');
var jsdom = require('jsdom');

var APP_DIR = path.resolve(__dirname, '..', 'samsung-tizen');
var passed = 0;
var failures = [];

function check(label, condition, detail) {
    if (condition) { passed += 1; process.stdout.write('  ok    ' + label + '\n'); }
    else { failures.push(label); process.stdout.write('  FALHA ' + label + ' — ' + JSON.stringify(detail) + '\n'); }
}

var server = http.createServer(function (request, response) {
    var status = Number(request.url.slice(1));
    if (request.url === '/reset') { request.socket.destroy(); return; }
    if (request.url === '/slow') { return; }
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(status === 204 ? undefined : '{"error":"not_registered"}');
});

async function run() {
    await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
    var base = 'http://127.0.0.1:' + server.address().port;
    var dom = new jsdom.JSDOM('<!doctype html><html><body></body></html>', {
        runScripts: 'outside-only', url: base + '/',
        /* Calado: a conexão derrubada é esperada e o jsdom a imprimiria. */
        virtualConsole: new jsdom.VirtualConsole()
    });
    var window = dom.window;
    window.eval(fs.readFileSync(path.join(APP_DIR, 'js', 'network.js'), 'utf8'));

    function get(route, timeoutMs) {
        return new Promise(function (resolve) {
            window.BuroNetwork.json({ url: base + route, timeoutMs: timeoutMs || 4000 },
                function (value) { resolve({ ok: true, value: value }); },
                function (error) { resolve({ ok: false, code: error.code, status: error.status }); });
        });
    }
    async function refuses(label, route, code, status, timeoutMs) {
        var result = await get(route, timeoutMs);
        check(label, !result.ok && result.code === code && result.status === status, result);
    }

    process.stdout.write('Estados HTTP\n');
    var fine = await get('/200');
    check('200 continua sendo sucesso', fine.ok && fine.value.error === 'not_registered', fine);
    await refuses('404 com corpo JSON é falha e leva o status', '/404', 'HTTP_ERROR', 404);
    await refuses('401 é credencial recusada', '/401', 'AUTH_REJECTED', 401);
    await refuses('403 é credencial recusada', '/403', 'AUTH_REJECTED', 403);
    await refuses('503 é erro do servidor, não lista malformada', '/503', 'HTTP_ERROR', 503);
    await refuses('204 chega com o próprio status', '/204', 'MALFORMED_JSON', 204);

    process.stdout.write('Sem resposta\n');
    await refuses('conexão derrubada é falha de rede', '/reset', 'NETWORK_ERROR', 0);
    await refuses('demora é tempo esgotado', '/slow', 'NETWORK_TIMEOUT', 0, 150);

    window.close();
    server.close();
    if (server.closeAllConnections) { server.closeAllConnections(); }
    if (failures.length) {
        process.stdout.write('\n' + failures.length + ' falha(s); ' + passed + ' passaram\n');
        process.exitCode = 1;
        return;
    }
    process.stdout.write('\nTodos os ' + passed + ' testes passaram.\n');
}

run().catch(function (error) {
    process.stderr.write('Falha na suíte: ' + error.stack + '\n');
    process.exit(1);
});
