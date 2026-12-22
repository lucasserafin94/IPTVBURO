/*
  What the provider answers must not cost the person their favourites and
  progress: refreshes, moved titles, empty answers, failing categories, and a
  portal catalogue that has to stay playable after a restart.
*/
'use strict';

var app = require('./app-harness.js');
var check = app.check;

function mark(window, storeName, itemId) {
    var row = { id: 'perfil:' + itemId, profileId: 'perfil', itemId: itemId, positionMs: 45000, durationMs: 90000,
        updatedAt: 1, createdAt: 1 };
    window.BuroApp.state[storeName].push(row);
    return app.call(window, 'put', [storeName, row]);
}

async function kept(window, storeName, itemId) {
    var rows = await app.call(window, 'all', [storeName]);
    return rows.some(function (row) { return row.itemId === itemId; }) &&
        window.BuroApp.state[storeName].some(function (row) { return row.itemId === itemId; });
}

/* Answers each category with what `answers` holds: rows, or an error. */
function provider(window, answers) {
    var asked = [];
    window.BuroXtream.loadItems = function (secret, sourceId, contentType, category, success, failure) {
        var answer = answers[category.id];
        asked.push(category.id);
        window.setTimeout(function () {
            if (answer && answer.code) { failure(answer); }
            else { success((answer || []).slice(), {}); }
        }, 0);
        return { abort: function () {} };
    };
    return asked;
}

function sync(window, source, categories, force) {
    return new Promise(function (resolve) {
        var stop = window.BuroCatalogueSync.watch(function (status) {
            if (status.state === 'RUNNING') { return; }
            stop();
            resolve(status);
        });
        window.BuroCatalogueSync.start(source, categories, {
            getSecret: function () { return {}; },
            onCategory: function () {},
            onOrphans: function (ids) {
                ['favorites', 'progress'].forEach(function (name) {
                    window.BuroApp.state[name] = window.BuroApp.state[name].filter(function (row) {
                        return ids.indexOf(row.itemId) < 0;
                    });
                });
            }
        }, force !== false);
    });
}

async function sourceRefreshKeepsEpisodes() {
    var window = await app.open();
    var source = app.source('serie');
    var categoryId = window.BuroDomain.id('category', 'serie:SERIES:5');
    var categories = [app.category('serie', categoryId, 'Séries', 'SERIES'),
        app.category('serie', 'cat-velha', 'Antigas', 'SERIES')];
    var stays = app.item(window, 'serie', categoryId, 'SERIES', '1', 'Série que fica');
    var leaves = app.item(window, 'serie', 'cat-velha', 'SERIES', '2', 'Série que sai');
    var episode = app.item(window, 'serie', stays.id, 'EPISODE', '11', 'Episódio 1');
    var orphan = app.item(window, 'serie', leaves.id, 'EPISODE', '21', 'Episódio velho');
    var answers = {};
    var rows;
    app.section('Atualizar fonte e os episódios já vistos');
    await app.seed(window, { sources: [source], categories: categories, rows: [stays, leaves], section: 'SOURCES' });
    /* A tela de detalhes grava os episódios sob a série, e não sob a categoria. */
    await app.call(window, 'putBatch', ['items', [episode, orphan]]);
    window.BuroApp.state.items.push(episode, orphan);
    window.BuroApp.state.favorites = [];
    await mark(window, 'progress', episode.id);
    await mark(window, 'favorites', episode.id);
    window.BuroXtream.authenticate = function (secret, success) { success({}); };
    window.BuroXtream.loadCategories = function (secret, contentType, success) {
        success(contentType === 'SERIES' ?
            [{ providerCategoryId: '5', name: 'Séries', contentType: 'SERIES', sortOrder: 0 }] : []);
    };
    answers[categoryId] = [stays];
    provider(window, answers);
    app.activate(window, '[data-action="source-manage"]');
    app.activate(window, '[data-action="source-refresh"]');
    await app.until(function () {
        return window.BuroApp.state.categories.length === 1 &&
            window.BuroCatalogueSync.progress(source, [categories[0]]).state === 'COMPLETE';
    });
    rows = await app.call(window, 'all', ['items']);
    check('o episódio de uma série que continua permanece gravado e em memória',
        rows.some(function (row) { return row.id === episode.id; }) &&
        window.BuroApp.state.items.some(function (row) { return row.id === episode.id; }));
    check('e com ele o progresso e o favorito',
        await kept(window, 'progress', episode.id) && await kept(window, 'favorites', episode.id));
    check('os episódios de uma série que saiu vão com ela',
        !rows.some(function (row) { return row.id === orphan.id || row.id === leaves.id; }) &&
        !window.BuroApp.state.items.some(function (row) { return row.id === orphan.id; }));

    window.BuroXtream.loadCategories = function (secret, contentType, success) { success([]); };
    app.show(window, 'SOURCES');
    app.activate(window, '[data-action="source-manage"]');
    app.activate(window, '[data-action="source-refresh"]');
    await app.until(function () { return window.BuroApp.state.screenData && window.BuroApp.state.screenData.refreshError; });
    rows = await app.call(window, 'all', ['items']);
    check('uma fonte que responde sem categoria nenhuma é uma falha, e não um catálogo vazio',
        window.BuroApp.state.screenData.refreshError && rows.length === 2 &&
        window.BuroApp.state.categories.length === 1 && await kept(window, 'progress', episode.id));
    window.close();
}

