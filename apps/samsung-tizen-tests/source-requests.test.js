/*
  Requests a source makes: who waits for them, and what happens when nobody does
  any more.

  A playlist without covers was downloaded once for each category on the page. A
  connection the user had given up on came back and took over the screen. And
  the refresh of the top bar could spin until the application was restarted.
*/
'use strict';

var h = require('./app-harness');
var check = h.check;

var PLAYLIST = '#EXTM3U\n' +
    '#EXTINF:-1 tvg-id="a" group-title="Ação",Duna\nhttps://media.test/movie/a.mp4\n' +
    '#EXTINF:-1 tvg-id="b" group-title="Drama",Contato\nhttps://media.test/movie/b.mp4\n' +
    '#EXTINF:-1 tvg-id="c" group-title="Terror",Alien\nhttps://media.test/movie/c.mp4\n';

function secretsLeft(window) {
    return Object.keys(window._secure).filter(function (name) { return window._secure[name] !== undefined; });
}

function playlistSource(window, id) {
    var parsed = window.BuroM3u.parse(PLAYLIST, id);
    var categories = [];
    parsed.entries.forEach(function (entry) {
        if (!categories.some(function (row) { return row.id === entry.item.categoryId; })) {
            categories.push(h.category(id, entry.item.categoryId, entry.group, entry.item.contentType));
        }
    });
    return { categories: categories, rows: window.BuroM3u.metadata(parsed) };
}

/* Everything the network is asked, answered only when the test says so. */
function holdNetwork(window) {
    var pending = [];
    window.BuroNetwork.text = function (options, success, failure) {
        pending.push({ url: options.url, success: success, failure: failure });
        return { abort: function () {} };
    };
    return pending;
}

