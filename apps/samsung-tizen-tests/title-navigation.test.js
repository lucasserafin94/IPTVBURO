/*
  Getting to a title and back from it.

  Titles found by scanning the whole database did not open when they were not
  among the ones in memory, a failed details request hid the button to watch,
  and the Return key answered with screens of a section already left.
*/
'use strict';

var h = require('./app-harness');
var check = h.check;

/* Two films and a series that only the database knows, and one film in memory. */
async function library(window, options) {
    var source = h.source('casa', options && options.type);
    var categories = [
        h.category('casa', 'filmes', 'Ação', 'MOVIE'), h.category('casa', 'cofre', 'Reservado', 'MOVIE'),
        h.category('casa', 'series', 'Drama', 'SERIES'), h.category('casa', 'canais', 'Abertos', 'LIVE')
    ];
    var rows = [
        h.item(window, 'casa', 'filmes', 'MOVIE', '1', 'Duna'),
        h.item(window, 'casa', 'filmes', 'MOVIE', '2', 'Contato'),
        h.item(window, 'casa', 'cofre', 'MOVIE', '3', 'Alien'),
        h.item(window, 'casa', 'series', 'SERIES', '4', 'Fronteira'),
        h.item(window, 'casa', 'canais', 'LIVE', '5', 'Canal Um')
    ];
    window.BuroCatalogueSync.start = function () {};
    await h.seed(window, {
        sources: [source], categories: categories, rows: rows,
        inMemory: options && options.everything ? rows : [rows[0]], section: 'HOME'
    });
    window.BuroXtream.loadMovieDetails = function (secret, item, success) { success({ title: item.name }); };
    window.BuroXtream.loadSeriesEpisodes = function (secret, sourceId, item, success) { success([], { title: item.name }); };
    return rows;
}

function person(window, matches, credits) {
    var state = window.BuroApp.state;
    state.screen = 'PERSON';
    state.screenData = { name: 'Atriz', loading: false, localMatches: matches,
        person: { name: 'Atriz', biography: '', credits: credits } };
    window.BuroApp.render();
}

function credit(id, title) {
    return { id: id, title: title, year: 2024, isSeries: false, character: 'Ela', posterUrl: null };
}

function toast(window) { return h.select(window, '#toast').textContent; }

function shown(window, title) {
    var data = window.BuroApp.state.screenData;
    return Boolean(data && data.kind === 'movie' && data.parent && data.parent.name === title);
}

async function people() {
    var window = await h.open();
    var state = window.BuroApp.state;
    var rows = await library(window);

    h.section('A página da pessoa abre o filme que só está no banco');
    person(window, { 'MOVIE:90': rows[1] }, []);
    window.document.body.insertAdjacentHTML('beforeend',
        '<button id="alvo" data-action="person-local" data-id="' + rows[1].id + '"></button>');
    h.activate(window, '#alvo');
    await h.until(function () { return shown(window, 'Contato'); });
    check('o filme abre', state.screen === 'SHELL' && shown(window, 'Contato'));
    h.press(window, 'RETURN');
    check('e a volta é para a pessoa', state.screen === 'PERSON' && state.screenData.name === 'Atriz');

    window.document.body.insertAdjacentHTML('beforeend',
        '<button id="sumiu" data-action="person-local" data-id="item-que-nao-existe"></button>');
    h.activate(window, '#sumiu');
    await h.until(function () { return toast(window) === window.BuroI18n.t('subscriptionsLocalGone'); });
    check('um título que saiu da lista avisa e fica na página da pessoa',
        state.screen === 'PERSON' && toast(window) === window.BuroI18n.t('subscriptionsLocalGone'));

    h.section('Um título protegido não aparece como parte da lista');
    state.preferences.lockedCategoryIds = ['cofre'];
    state.preferences.parentalPin = { hash: 'x', salt: 'y' };
    person(window, {}, [credit(77, 'Alien')]);
    h.activate(window, '[data-action="person-credit"]');
    await h.until(function () { return state.screen !== 'PERSON'; });
    check('o crédito dele leva a onde assistir', state.section === 'SUBSCRIPTIONS');
    window.close();
}