async function movedTitles() {
    var window = await app.open();
    var source = app.source('move');
    var first = app.category('move', 'lancamentos', 'Lançamentos', 'MOVIE');
    var second = app.category('move', 'acao', 'Ação', 'MOVIE');
    var film = app.item(window, 'move', first.id, 'MOVIE', '7', 'Filme que muda');
    var gone = app.item(window, 'move', first.id, 'MOVIE', '8', 'Filme que sai');
    var other = app.item(window, 'move', first.id, 'MOVIE', '9', 'Outro filme');
    var episode = 'episode:de-outra-fonte';
    var status;
    second.sortOrder = 1;
    app.section('Título que muda de categoria');
    await app.seed(window, { sources: [source], categories: [first, second], rows: [film, gone, other] });
    window.BuroApp.state.favorites = [];
    await mark(window, 'favorites', film.id);
    await mark(window, 'progress', film.id);
    await mark(window, 'favorites', gone.id);
    await mark(window, 'progress', episode);
    provider(window, { lancamentos: [other], acao: [app.item(window, 'move', second.id, 'MOVIE', '7', 'Filme que muda')] });
    status = await sync(window, source, [first, second]);
    check('a sincronização inteira conserva o que foi marcado no título que mudou',
        status.state === 'COMPLETE' && await kept(window, 'favorites', film.id) && await kept(window, 'progress', film.id));
    check('e só esquece o título que não está em categoria nenhuma', !(await kept(window, 'favorites', gone.id)));
    check('sem tocar em referências de títulos que não passaram por ela', await kept(window, 'progress', episode));
    window.close();
}

async function partialRunsForgetNothing() {
    var window = await app.open();
    var source = app.source('parte');
    var first = app.category('parte', 'a', 'A', 'MOVIE');
    var second = app.category('parte', 'b', 'B', 'MOVIE');
    var film = app.item(window, 'parte', 'a', 'MOVIE', '1', 'Marcado');
    var other = app.item(window, 'parte', 'a', 'MOVIE', '2', 'Outro');
    var status;
    second.sortOrder = 1;
    app.section('Sincronização que não viu a fonte inteira');
    await app.seed(window, { sources: [source], categories: [first, second], rows: [film, other] });
    window.BuroApp.state.favorites = [];
    await mark(window, 'favorites', film.id);
    provider(window, { a: [other], b: { code: 'HTTP_ERROR', status: 500 } });
    status = await sync(window, source, [first, second]);
    check('com uma categoria em falta, o favorito do título ausente fica',
        status.state === 'ERROR' && await kept(window, 'favorites', film.id));
    await app.call(window, 'putBatch', ['items', [film]]);
    window.BuroCatalogueSync.resetSource(source.id);
    window.BuroCatalogueSync.markCategoryComplete(source.id, 'b', 0);
    provider(window, { a: [other] });
    status = await sync(window, source, [first, second], false);
    check('com uma categoria lida noutro dia, também', status.state === 'COMPLETE' && await kept(window, 'favorites', film.id));
    window.close();
}

