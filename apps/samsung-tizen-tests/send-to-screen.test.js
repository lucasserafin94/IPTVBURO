/*
  Mandar um título da TV para o celular: um caminho só, e que funciona.

  A ficha tinha "Enviar à tela" ao lado de "Compartilhar". Ele publicava o
  título sob um código que nenhum aparelho sabia buscar: a página /parear só
  envia, e recusa um código que já tem conteúdo. O botão nunca abriu nada e
  saiu; o QR de compartilhar, ao lado, abre o título no celular.

  O que este teste guarda acima de tudo: o que sai da TV. Uma tela que exporta
  um título não pode exportar junto o endereço do provedor nem a senha.
*/
'use strict';

var fs = require('fs');
var path = require('path');
var JSDOM = require('jsdom').JSDOM;
var fakeIndexedDb = require('fake-indexeddb');

var APP_DIR = path.resolve(__dirname, '..', 'samsung-tizen');
var SCRIPT_FILES = (function () {
    var html = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
    var pattern = /<script src="([^"]+)"><\/script>/g;
    var files = [];
    var match = pattern.exec(html);
    while (match) {
        files.push(match[1]);
        match = pattern.exec(html);
    }
    return files;
}());

var passed = 0;
var failures = [];

function check(label, condition) {
    if (condition) { passed += 1; process.stdout.write('  ok    ' + label + '\n'); }
    else { failures.push(label); process.stdout.write('  FALHA ' + label + '\n'); }
}

function waitFor(predicate, timeoutMs) {
    var started = Date.now();
    return new Promise(function (resolve, reject) {
        function poll() {
            if (predicate()) { resolve(); return; }
            if (Date.now() - started > timeoutMs) { reject(new Error('timeout')); return; }
            setTimeout(poll, 10);
        }
        poll();
    });
}

/* Cada chamada ao Worker, para se conferir o que a TV mandou. */
var calls = [];

function loadApp() {
    var html = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
    var dom = new JSDOM(html, {
        runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://iptvburo.test/'
    });
    var window = dom.window;
    var secureData = {};
    window.indexedDB = new fakeIndexedDb.IDBFactory();
    window.localStorage.setItem('iptvburo.preferences.v1', JSON.stringify({
        language: 'pt-BR', languageSelected: true, acceptedLegal: true
    }));
    window.tizen = {
        keymanager: {
            getDataAliasList: function () {
                return Object.keys(secureData).map(function (name) { return { name: name }; });
            },
            saveData: function (name, value, password, success) { secureData[name] = value; success(); },
            getData: function (alias) {
                if (!secureData[alias.name]) { throw { name: 'NotFoundError' }; }
                return secureData[alias.name];
            },
            removeData: function (alias) { delete secureData[alias.name]; }
        },
        tvinputdevice: { registerKey: function () {} },
        application: { getCurrentApplication: function () { return { exit: function () {} }; } }
    };
    SCRIPT_FILES.forEach(function (file) {
        window.eval(fs.readFileSync(path.join(APP_DIR, file), 'utf8'));
    });
    /* O Worker, respondendo como responde de verdade. */
    window.BuroNetwork.json = function (options, success, failure) {
        var body = options.body ? JSON.parse(options.body) : null;
        calls.push({ url: options.url, body: body });
        if (String(options.url).indexOf('/v1/pair/start') >= 0) {
            window.setTimeout(function () {
                success({ code: '482913', kind: body.kind, expiresInSeconds: 300 });
            }, 0);
        } else if (String(options.url).indexOf('/v1/pair/submit') >= 0) {
            window.setTimeout(function () { success({ ok: true, kind: body.kind }); }, 0);
        } else if (failure) {
            window.setTimeout(function () { failure({ code: 'UNEXPECTED' }); }, 0);
        }
        return { abort: function () {} };
    };
    window.BuroApp.init();
    return window;
}

function activate(window, selector) {
    var element = window.document.querySelector(selector);
    if (!element) { throw new Error('elemento ausente: ' + selector); }
    window.BuroApp._activate(element);
}

async function reachShell(window) {
    await waitFor(function () {
        return Boolean(window.document.querySelector('[data-action="profile-form"]'));
    }, 8000);
    activate(window, '[data-action="profile-form"]');
    await waitFor(function () { return Boolean(window.document.querySelector('#profile-name')); }, 8000);
    window.document.getElementById('profile-name').value = 'Casa';
    activate(window, '[data-action="profile-save"]');
    await waitFor(function () { return Boolean(window.document.querySelector('.shell')); }, 8000);
}

