/*
  What the player does when the person, or the TV, does not wait for it.

  Leaving before the playlist arrived, switching the TV to another app, ending an
  episode whose successor was half watched, resting on a channel that is down:
  each one used to leave sound without a picture, a black screen, or a panel the
  remote could not reach.
*/
'use strict';

var h = require('./app-harness');
var check = h.check;

function playing(window) { return window.document.body.classList.contains('playing'); }

async function m3uSuite() {
    var window = await h.open();
    var source = h.source('m3u', 'REMOTE_M3U');
    var category;
    var rows;
    var answer = null;
    var fail = null;
    var playlist = '#EXTM3U\n' +
        '#EXTINF:-1 group-title="Filmes",Filme Um (2024)\nhttps://provider.test/um.mp4\n' +
        '#EXTINF:-1 group-title="Filmes",Filme Dois (2024)\nhttps://provider.test/dois.mp4\n';
    var parsed = window.BuroM3u.parse(playlist, 'm3u');
    rows = parsed.entries.map(function (entry) { return entry.item; });
    category = h.category('m3u', rows[0].categoryId, 'Filmes', rows[0].contentType);
    await h.seed(window, { sources: [source], categories: [category], rows: rows,
        secrets: { m3u: { url: 'https://provider.test/lista.m3u' } } });
    window.BuroNetwork.text = function (request, success, failure) {
        answer = function () { success(playlist); };
        fail = function () { failure({ code: 'NETWORK_ERROR' }); };
        return { abort: function () {} };
    };

    h.section('M3U: sair antes de a lista chegar');
    window.BuroApp._playItem(rows[0].id);
    await h.until(function () { return answer; });
    check('a lista e pedida ao abrir o titulo', Boolean(answer) && playing(window));
    h.press(window, 'RETURN');
    check('RETURN fecha o player', !playing(window));
    answer();
    await h.pause(50);
    check('a lista que chega depois nao toca nada', window._plays.length === 0);

    window.close();

    window = await h.open();
    await h.seed(window, { sources: [source], categories: [category], rows: rows,
        secrets: { m3u: { url: 'https://provider.test/lista.m3u' } } });
    answer = null;
    window.BuroNetwork.text = function (request, success, failure) {
        answer = success;
        fail = function () { failure({ code: 'NETWORK_ERROR' }); };
        return { abort: function () {} };
    };
    window.BuroApp._playItem(rows[0].id);
    await h.until(function () { return answer; });
    h.press(window, 'RETURN');
    fail();
    await h.pause(50);
    check('e uma falha tardia nao abre o painel de erro sobre o catalogo',
        h.select(window, '#player-overlay').hidden && !playing(window));
    window.close();
}

function series(window) {
    return [1, 2, 3].map(function (number) {
        return h.item(window, 's', 'series', 'EPISODE', 'e' + number, 'Episodio ' + number, {
            locator: { kind: 'xtream', contentType: 'EPISODE', providerItemId: 'e' + number,
                extension: 'mp4', season: 1, episode: number }
        });
    });
}

