/*
  Which catalogue Live, Movies and Series show: the active source's, all of them
  when merged, and never what was read for another source, tab or question.
*/
'use strict';

var h = require('./app-harness');
var check = h.check;

function many(window, sourceId, categoryId, contentType, prefix, count) {
    var rows = [];
    var index;
    var name;
    for (index = 1; index <= count; index += 1) {
        name = prefix + ' ' + (index < 100 ? '0' : '') + (index < 10 ? '0' : '') + index;
        rows.push(h.item(window, sourceId, categoryId, contentType, prefix + index, name));
        rows[rows.length - 1].sortOrder = index;
    }
    return rows;
}

function cards(window) { return h.names(window, '.media-card h3, .media-card strong'); }
function count(window) { return window.document.querySelectorAll('.media-card').length; }
function pageMark(window) { return h.names(window, '.catalogue-page-mark'); }
function shows(window, text) { return h.until(function () { return cards(window).indexOf(text) >= 0; }); }

function type(window, value) {
    var input = h.select(window, '#catalogue-query');
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

async function twoSources() {
    var window = await h.open();
    var state = window.BuroApp.state;
    h.section('Trocar de fonte troca o catálogo');
    /* The background sweep would ask the provider for the content of source B. */
    window.BuroCatalogueSync.start = function () {};
    window.BuroXtream.loadItems = function (secret, id, contentType, category, success) { success([], {}); };
    await h.seed(window, {
        sources: [h.source('a'), h.source('b')],
        categories: [h.category('a', 'ca', 'Ação', 'MOVIE'), h.category('b', 'cb', 'Terror', 'MOVIE')],
        rows: many(window, 'a', 'ca', 'MOVIE', 'Alfa', 3).concat(many(window, 'b', 'cb', 'MOVIE', 'Beta', 3)),
        inMemory: [], section: 'MOVIES'
    });
    await shows(window, 'Alfa');
    check('a fonte A aparece', cards(window).indexOf('Alfa') >= 0 && cards(window).indexOf('Beta') < 0);
    h.show(window, 'SOURCES');
    check('há como escolher a fonte B', h.activate(window, '[data-action="select-source"][data-id="b"]'));
    h.show(window, 'MOVIES');
    check('Filmes passa a mostrar a fonte B', await shows(window, 'Beta'));
    check('e nada da fonte A', cards(window).indexOf('Alfa') < 0);

    h.section('Juntar as listas junta as abas');
    h.show(window, 'SOURCES');
    h.activate(window, '[data-action="toggle-merge-sources"]');
    h.show(window, 'MOVIES');
    await shows(window, 'Alfa');
    check('as duas fontes aparecem', cards(window).indexOf('Alfa') >= 0 && cards(window).indexOf('Beta') >= 0);
    h.activate(window, '[data-action="catalogue-pick-genre"]');
    check('e os gêneros das duas', h.names(window, '[data-picker="genre"]').indexOf('Ação') >= 0 &&
        h.names(window, '[data-picker="genre"]').indexOf('Terror') >= 0);

    h.section('A mesma fonte atualizada mostra o que chegou');
    h.show(window, 'SOURCES');
    h.activate(window, '[data-action="toggle-merge-sources"]');
    state.sources[1].type = 'REMOTE_M3U';
    await h.call(window, 'secureSave', ['b', { url: 'https://lists.test/b.m3u' }]);
    window.BuroNetwork.text = function (request, success) {
        setTimeout(function () {
            success('#EXTM3U\n#EXTINF:-1 group-title="Filmes",Gama 001 (2020)\nhttps://p.test/movie/u/p/1.mp4\n');
        }, 0);
        return { abort: function () {} };
    };
    h.show(window, 'MOVIES');
    await shows(window, 'Beta');
    h.activate(window, '[data-action="active-source-refresh"]');
    check('a prateleira aberta lê de novo sozinha', await shows(window, 'Gama'));
    window.close();
}

async function pagesAndTabs() {
    var window = await h.open();
    var original;
    var held = [];
    h.section('A página volta ao início quando a pergunta muda');
    window.BuroXtream.loadItems = function (secret, id, contentType, category, success) { success([], {}); };
    await h.seed(window, {
        sources: [h.source('a')],
        categories: [h.category('a', 'cm', 'Filmes', 'MOVIE'), h.category('a', 'cs', 'Séries', 'SERIES')],
        rows: many(window, 'a', 'cm', 'MOVIE', 'Filme', 60).concat(many(window, 'a', 'cs', 'SERIES', 'Serie', 4)),
        inMemory: [], section: 'MOVIES'
    });
    async function pageTwo() {
        await h.until(function () { return pageMark(window) === 'Página 1 de 3'; });
        h.activate(window, '[data-action="catalogue-page-next"]');
        return h.until(function () { return pageMark(window) === 'Página 2 de 3' && count(window) === 21; });
    }
    check('chega à segunda página', await pageTwo());
    type(window, 'Filme 003');
    check('a busca feita ali encontra o título', await h.until(function () {
        return count(window) === 1 && cards(window).indexOf('Filme 003') >= 0;
    }));
    type(window, '');
    await pageTwo();
    type(window, 'Filme');
    await h.until(function () { return h.select(window, '[data-action="catalogue-scope-reset"]'); });
    await pageTwo();
    h.activate(window, '[data-action="catalogue-scope-reset"]');
    check('limpar os filtros volta à primeira página', await h.until(function () {
        return pageMark(window) === 'Página 1 de 3' && count(window) === 21;
    }));
    await pageTwo();
    h.activate(window, '[data-action="catalogue-year-all"]');
    check('o atalho de ano também', await h.until(function () {
        return pageMark(window) === 'Página 1 de 3' && count(window) === 21;
    }));

    h.section('Trocar de aba no meio da leitura não prende a primeira');
    original = window.BuroStorage.countWhere;
    window.BuroStorage.countWhere = function () {
        var args = arguments;
        held.push(function () { original.apply(window.BuroStorage, args); });
    };
    h.show(window, 'MOVIES');
    h.activate(window, '[data-action="catalogue-year-all"]');
    await h.until(function () { return held.length === 1; });
    h.show(window, 'SERIES');
    await h.until(function () { return held.length === 2; });
    window.BuroStorage.countWhere = original;
    held.forEach(function (resume) { resume(); });
    check('a segunda aba carrega', await shows(window, 'Serie 001'));
    h.show(window, 'MOVIES');
    check('e a primeira também', await h.until(function () { return count(window) === 21; }));
    window.close();
}

async function services() {
    var window = await h.open();
    var asked = [];
    var answers = {
        MOVIES: { Netflix: [{ title: 'Filme 001', year: 2024 }] },
        SERIES: { Netflix: [{ title: 'Serie 001', year: 2024 }, { title: 'Serie 002', year: 2024 }] }
    };
    var empty = true;
    h.section('Sem resposta, o índice de serviços não é pedido a cada desenho');
    window.BuroXtream.loadItems = function (secret, id, contentType, category, success) { success([], {}); };
    window.BuroTmdb.loadProviderDirectory = function () { return { abort: function () {} }; };
    window.BuroTmdb.loadServiceTitles = function (key, region, locale, progress, success, failure, kind) {
        asked.push(kind);
        setTimeout(function () { success(empty ? {} : answers[kind]); }, 0);
        return { abort: function () {} };
    };
    await h.call(window, 'secureSave', ['tmdb-shared', { apiKey: 'chave-de-teste-0123456789' }]);
    await h.seed(window, {
        sources: [h.source('a')],
        categories: [h.category('a', 'cm', 'Ação', 'MOVIE'), h.category('a', 'cs', 'Drama', 'SERIES')],
        rows: many(window, 'a', 'cm', 'MOVIE', 'Filme', 3).concat(many(window, 'a', 'cs', 'SERIES', 'Serie', 3)),
        inMemory: [], section: 'MOVIES'
    });
    await h.until(function () { return asked.length > 0; });
    await h.pause(400);
    check('uma tentativa vazia é lembrada', asked.length === 1);

    h.section('Séries tem o índice das séries');
    empty = false;
    window.BuroApp.state.preferences.mergeEverySource = false;
    h.show(window, 'SOURCES');
    window.BuroApp._activate((function () {
        var button = window.document.createElement('button');
        button.setAttribute('data-action', 'toggle-merge-sources');
        return button;
    }()));
    asked.length = 0;
    h.show(window, 'MOVIES');
    check('trocar as listas permite tentar de novo', await h.until(function () {
        return h.select(window, '[data-action="catalogue-pick-service"]');
    }));
    h.show(window, 'SERIES');
    await h.until(function () { return h.select(window, '[data-action="catalogue-pick-service"]') && asked.length === 2; });
    check('cada aba pergunta pelo seu tipo', asked.join('|') === 'MOVIES|SERIES');
    h.activate(window, '[data-action="catalogue-pick-service"]');
    check('a contagem é a das séries', h.names(window, '[data-picker="service"]').indexOf('Netflix (2)') >= 0);
    h.activate(window, '[data-picker="service"][data-value="Netflix"]');
    check('e o filtro encontra as séries', await h.until(function () { return count(window) === 2; }));
    window.close();
}

h.run(async function () {
    await twoSources();
    await pagesAndTabs();
    await services();
});
