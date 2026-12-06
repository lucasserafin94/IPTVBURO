/*
  A identidade de um título M3U sem tvg-id.

  Ela já foi a posição na lista: um filme novo no topo mudava a de todos os
  seguintes, e a atualização apagava favoritos e progresso. Agora é o título
  dentro do grupo. Estes testes guardam as duas metades: a identidade nova não
  depende da posição, e o que foi gravado com a antiga chega inteiro à nova.
*/
'use strict';

var fs = require('fs');
var path = require('path');
var JSDOM = require('jsdom').JSDOM;
var fakeIndexedDb = require('fake-indexeddb');

var APP_DIR = path.resolve(__dirname, '..', 'samsung-tizen');
/* A ordem vem do index.html, para a suíte não quebrar quando um módulo novo
   entra no app. Ver platform-failures.test.js. */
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

function call(window, method, args) {
    return new Promise(function (resolve, reject) {
        method.apply(window.BuroStorage, args.concat([resolve, reject]));
    });
}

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
    window.BuroApp.init();
    return window;
}


/* A linha exatamente como a versão anterior a gravava. */
function legacyRow(window, sourceId, index, type, group, name) {
    return window.BuroDomain.createItem({
        id: window.BuroDomain.id('item', sourceId + ':' + index + ':' + name),
        sourceId: sourceId, providerItemId: String(index), name: name, contentType: type,
        categoryId: window.BuroDomain.id('category', sourceId + ':' + type + ':' + group),
        sortOrder: index, addedAt: 1000 + index,
        locator: { kind: 'm3u-index', entryIndex: index, extension: 'mp4', tvgId: null }
    });
}

function film(title, group) {
    return '#EXTINF:-1 group-title="' + (group || 'Filmes') + '",' + title +
        '\nhttps://public.test/movie/' + encodeURIComponent(title) + '.mp4';
}

function playlist(entries) { return ['#EXTM3U'].concat(entries).join('\n'); }

