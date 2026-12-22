/*
  The connection test on screen: what it says about the playlist, and what it
  asks of the provider. The measuring runs against a real HTTP server on this
  machine, because what went wrong was how a long answer is read.
*/
'use strict';

var fs = require('fs');
var http = require('http');
var path = require('path');
var jsdom = require('jsdom');
var app = require('./app-harness.js');
var check = app.check;

var BLOCK = 64 * 1024;
var actions = [];
var slowTimer = null;
var server = http.createServer(function (request, response) {
    var action = (request.url.match(/action=([a-z_]+)/) || [])[1] || '';
    actions.push(action);
    if (!action) { response.end('{"user_info":{"auth":1}}'); return; }
    if (request.url.indexOf('/refused/') === 0) { response.writeHead(500); response.end(new Array(BLOCK).join('x')); return; }
    /* A list that takes longer than the test has. */
    response.write(new Array(BLOCK + 1).join('x'));
    slowTimer = setInterval(function () { response.write(new Array(BLOCK + 1).join('x')); }, 50);
    request.on('close', function () { clearInterval(slowTimer); });
});

function measuringWindow(base) {
    var dom = new jsdom.JSDOM('<!doctype html><html><body></body></html>', {
        runScripts: 'outside-only', url: base + '/', virtualConsole: new jsdom.VirtualConsole()
    });
    dom.window.eval(fs.readFileSync(path.join(app.APP_DIR, 'js', 'network.js'), 'utf8'));
    dom.window.eval(fs.readFileSync(path.join(app.APP_DIR, 'js', 'diagnostics.js'), 'utf8')
        .replace('var BUDGET_MS = 6000;', 'var BUDGET_MS = 700;'));
    return dom.window;
}

async function measuring() {
    var base;
    var window;
    var secret;
    await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port;
    window = measuringWindow(base);
    secret = { server: base, username: 'u', password: 'p' };
    function transfer(url) {
        return new Promise(function (resolve) { window.BuroDiagnostics.measureTransfer(url, resolve); });
    }
    app.section('A medição');
    var reading = await transfer(window.BuroDiagnostics.probeUrl(secret));
    check('uma lista que não acaba a tempo ainda dá a velocidade do que chegou',
        reading && reading.bytes >= 4 * BLOCK && reading.bytes % BLOCK === 0 && reading.milliseconds >= 600);
    check('uma recusa não vira velocidade', await transfer(base + '/refused/?action=get_vod_streams') === null);
    actions = [];
    var latency = await new Promise(function (resolve) {
        window.BuroDiagnostics.measureLatency(window.BuroDiagnostics.latencyUrl(secret), 3, resolve);
    });
    check('a latência não pede o catálogo', latency.samples.length === 3 && actions.join() === ',,');
    window.close();
    server.close();
    if (server.closeAllConnections) { server.closeAllConnections(); }
}

app.run(async function () {
    var window;
    var state;
    var status = null;
    await measuring();

    window = await app.open();
    state = window.BuroApp.state;
    window._latencyUrls = [];
    window.BuroXtream.loadItems = function () { return { abort: function () {} }; };
    window.BuroDiagnostics.measureTransfer = function (url, done) { window._transferUrl = url; done({ bytes: 10000000, milliseconds: 1000 }); };
    window.BuroDiagnostics.measureLatency = function (url, attempts, done) {
        window._latencyUrls.push(url);
        done({ samples: [20, 20, 20], attempted: 4 });
    };
    window.BuroDiagnostics.linkKind = function () { return 'wired'; };
    window.BuroCatalogueSync.progress = function () { return status; };
    async function diagnose() {
        state.screen = 'DIAGNOSTICS';
        state.screenData = { running: false, findings: null };
        window.BuroApp.render();
        app.activate(window, '[data-action="diagnostics-run"]');
        await app.until(function () { return state.screenData && state.screenData.findings; }, 6000);
        return state.screenData.findings;
    }
    function line(findings, id) { return findings.filter(function (finding) { return finding.id === id; })[0]; }
    function sync(value) { return { state: value, total: 2, completed: 1, itemCount: 0 }; }
    var text = function () { return window.document.getElementById('app').textContent; };

    app.section('A lista no diagnóstico');
    await app.seed(window, {
        sources: [app.source('casa'), app.source('portal', 'STALKER'), app.source('arquivo', 'REMOTE_M3U')],
        categories: [app.category('casa', 'filmes', 'Filmes', 'MOVIE'), app.category('portal', 'p1', 'Portal', 'MOVIE'),
            app.category('arquivo', 'a1', 'Filmes', 'MOVIE')],
        rows: ['1', '2', '3'].map(function (key) { return app.item(window, 'casa', 'filmes', 'MOVIE', key, 'Filme ' + key); })
            .concat([app.item(window, 'arquivo', 'a1', 'MOVIE', '9', 'Filme do arquivo')])
    });
    var sources = state.sources;
    await app.call(window, 'secureSave', ['casa', { server: 'https://example.test', username: 'u', password: 'p' }]);
    status = sync('COMPLETE');
    var findings = await diagnose();
    check('conta os títulos guardados desta lista, e só dela',
        line(findings, 'catalogue').severity === 'GOOD' && line(findings, 'catalogue').detail === '3');
    check('a latência usa o endereço sem catálogo', window._latencyUrls[0].indexOf('action=') === -1 &&
        window._transferUrl.indexOf('action=get_vod_streams') > 0);
    check('a perda diz de quantas tentativas', line(findings, 'loss').detail === '25% de 4');
    window.BuroI18n.setLanguage('en');
    check('também em inglês', line(await diagnose(), 'loss').detail === '25% of 4');
    window.BuroI18n.setLanguage('pt-BR');

    await app.call(window, 'removeByIndex', ['items', 'bySource', 'casa']);
    check('a lista que ainda está chegando não é um problema',
        (status = sync('RUNNING')) && !line(await diagnose(), 'catalogue') &&
        (status = sync('IDLE')) && !line(await diagnose(), 'catalogue'));
    status = sync('ERROR');
    check('a que falhou e está vazia é', line(await diagnose(), 'catalogue').advice === 'empty');
    window.BuroStorage.countByIndex = (function (original) {
        window._restoreCount = function () { window.BuroStorage.countByIndex = original; };
        return function (store, index, key, success, failure) { failure({ code: 'X' }); };
    }(window.BuroStorage.countByIndex));
    check('sem conseguir contar, não afirma nada', !line(await diagnose(), 'catalogue'));
    window._restoreCount();

    status = null;
    state.activeSource = sources[1];
    window._transferUrl = null;
    findings = await diagnose();
    check('um portal Stalker ainda não aberto não é "sem lista" nem vazio',
        !line(findings, 'catalogue') && window._transferUrl === null && text().indexOf('Sem lista') === -1);
    await app.call(window, 'put', ['items', app.item(window, 'arquivo', 'a1', 'MOVIE', '9', 'Filme do arquivo')]);
    state.activeSource = sources[2];
    findings = await diagnose();
    check('uma lista M3U mostra os seus títulos', line(findings, 'catalogue').detail === '1' && window._transferUrl === null);
    state.activeSource = null;
    check('só sem fonte nenhuma diz que não há lista', line(await diagnose(), 'catalogue').advice === 'signed-out');
    window.close();
});