/* A ficha de um filme aberta, com a fonte tendo credencial guardada. */
function openMovieDetails(window) {
    var source = { id: 's1', name: 'Fonte', type: 'XTREAM', channelCount: 1, createdAt: 1, updatedAt: null };
    var item = window.BuroDomain.createItem({
        sourceId: 's1', providerItemId: '9', name: 'Duna',
        categoryId: 'c1', contentType: 'MOVIE', year: 2021, rating: 8,
        logoUrl: 'https://image.tmdb.org/t/p/w342/duna.jpg',
        locator: { kind: 'xtream', contentType: 'MOVIE', providerItemId: '9' }
    });
    item.id = 'item-duna';
    window.BuroApp.state.sources = [source];
    window.BuroApp.state.activeSource = source;
    window.BuroApp.state.screen = 'SHELL';
    window.BuroApp.state.section = 'MOVIES';
    window.BuroApp.state.screenData = {
        kind: 'movie', parent: item,
        details: {
            title: 'Duna', plot: 'Paul Atreides chega a Arrakis.',
            releaseDate: '2021-10-21', duration: '2h 35min', genre: 'Ficção científica',
            country: 'Canadá', rating: 7.6, director: 'Denis Villeneuve'
        }
    };
    return new Promise(function (resolve, reject) {
        window.BuroStorage.secureSave('s1', {
            server: 'https://provider.test:8080', username: 'meuusuario', password: 'minhasenha'
        }, function () { window.BuroApp.render(); resolve(item); }, reject);
    });
}

async function run() {
    var window;
    var shared;

    process.stdout.write('A ficha do filme\n');
    window = loadApp();
    await reachShell(window);
    await openMovieDetails(window);
    /*
      A linha de fatos, na ordem do aplicativo do Windows.

      `XtreamWorkspace` monta `Lançamento <data> • duração • gênero • país •
      ★ nota`, e o país ficava só na seção de créditos da TV, que exige rolar.
      Quem decide se quer o filme lê esta linha, não a de baixo.
    */
    check('a linha de fatos traz lançamento, duração, gênero, país e nota',
        (function () {
            var line = (window.document.querySelector('.detail-facts') || {}).textContent || '';
            return line.indexOf('Lançamento') >= 0 && line.indexOf('2021-10-21') >= 0 &&
                line.indexOf('Ficção') >= 0 && line.indexOf('Canadá') >= 0 &&
                line.indexOf('★ 7.6') >= 0;
        }()));
    /* Dizer a mesma coisa duas vezes na mesma tela é ruído: o país saiu dos
       créditos quando subiu para a linha. */
    check('e o país não é repetido na seção de créditos',
        ((window.document.querySelector('.detail-credit-card') || {}).textContent || '')
            .indexOf('Canadá') < 0);

    check('a barra de ações não oferece um envio que ninguém recebe',
        !window.document.querySelector('[data-action="send-to-screen"]'));
    /* A ordem dos glifos acompanha o Android, com compartilhar por último. */
    check('compartilhar é o último glifo, ao alcance do D-pad',
        (function () {
            var glyphs = window.document.querySelectorAll('.detail-action-bar [data-action]');
            var last = glyphs[glyphs.length - 1];
            return last.getAttribute('data-action') === 'share' && last.classList.contains('focusable');
        }()));

    process.stdout.write('Compartilhar mostra o QR, e o que sai é só o título\n');
    calls.length = 0;
    activate(window, '[data-action="share"]');
    shared = JSON.stringify(window.BuroApp.state.screenData);
    check('a tela traz o QR do título', window.BuroApp.state.screen === 'SHARE' &&
        Boolean(window.document.querySelector('.share-page svg')));
    check('sem pedir código a servidor nenhum', calls.length === 0);
    check('o endereço do provedor não viaja', shared.indexOf('provider.test') < 0);
    check('usuário e senha não viajam',
        shared.indexOf('meuusuario') < 0 && shared.indexOf('minhasenha') < 0);
    check('nem o id interno do item, que só vale nesta TV', shared.indexOf('item-duna') < 0);
    check('o que viaja identifica o título pelo nome e pelo ano',
        shared.indexOf('Duna') > 0 && shared.indexOf('2021') > 0);
    window.close();

    process.stdout.write('\n');
    if (failures.length) {
        process.stdout.write('Falhas: ' + failures.length + '\n');
        failures.forEach(function (label) { process.stdout.write('  - ' + label + '\n'); });
        process.exitCode = 1;
        return;
    }
    process.stdout.write('Todos os ' + passed + ' testes passaram.\n');
}

run().then(function () {
    process.exit(process.exitCode || 0);
}).catch(function (error) {
    process.stdout.write('ERRO: ' + (error && error.stack ? error.stack : error) + '\n');
    process.exit(1);
});