async function emptyAnswers() {
    var window = await app.open();
    var source = app.source('vazio');
    var first = app.category('vazio', 'a', 'A', 'MOVIE');
    var second = app.category('vazio', 'b', 'B', 'MOVIE');
    var film = app.item(window, 'vazio', 'a', 'MOVIE', '1', 'Guardado');
    var other = app.item(window, 'vazio', 'b', 'MOVIE', '2', 'Outro');
    var key = window.BuroCatalogueSync._checkpointKey;
    var status;
    var rows;
    var checkpoint;
    second.sortOrder = 1;
    app.section('Resposta vazia do provedor');
    await app.seed(window, { sources: [source], categories: [first, second], rows: [film, other] });
    window.BuroApp.state.favorites = [];
    await mark(window, 'favorites', film.id);
    provider(window, {});
    status = await sync(window, source, [first, second]);
    rows = await app.call(window, 'all', ['items']);
    check('tudo vazio não apaga nada e não conta como concluído',
        rows.length === 2 && status.state === 'ERROR' && status.completed === 0 && await kept(window, 'favorites', film.id));
    status = await sync(window, source, [first, second]);
    rows = await app.call(window, 'all', ['items']);
    check('nem quando se repete logo a seguir', rows.length === 2 && status.state === 'ERROR');

    provider(window, { b: [other] });
    status = await sync(window, source, [first, second]);
    rows = await app.call(window, 'all', ['items']);
    check('com outra categoria cheia, a vazia é aceite',
        status.state === 'COMPLETE' && rows.length === 1 && rows[0].id === other.id);
    check('e o favorito fica à espera do título', await kept(window, 'favorites', film.id));

    provider(window, {});
    await sync(window, source, [first, second]);
    checkpoint = JSON.parse(window.localStorage.getItem(key));
    checkpoint.sources.vazio.categories.b.emptyAt = Date.now() - 2 * 60 * 60 * 1000;
    window.localStorage.setItem(key, JSON.stringify(checkpoint));
    await mark(window, 'favorites', other.id);
    status = await sync(window, source, [first, second]);
    rows = await app.call(window, 'all', ['items']);
    check('repetida horas depois, é aceite, e mesmo assim nenhum favorito se perde',
        status.state === 'COMPLETE' && rows.length === 0 && await kept(window, 'favorites', other.id));
    window.close();
}

async function emptyCategoryRefresh() {
    var window = await app.open();
    var source = app.source('abre');
    var category = app.category('abre', 'a', 'A', 'MOVIE');
    var film = app.item(window, 'abre', 'a', 'MOVIE', '1', 'Guardado');
    app.section('Atualizar uma categoria que responde vazia');
    await app.seed(window, { sources: [source], categories: [category], rows: [film] });
    provider(window, {});
    app.show(window, 'MOVIES', { kind: 'category', contentType: 'MOVIE', category: category, items: [film], cataloguePage: 0 });
    app.activate(window, '[data-action="category-refresh"]');
    await app.until(function () { return window.BuroApp.state.screenData.refreshError; });
    check('os títulos continuam, com o aviso de que não atualizou',
        window.BuroApp.state.screenData.refreshError && app.names(window, '.content').indexOf('Guardado') >= 0 &&
        (await app.call(window, 'all', ['items'])).length === 1);
    window.close();
}