async function sharedPlaylist() {
    var window = await h.open();
    var source = h.source('lista', 'REMOTE_M3U');
    var catalogue = playlistSource(window, 'lista');
    var pending = holdNetwork(window);
    var played;

    h.section('Uma lista M3U sem capas é baixada uma vez só');
    await h.seed(window, {
        sources: [source], categories: catalogue.categories, rows: catalogue.rows,
        secrets: { lista: { url: 'https://playlist.test/lista.m3u' } }, section: 'MOVIES'
    });
    await h.until(function () { return pending.length > 0; });
    await h.pause(300);
    check('três categorias na página pedem a mesma lista uma única vez', pending.length === 1);
    window.BuroApp._playItem(catalogue.rows[0].id);
    await h.pause(50);
    check('tocar um filme espera o download que já está a caminho', pending.length === 1);
    pending.forEach(function (request) { request.success(PLAYLIST); });
    await h.until(function () { return window._plays.length > 0; });
    played = window._plays.map(function (row) { return row.url; });
    check('e o filme toca quando a lista chega', played.length === 1 && /^https:\/\/media\.test\//.test(played[0]));
    window.close();

    window = await h.open();
    catalogue = playlistSource(window, 'lista');
    pending = holdNetwork(window);
    await h.seed(window, {
        sources: [source], categories: catalogue.categories, rows: catalogue.rows,
        secrets: { lista: { url: 'https://playlist.test/lista.m3u' } }, section: 'MOVIES'
    });
    await h.until(function () { return pending.length > 0; });
    await h.pause(300);
    pending.splice(0).forEach(function (request) { request.failure({ code: 'NETWORK_ERROR' }); });
    window.BuroApp._openCategory(catalogue.categories[1].id);
    await h.until(function () { return pending.length > 0; });
    check('uma falha não deixa nenhuma categoria marcada como carregando', pending.length === 1);
    window.close();
}

function fillXtream(window, name) {
    window.document.getElementById('source-name').value = name;
    window.document.getElementById('source-server').value = 'https://provider.test';
    window.document.getElementById('source-username').value = 'usuario';
    window.document.getElementById('source-password').value = 'senha';
}

function openForm(window, type) {
    var state = window.BuroApp.state;
    state.backStack = [{ screen: 'SHELL', section: 'SOURCES', data: null }];
    state.screen = 'SOURCE_FORM';
    state.screenData = { type: type };
    window.BuroApp.render();
}

async function abandonedConnection() {
    var window = await h.open();
    var state = window.BuroApp.state;
    var logins = [];
    var categoryRequests = [];
    var write;
    var toast;
    var pending;

    h.section('Sair do formulário desiste da conexão');
    window.BuroCatalogueSync.start = function () {};
    await h.seed(window, { sources: [h.source('casa')], categories: [], rows: [], section: 'SOURCES' });
    window.BuroXtream.authenticate = function (secret, success, failure) {
        logins.push({ success: success, failure: failure });
    };
    window.BuroXtream.loadCategories = function (secret, contentType, success, failure) {
        categoryRequests.push({ success: success, failure: failure });
    };

    openForm(window, 'XTREAM');
    fillXtream(window, 'Lenta');
    h.activate(window, '[data-action="source-connect"]');
    h.activate(window, '[data-action="source-connect"]');
    toast = h.select(window, '#toast').textContent;
    check('apertar Conectar outra vez diz que está conectando', logins.length === 1 &&
        toast === window.BuroI18n.t('connecting'));
    h.press(window, 'RETURN');
    h.show(window, 'HOME');
    logins[0].success({ status: 'Active' });
    await h.pause(80);
    check('a resposta atrasada não guarda a senha', secretsLeft(window).length === 1);
    check('nem pede as categorias', categoryRequests.length === 0);
    check('nem tira o usuário de onde está', state.section === 'HOME' && state.sources.length === 1);

    openForm(window, 'XTREAM');
    fillXtream(window, 'Segunda');
    h.activate(window, '[data-action="source-connect"]');
    check('o formulário conecta de novo logo depois de uma desistência', logins.length === 2);
    logins[1].success({ status: 'Active' });
    await h.until(function () { return categoryRequests.length === 1; });
    /* By the ribbon this time, with the password already kept. */
    h.activate(window, '[data-action="section"][data-section="HOME"]');
    categoryRequests[0].success([]);
    await h.pause(80);
    check('sair pela faixa também desiste, e a senha guardada é apagada',
        secretsLeft(window).length === 1 && categoryRequests.length === 1 && state.sources.length === 1);

    openForm(window, 'XTREAM');
    fillXtream(window, 'Terceira');
    h.activate(window, '[data-action="source-connect"]');
    logins[2].success({ status: 'Active' });
    await h.until(function () { return categoryRequests.length === 2; });
    categoryRequests[1].failure({ code: 'NETWORK_ERROR' });
    check('uma tentativa que falha não deixa a senha para trás', secretsLeft(window).length === 1 && !state.busy);

    pending = holdNetwork(window);
    write = window.BuroStorage.replaceSourceCatalogue;
    window.BuroStorage.replaceSourceCatalogue = function (source, categories, items, all, success, failure, moved) {
        write(source, categories, items, all, function (result) {
            /* The user leaves in the instant the list is being written. */
            h.show(window, 'HOME');
            success(result);
        }, failure, moved);
    };
    openForm(window, 'REMOTE_M3U');
    window.document.getElementById('source-name').value = 'Lista';
    window.document.getElementById('source-playlist').value = 'https://playlist.test/lista.m3u';
    h.activate(window, '[data-action="source-connect"]');
    pending[0].success(PLAYLIST);
    await h.pause(300);
    check('a lista abandonada durante a gravação sai do banco',
        (await h.call(window, 'all', ['sources'])).length === 1 && state.sources.length === 1 &&
        state.section === 'HOME' && secretsLeft(window).length === 1);
    window.BuroStorage.replaceSourceCatalogue = write;

    openForm(window, 'REMOTE_M3U');
    window.document.getElementById('source-name').value = 'Lista';
    window.document.getElementById('source-playlist').value = 'https://playlist.test/lista.m3u';
    h.activate(window, '[data-action="source-connect"]');
    pending[1].success(PLAYLIST);
    await h.until(function () { return state.sources.length === 2; });
    check('quem espera no formulário recebe a fonte', state.sources.length === 2 && state.section === 'SOURCES' &&
        secretsLeft(window).length === 2 && !state.busy);
    window.close();
}

async function twoRefreshes() {
    var window = await h.open();
    var state = window.BuroApp.state;
    var catalogue = playlistSource(window, 'lista');
    var other = playlistSource(window, 'outra');
    var pending;
    var manage;

    h.section('Atualizar pela barra e por Gerenciar fonte');
    await h.seed(window, {
        sources: [h.source('lista', 'REMOTE_M3U'), h.source('outra', 'REMOTE_M3U')],
        categories: catalogue.categories.concat(other.categories), rows: catalogue.rows.concat(other.rows),
        secrets: { lista: { url: 'https://playlist.test/a.m3u' }, outra: { url: 'https://playlist.test/b.m3u' } },
        section: 'SETTINGS'
    });
    pending = holdNetwork(window);
    h.activate(window, '[data-action="active-source-refresh"]');
    manage = { sourceId: 'lista', sourceName: 'Fonte lista' };
    state.screen = 'SOURCE_MANAGE';
    state.screenData = manage;
    window.BuroApp.render();
    h.activate(window, '[data-action="source-refresh"]');
    check('a segunda atualização da mesma fonte aproveita a primeira', pending.length === 1 && manage.refreshing);
    pending.splice(0).forEach(function (request) { request.success(PLAYLIST); });
    await h.until(function () { return !manage.refreshing; });
    check('as duas telas terminam juntas', !manage.refreshing && manage.refreshSuccess &&
        window.BuroApp._refreshChipHtml().indexOf('active-source-refresh') >= 0);

    h.show(window, 'SETTINGS');
    h.activate(window, '[data-action="active-source-refresh"]');
    manage = { sourceId: 'outra', sourceName: 'Fonte outra' };
    state.screen = 'SOURCE_MANAGE';
    state.screenData = manage;
    window.BuroApp.render();
    h.activate(window, '[data-action="source-refresh"]');
    pending.splice(0).forEach(function (request) { request.success(PLAYLIST); });
    await h.until(function () { return !manage.refreshing; });
    check('atualizar outra fonte devolve o botão da barra',
        window.BuroApp._refreshChipHtml().indexOf('active-source-refresh') >= 0);

    h.show(window, 'SETTINGS');
    h.activate(window, '[data-action="active-source-refresh"]');
    pending.splice(0).forEach(function (request) { request.failure({ code: 'NETWORK_ERROR' }); });
    check('uma falha também o devolve',
        window.BuroApp._refreshChipHtml().indexOf('active-source-refresh') >= 0);
    window.close();
}

h.run(async function () {
    await sharedPlaylist();
    await abandonedConnection();
    await twoRefreshes();
});