async function lifecycleSuite() {
    var window = await h.open();
    var state = window.BuroApp.state;
    var source = h.source('s');
    var live = h.category('s', 'live', 'Canais', 'LIVE');
    var movies = h.category('s', 'movies', 'Filmes', 'MOVIE');
    var seriesCategory = h.category('s', 'series', 'Series', 'SERIES');
    var channel = h.item(window, 's', 'live', 'LIVE', 'c1', 'Canal 1');
    var channelTwo = h.item(window, 's', 'live', 'LIVE', 'c2', 'Canal 2');
    var movie = h.item(window, 's', 'movies', 'MOVIE', 'f1', 'Filme 1');
    var parent = h.item(window, 's', 'series', 'SERIES', 'p1', 'Serie 1');
    var episodes = series(window);
    var suspended = 0;
    var restored = 0;
    var restoreWorks = true;
    var app = window.BuroApp;
    var cards;
    await h.seed(window, { sources: [source], categories: [live, movies, seriesCategory],
        rows: [channel, channelTwo, movie, parent].concat(episodes) });
    window.BuroPlayer.suspend = function () { suspended += 1; return true; };
    window.BuroPlayer.restore = function () { restored += 1; return restoreWorks; };

    h.section('A TV sai do aplicativo no meio de um filme');
    app._playItem(movie.id);
    await h.until(function () { return window._plays.length === 1; });
    window._listeners.onTime(300000, 6000000);
    state.progress = [];
    window._listeners.onTime(305000, 6000000);
    check('a gravacao periodica ainda nao aconteceu', state.progress.length === 0);
    h.setHidden(window, true);
    check('o ponto exato e gravado na saida',
        state.progress.length === 1 && state.progress[0].positionMs === 305000);
    check('e o AVPlay e suspenso', suspended === 1);
    h.setHidden(window, false);
    check('a volta restaura a mesma sessao', restored === 1 && window._plays.length === 1);
    restoreWorks = false;
    h.setHidden(window, true);
    h.setHidden(window, false);
    await h.until(function () { return window._plays.length === 2; });
    check('se a TV perdeu a sessao, o filme reabre onde estava',
        window._plays.length === 2 && window._plays[1].positionMs === 305000);
    h.press(window, 'RETURN');

    h.section('Um canal ao vivo volta ao que esta no ar');
    window._plays = [];
    restoreWorks = true;
    restored = 0;
    app._playItem(channel.id);
    await h.until(function () { return window._plays.length === 1; });
    h.setHidden(window, true);
    h.setHidden(window, false);
    await h.until(function () { return window._plays.length === 2; });
    check('o fluxo e reaberto em vez de retomado', window._plays.length === 2 && restored === 0 &&
        window._plays[1].positionMs === 0);
    h.press(window, 'RETURN');
    window._plays = [];
    h.setHidden(window, true);
    h.setHidden(window, false);
    await h.pause(50);
    check('sem reproducao, sair e voltar nao abre nada', window._plays.length === 0);

    h.section('O proximo episodio com progresso guardado');
    state.screenData = { kind: 'series', parent: parent, items: episodes };
    state.progress = [{ id: 'pr', profileId: 'perfil', itemId: episodes[1].id, positionMs: 600000,
        durationMs: 2400000, completed: false, updatedAt: 5 }];
    app._playItem(episodes[0].id);
    await h.until(function () { return window._plays.length === 1; });
    window._listeners.onTime(2390000, 2400000);
    window._listeners.onComplete();
    check('a contagem comeca', Boolean(app._nextEpisodeTargetForTest()));
    h.press(window, 'ENTER');
    await h.until(function () { return window._plays.length === 2; });
    check('OK toca o episodio, sem perguntar atras de uma tela escondida',
        window._plays.length === 2 && state.screen === 'SHELL' && playing(window));
    check('e a partir de onde ele tinha parado',
        window._plays.length === 2 && window._plays[1].positionMs === 600000);
    check('o painel da contagem sai', h.select(window, '#player-next-panel').hidden);

    h.section('A contagem nao sobrevive a saida da TV');
    window._listeners.onTime(2390000, 2400000);
    window._listeners.onComplete();
    h.setHidden(window, true);
    check('nada fica contando por baixo', !app._nextEpisodeTargetForTest() && !playing(window));
    h.setHidden(window, false);

    h.section('A previa do canal');
    window._plays = [];
    state.preferences.livePreview = true;
    h.show(window, 'LIVE');
    await h.until(function () {
        return window.document.querySelectorAll('[data-action="live-details"]').length > 1;
    });
    check('a moldura fica fora do overlay do player, que esta escondido',
        !h.select(window, '#player-overlay #live-preview') && Boolean(h.select(window, '#live-preview')));
    cards = window.document.querySelectorAll('[data-action="live-details"]');
    app._schedulePreview(cards[0]);
    await h.until(function () { return window._plays.length === 1; });
    check('o video e pedido no tamanho da moldura',
        window._plays.length === 1 && Boolean(window._plays[0].rect) &&
        window._plays[0].rect.width === 480 && window._plays[0].rect.height === 270);
    check('e a pagina abre um buraco para ele',
        window.document.body.classList.contains('previewing') && !h.select(window, '#live-preview').hidden);
    window._listeners.onSubtitle('legenda', 1000);
    window._listeners.onStatus('PREPARING');
    window._listeners.onError({ code: 'PLAYBACK_CONNECTION' });
    check('um canal fora do ar so perde a previa',
        h.select(window, '#player-overlay').hidden && h.select(window, '#player-error-panel').hidden &&
        h.select(window, '#live-preview').hidden && !window.document.body.classList.contains('previewing'));
    app._schedulePreview(cards[0]);
    await h.pause(1700);
    check('e um redesenho sobre ele nao tenta outra vez', window._plays.length === 1);
    app._schedulePreview(cards[1]);
    await h.until(function () { return window._plays.length === 2; });
    check('mover o foco volta a dar previa', window._plays.length === 2);
    window.close();
}

h.run(async function () {
    await m3uSuite();
    await lifecycleSuite();
});