async function run() {
    var window = loadApp();
    var domain = window.BuroDomain;
    var storage = window.BuroStorage;
    var state = window.BuroApp.state;
    await waitFor(function () { return state.ready; }, 4000);

    function names(text) {
        return window.BuroM3u.metadata(window.BuroM3u.parse(text, 'source-parse')).map(function (row) { return row.name; });
    }
    function ids(text) {
        var found = {};
        window.BuroM3u.metadata(window.BuroM3u.parse(text, 'source-parse')).forEach(function (row) { found[row.name] = row.id; });
        return found;
    }

    process.stdout.write('Título com vírgula\n');
    check('o título inteiro sobrevive às próprias vírgulas',
        names(playlist([film('Eu, Robô'), film('O Bom, o Mau e o Feio, 1966')])).join('|') ===
            'Eu, Robô|O Bom, o Mau e o Feio, 1966');
    check('vírgula dentro de aspas não é o separador',
        names('#EXTM3U\n#EXTINF:-1 tvg-name="A, B" group-title=\'C, D\',Canal\nhttps://public.test/a').join() === 'Canal');
    check('aspas que nunca fecham não engolem o título',
        names('#EXTM3U\n#EXTINF:-1 tvg-name="A,Canal\nhttps://public.test/a').join() === 'Canal');
    check('sem título, vale o tvg-name inteiro',
        names('#EXTM3U\n#EXTINF:-1 tvg-name="A, B"\nhttps://public.test/a').join() === 'A, B');

    process.stdout.write('Posição não é identidade\n');
    var before = ids(playlist([film('Um'), film('Dois')]));
    var after = ids(playlist([film('Novo'), film('Um'), film('Dois')]));
    check('um filme novo no topo não muda o id dos seguintes',
        before.Um === after.Um && before.Dois === after.Dois && after.Novo !== before.Um);
    var twins = window.BuroM3u.metadata(window.BuroM3u.parse(playlist([film('Igual'), film('Igual')]), 'source-parse'));
    check('duas cópias do mesmo título continuam sendo duas linhas', twins[0].id !== twins[1].id);

    process.stdout.write('Primeira atualização depois da versão anterior\n');
    var source = { id: 'source-legacy', name: 'Lista', type: 'REMOTE_M3U', channelCount: 6, createdAt: 1, updatedAt: null };
    var rows = [
        legacyRow(window, source.id, 0, 'MOVIE', 'Filmes', 'Alfa'),
        legacyRow(window, source.id, 1, 'MOVIE', 'Filmes', 'Robô'),
        legacyRow(window, source.id, 2, 'MOVIE', 'Filmes', 'Beta'),
        legacyRow(window, source.id, 3, 'MOVIE', 'Filmes', 'Parte 2'),
        legacyRow(window, source.id, 4, 'MOVIE', 'Filmes', 'Gama'),
        legacyRow(window, source.id, 5, 'MOVIE', 'Filmes', 'Saiu da lista')
    ];
    var category = { id: rows[0].categoryId, sourceId: source.id, providerCategoryId: rows[0].categoryId,
        name: 'Filmes', contentType: 'MOVIE', sortOrder: 0 };
    var profiles = ['ana', 'rui'].map(function (id) {
        return { id: id, name: id, avatarKey: 'gold', isKids: false, sourceId: source.id, createdAt: 1 };
    });
    function favorite(profileId, row) {
        return { id: domain.id('favorite', profileId + ':' + row.id), profileId: profileId, itemId: row.id, createdAt: 5 };
    }
    function progress(profileId, row, positionMs) {
        return { id: domain.id('progress', profileId + ':' + row.id), profileId: profileId, itemId: row.id,
            positionMs: positionMs, durationMs: 120000, completed: false, updatedAt: 7 };
    }
    var favorites = [favorite('ana', rows[0]), favorite('ana', rows[1]), favorite('rui', rows[3]), favorite('ana', rows[5])];
    var progresses = [progress('ana', rows[1], 41000), progress('rui', rows[4], 42000)];
    var reminders = [
        domain.createReminder({ profileId: 'ana', item: rows[1] }),
        /* Outra fonte com a mesma posição: a identidade coincide, o título não. */
        domain.createReminder({ profileId: 'ana', title: 'De outra lista', identity: 'movie:2', contentType: 'MOVIE' })
    ];
    await call(window, storage.put, ['sources', source]);
    await call(window, storage.put, ['categories', category]);
    await call(window, storage.putBatch, ['items', rows]);
    await call(window, storage.putBatch, ['favorites', favorites]);
    await call(window, storage.putBatch, ['progress', progresses]);
    await call(window, storage.putBatch, ['reminders', reminders]);
    await call(window, storage.secureSave, [source.id, { url: 'https://public.test/list.m3u' }]);
    state.sources = [source]; state.categories = [category]; state.items = rows.slice();
    state.favorites = favorites.slice(); state.progress = progresses.slice(); state.reminders = reminders.slice();
    state.profiles = profiles; state.activeProfile = profiles[0]; state.activeSource = source;
    state.screen = 'SHELL'; state.section = 'HOME'; state.screenData = null;

    var served;
    window.BuroNetwork.text = function (options, success) { window.setTimeout(function () { success(served); }, 1); };
    async function refresh(text) {
        var button;
        served = text;
        state.screen = 'SHELL'; state.section = 'HOME'; state.screenData = null;
        state.activeSource = state.sources[0];
        window.BuroApp.render();
        button = window.document.querySelector('[data-action="active-source-refresh"]');
        var stamp = state.sources[0];
        window.BuroApp._activate(button);
        await waitFor(function () { return state.sources[0] !== stamp; }, 4000);
    }
    function idOf(name) {
        return state.items.filter(function (row) { return row.sourceId === source.id && row.name === name; })[0].id;
    }

    /* "Harry, Parte 2" era "Parte 2"; entra outro filme que também seria. */
    var grown = [film('Novo no topo'), film('Alfa'), film('Outro, Parte 2'), film('Eu, Robô'), film('Beta'),
        film('Harry, Parte 2'), film('Gama')];
    served = playlist(grown);
    var opened = [];
    window.webapis = { avplay: {
        getState: function () { return 'READY'; }, open: function (url) { opened.push(url); }, setListener: function () {},
        setDisplayRect: function () {}, stop: function () {}, close: function () {},
        prepareAsync: function (ok) { ok(); }, play: function () {}, getDuration: function () { return 120000; }
    } };
    var play = window.document.createElement('button');
    play.setAttribute('data-action', 'play');
    play.setAttribute('data-id', rows[2].id);
    window.BuroApp._activate(play);
    await waitFor(function () { return opened.length > 0; }, 4000);
    check('antes de atualizar, a linha antiga ainda toca o filme certo',
        opened[0] === 'https://public.test/movie/Beta.mp4');
    var back = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(back, 'keyCode', { get: function () { return 10009; } });
    window.document.dispatchEvent(back);

    await refresh(playlist(grown));
    var stored = {
        items: await call(window, storage.all, ['items']),
        favorites: await call(window, storage.all, ['favorites']),
        progress: await call(window, storage.all, ['progress']),
        reminders: await call(window, storage.all, ['reminders'])
    };
    function holds(list, profileId, name) {
        return list.filter(function (row) { return row.profileId === profileId && row.itemId === idOf(name); })[0];
    }
    check('favorito segue o título que andou na lista',
        holds(stored.favorites, 'ana', 'Alfa') && holds(state.favorites, 'ana', 'Alfa'));
    check('favorito segue o título que recuperou o nome inteiro',
        holds(stored.favorites, 'ana', 'Eu, Robô') && holds(state.favorites, 'ana', 'Eu, Robô'));
    check('nome cortado ambíguo é decidido pelos vizinhos, não pela ordem',
        holds(stored.favorites, 'rui', 'Harry, Parte 2') && !holds(stored.favorites, 'rui', 'Outro, Parte 2'));
    check('favorito de um filme que saiu da lista continua sendo retirado', stored.favorites.length === 3 && state.favorites.length === 3);
    check('progresso segue os títulos, de todos os perfis',
        holds(stored.progress, 'ana', 'Eu, Robô').positionMs === 41000 && holds(stored.progress, 'rui', 'Gama').positionMs === 42000 &&
        holds(state.progress, 'ana', 'Eu, Robô').positionMs === 41000);
    check('lembrete segue o título e passa a mostrar o nome inteiro',
        [stored.reminders, state.reminders].every(function (list) {
            return list.some(function (row) {
                return row.title === 'Eu, Robô' && row.identity === domain.contentIdentity(
                    stored.items.filter(function (item) { return item.id === idOf('Eu, Robô'); })[0]);
            });
        }));
    check('lembrete de outra lista com a mesma posição não é tocado',
        stored.reminders.length === 2 && stored.reminders.some(function (row) {
            return row.identity === 'movie:2' && row.title === 'De outra lista';
        }));
    check('a data de inclusão acompanha, e só o novo é novidade',
        stored.items.filter(function (row) { return row.id === idOf('Gama'); })[0].addedAt === 1004 &&
        stored.items.filter(function (row) { return row.id === idOf('Novo no topo'); })[0].addedAt > 100000);
    check('as chaves refeitas são as que o app usa para desmarcar e salvar',
        stored.favorites.concat(stored.progress).every(function (row) {
            return row.id === domain.id(row.positionMs ? 'progress' : 'favorite', row.profileId + ':' + row.itemId);
        }));

    process.stdout.write('Atualizações seguintes\n');
    await refresh(playlist([film('Mais um')].concat(grown)));
    check('outro filme no topo não apaga nada',
        (await call(window, storage.all, ['favorites'])).length === 3 &&
        (await call(window, storage.all, ['progress'])).length === 2);
    await refresh(playlist(grown.map(function (entry) { return entry.replace('"Filmes"', '"Filmes HD"'); })));
    check('um grupo renomeado não apaga nada',
        holds(await call(window, storage.all, ['favorites']), 'ana', 'Eu, Robô') &&
        holds(await call(window, storage.all, ['progress']), 'rui', 'Gama') && state.favorites.length === 3);

    process.stdout.write('Casos sem certeza\n');
    var lonely = window.BuroM3u.parse(playlist([film('A, Final'), film('B, Final'), film('Outro')]), source.id).entries;
    var uncertain = legacyRow(window, source.id, 9, 'MOVIE', 'Filmes', 'Final');
    check('nome cortado ambíguo e sem vizinhos não é levado para um filme ao acaso',
        Object.keys(window.BuroM3u.movedItems([uncertain], lonely)).length === 0);
    var episodes = window.BuroM3u.parse(playlist([film('Episódio 1', 'Dark'), film('Episódio 1', 'Lost')]), source.id).entries;
    check('mesmo nome em outros grupos não é o mesmo título',
        Object.keys(window.BuroM3u.movedItems([legacyRow(window, source.id, 0, 'MOVIE', 'Fringe', 'Episódio 1')], episodes)).length === 0);
    var unchanged = window.BuroM3u.parse(playlist([film('Alfa'), film('Eu, Robô')]), source.id).entries;
    var cleared = window.BuroM3u.movedItems([], unchanged);
    check('com o catálogo limpo, o id antigo da mesma linha ainda é reconhecido',
        cleared[rows[1].id] && cleared[rows[1].id].item.name === 'Eu, Robô');

    window.close();
    if (failures.length) {
        process.stdout.write('\n' + failures.length + ' falha(s); ' + passed + ' passaram\n');
        failures.forEach(function (failure) { process.stdout.write(' - ' + failure + '\n'); });
        process.exitCode = 1;
    } else { process.stdout.write('\nTodos os ' + passed + ' testes passaram.\n'); }
}

run().catch(function (error) {
    process.stderr.write('Falha na suíte: ' + error.stack + '\n');
    process.exit(1);
});