async function failingCategories() {
    var window = await app.open();
    var source = app.source('falha');
    var ids = ['a', 'b', 'c', 'd', 'e'];
    var categories = ids.map(function (id, index) {
        var row = app.category('falha', id, id.toUpperCase(), 'MOVIE');
        row.sortOrder = index;
        return row;
    });
    var film = app.item(window, 'falha', 'a', 'MOVIE', '1', 'Título antigo');
    var answers = { a: { code: 'MALFORMED_CATALOG' } };
    var asked;
    var status;
    ids.slice(1).forEach(function (id, index) {
        answers[id] = [app.item(window, 'falha', id, 'MOVIE', String(10 + index), 'Título ' + id)];
    });
    app.section('Categoria que o provedor não entrega');
    await app.seed(window, { sources: [source], categories: categories, rows: [film] });
    asked = provider(window, answers);
    status = await sync(window, source, categories);
    check('as outras categorias são lidas mesmo assim',
        asked.join() === 'a,b,c,d,e' && (await app.call(window, 'all', ['items'])).length === 5);
    check('o fim diz o que faltou, sem se declarar completo',
        status.state === 'ERROR' && status.completed === 4 && status.failed === 1 &&
        status.errorCode === 'MALFORMED_CATALOG');
    asked = provider(window, answers);
    await sync(window, source, categories, false);
    check('a vez seguinte pede só a que faltou', asked.join() === 'a');
    asked = provider(window, answers);
    await sync(window, source, categories);
    check('e uma atualização completa deixa-a para o fim', asked.join() === 'b,c,d,e,a');

    ids.forEach(function (id) { answers[id] = { code: 'RESPONSE_TOO_LARGE' }; });
    asked = provider(window, answers);
    status = await sync(window, source, categories);
    check('três falhas seguidas são do provedor, e a fila para',
        asked.length === 3 && status.state === 'ERROR');
    ids.forEach(function (id) { answers[id] = { code: 'AUTH_REJECTED', status: 403 }; });
    asked = provider(window, answers);
    status = await sync(window, source, categories);
    check('uma conta recusada para na primeira', asked.length === 1 && status.errorCode === 'AUTH_REJECTED');
    window.close();
}

async function waitingScreens() {
    var window = await app.open();
    var source = app.source('espera');
    var first = app.category('espera', 'a', 'A', 'MOVIE');
    var second = app.category('espera', 'b', 'B', 'MOVIE');
    var pending = {};
    second.sortOrder = 1;
    app.section('Tela à espera de uma categoria da fila');
    await app.seed(window, { sources: [source], categories: [first, second], rows: [] });
    window.BuroXtream.loadItems = function (secret, sourceId, contentType, category, success, failure) {
        pending[category.id] = { success: success, failure: failure };
        return { abort: function () {} };
    };
    app.show(window, 'SOURCES');
    app.activate(window, '[data-action="select-source"]');
    await app.until(function () { return pending.a; });
    app.show(window, 'MOVIES');
    window.BuroApp._openCategory('a');
    await app.until(function () { return window.BuroApp.state.screenData && window.BuroApp.state.screenData.awaitingSync; });
    pending.a.failure({ code: 'MALFORMED_CATALOG' });
    await app.until(function () { return window.BuroApp.state.screenData.kind === 'catalogue-error'; });
    check('a categoria que falhou mostra o erro em vez de carregar para sempre',
        window.BuroApp.state.screenData.kind === 'catalogue-error');
    await app.until(function () { return pending.b; });
    app.show(window, 'MOVIES');
    window.BuroApp._openCategory('b');
    await app.until(function () { return window.BuroApp.state.screenData && window.BuroApp.state.screenData.awaitingSync; });
    pending.b.success([app.item(window, 'espera', 'b', 'MOVIE', '1', 'Chegou')], {});
    await app.until(function () { return window.BuroApp.state.screenData.kind === 'category'; });
    check('e a seguinte abre quando chega', window.BuroApp.state.screenData.kind === 'category' &&
        app.names(window, '.content').indexOf('Chegou') >= 0);
    window.close();
}

/* A portal of 25 channels, 10 a page. `shift` puts that many new ones on top. */
function portal(window, shift) {
    var pages = [];
    window.BuroNetwork.json = function (request, success) {
        var url = String(request.url);
        var page;
        var rows = [];
        var index;
        var answer = { js: {} };
        if (url.indexOf('action=handshake') >= 0) { answer = { js: { token: 'sintetico' } }; }
        else if (url.indexOf('action=get_ordered_list') >= 0) {
            page = Number(/[?&]p=(\d+)/.exec(url)[1]);
            pages.push(page);
            for (index = (page - 1) * 10; index < Math.min(25 + shift, page * 10); index += 1) {
                rows.push({ id: String(index < shift ? 900 + index : 100 + index - shift),
                    name: 'Canal ' + (index < shift ? 'novo ' + index : index - shift), cmd: 'ffmpeg http://portal.test/' + index });
            }
            answer = { js: { data: rows, total_items: 25 + shift, max_page_items: 10 } };
        } else if (url.indexOf('action=create_link') >= 0) {
            answer = { js: { cmd: 'ffmpeg http://portal.test/play/' + /portal\.test%2F(\d+)/.exec(url)[1] } };
        }
        window.setTimeout(function () { success(answer); }, 0);
        return { abort: function () {} };
    };
    return pages;
}