async function similar() {
    var window = await h.open();
    var state = window.BuroApp.state;
    var rows = await library(window);

    function openFilm(titles) {
        h.show(window, 'MOVIES', { kind: 'movie', parent: rows[0], originSection: 'MOVIES',
            details: { title: 'Duna', similarTitles: titles } });
    }

    h.section('Um título parecido abre mesmo fora da memória');
    openFilm([{ tmdbId: 5, isSeries: false, title: 'Contato', year: 2024, posterUrl: null }]);
    h.activate(window, '[data-action="similar-title"]');
    await h.until(function () { return shown(window, 'Contato'); });
    check('o filme parecido abre', shown(window, 'Contato'));
    h.press(window, 'RETURN');
    check('e a volta é para o filme de onde ele veio', shown(window, 'Duna'));
    window.close();

    window = await h.open();
    state = window.BuroApp.state;
    rows = await library(window, { type: 'REMOTE_M3U' });
    openFilm([{ tmdbId: 6, isSeries: true, title: 'Fronteira', year: 2024, posterUrl: null }]);
    h.activate(window, '[data-action="similar-title"]');
    await h.until(function () { return toast(window) === window.BuroI18n.t('unavailable'); });
    check('uma série que esta fonte não abre deixa o filme na tela', shown(window, 'Duna') &&
        !state.screenData.similarOpeningKey);
    window.close();
}

async function failedDetails() {
    var window = await h.open();
    var state = window.BuroApp.state;
    var rows = await library(window, { everything: true });
    var answer = { code: 'NETWORK_ERROR' };

    h.section('Sem os detalhes ou o guia, ainda dá para assistir');
    window.BuroXtream.loadMovieDetails = function (secret, item, success, failure) { failure(answer); };
    window.BuroXtream.loadLiveEpg = function (secret, item, success, failure) { failure(answer); };
    window.document.body.insertAdjacentHTML('beforeend',
        '<button id="filme" data-action="movie-details" data-id="' + rows[0].id + '"></button>' +
        '<button id="canal" data-action="live-details" data-id="' + rows[4].id + '"></button>');
    h.activate(window, '#filme');
    await h.until(function () { return state.screenData && state.screenData.kind !== 'catalogue-loading'; });
    check('o filme mostra a ficha com o botão de assistir', shown(window, 'Duna') &&
        Boolean(h.select(window, '[data-action="play"]')));
    h.activate(window, '#canal');
    await h.until(function () { return state.screenData && state.screenData.kind !== 'catalogue-loading'; });
    check('o canal também', state.screenData.kind === 'live' && Boolean(h.select(window, '[data-action="play"]')));

    answer = { code: 'AUTH_REJECTED' };
    h.activate(window, '#filme');
    await h.until(function () { return state.screenData && state.screenData.kind !== 'catalogue-loading'; });
    check('um acesso recusado continua sendo dito', state.screenData.kind === 'catalogue-error');
    window.close();
}

async function newSection() {
    var window = await h.open();
    var state = window.BuroApp.state;
    var rows = await library(window, { everything: true });

    h.section('Mudar de seção esquece o caminho de volta anterior');
    h.show(window, 'MOVIES');
    state.backStack = [{ screen: 'SHELL', section: 'MOVIES', data: { kind: 'movie', parent: rows[0], details: {} } }];
    person(window, {}, []);
    window.document.body.insertAdjacentHTML('beforeend',
        '<button id="alvo" data-action="person-local" data-id="' + rows[1].id + '"></button>' +
        '<button id="serie" data-action="series-details" data-id="' + rows[3].id + '"></button>');
    h.activate(window, '#alvo');
    await h.until(function () { return shown(window, 'Contato'); });
    h.activate(window, '[data-action="section"][data-section="SERIES"]');
    check('a pilha de telas fica vazia', state.backStack.length === 0);
    h.activate(window, '#serie');
    await h.until(function () { return state.screenData && state.screenData.kind === 'series'; });
    h.press(window, 'RETURN');
    check('voltar da série mostra as séries, e não a pessoa',
        state.screen === 'SHELL' && state.section === 'SERIES' && !state.screenData);
    window.close();
}

h.run(async function () {
    await people();
    await similar();
    await failedDetails();
    await newSection();
});