async function stalker() {
    var window = await app.open();
    var source = app.source('portal', 'STALKER');
    var other = app.source('outro', 'STALKER');
    var category = app.category('portal', 'canais', 'Canais', 'LIVE');
    var secret = { portalUrl: 'http://portal.test/c/', macAddress: '00:1A:79:00:00:01' };
    var state = window.BuroApp.state;
    var pages;
    var channel;
    function row(name) { return state.items.filter(function (item) { return item.name === name; })[0]; }
    app.section('Categoria de portal, página a página');
    category.providerCategoryId = '5';
    await app.seed(window, { sources: [source, other], categories: [category], rows: [], section: 'LIVE',
        secrets: { portal: secret, outro: secret } });
    state.favorites = [];
    portal(window, 0);
    window.BuroApp._openCategory('canais');
    await app.until(function () { return state.screenData.kind === 'category'; });
    app.activate(window, '[data-action="category-load-more"]');
    await app.until(function () { return state.screenData.catalogueRemotePage === 2 && !state.screenData.catalogueLoadingMore; });
    app.activate(window, '[data-action="category-load-more"]');
    await app.until(function () { return state.screenData.catalogueRemotePage === 3 && !state.screenData.catalogueLoadingMore; });
    channel = row('Canal 22');
    await mark(window, 'favorites', channel.id);
    await mark(window, 'progress', channel.id);
    app.activate(window, '[data-action="category-refresh"]');
    await app.until(function () { return state.screenData.kind === 'category'; });
    check('atualizar conserva as outras páginas e o que foi marcado nelas',
        (await app.call(window, 'all', ['items'])).length === 25 && row('Canal 22') &&
        await kept(window, 'favorites', channel.id) && await kept(window, 'progress', channel.id));
    check('e não volta a oferecer páginas que já estão na TV',
        category.stalkerLoadedPage === 3 && !app.select(window, '[data-action="category-load-more"]'));

    app.section('Reproduzir depois de reabrir o aplicativo');
    window.BuroStalker.clearSession();
    pages = portal(window, 0);
    window.BuroApp._playItem(channel.id);
    await app.until(function () { return window._plays.length === 1; });
    check('o comando volta da página onde o canal está',
        window._plays.length === 1 && window._plays[0].url === 'http://portal.test/play/22' && pages.join() === '3');
    check('sem mexer no catálogo gravado', (await app.call(window, 'all', ['items'])).length === 25);
    window.BuroPlayer.stop();
    app.press(window, 'RETURN');
    window.BuroStalker.clearSession();
    pages = portal(window, 8);
    window.BuroApp._playItem(row('Canal 19').id);
    await app.until(function () { return window._plays.length === 2; });
    check('com canais novos à frente, encontra-o na página seguinte',
        window._plays.length === 2 && window._plays[1].url === 'http://portal.test/play/27' && pages.join() === '2,3');
    app.press(window, 'RETURN');
    window.BuroStalker.clearSession('outro');
    pages = portal(window, 8);
    window.BuroApp._playItem(row('Canal 19').id);
    await app.until(function () { return window._plays.length === 3; });
    check('apagar outro portal não esquece os comandos deste', window._plays.length === 3 && !pages.length);
    window.close();
}

app.run(async function () {
    await sourceRefreshKeepsEpisodes();
    await movedTitles();
    await partialRunsForgetNothing();
    await emptyAnswers();
    await emptyCategoryRefresh();
    await failingCategories();
    await waitingScreens();
    await stalker();
});
