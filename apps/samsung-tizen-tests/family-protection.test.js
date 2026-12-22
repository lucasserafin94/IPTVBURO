/*
  The PIN protects what it says it protects, and a Kids profile sees what the
  same list shows in a Kids profile on Windows and Android.
*/
'use strict';

var app = require('./app-harness.js');
var check = app.check;
var source = app.source('casa');

function categories() {
    return [
        app.category('casa', 'neutra', 'Filmes', 'MOVIE'),
        app.category('casa', 'adulta', 'Adultos', 'MOVIE'),
        app.category('casa', 'terror', 'Filmes | Terror', 'MOVIE'),
        app.category('casa', 'series', 'Séries', 'SERIES')
    ];
}

/* jsdom has no Web Crypto: the comparison is replaced, the screens are not. */
async function open(options) {
    var window = await app.open();
    var state = window.BuroApp.state;
    var kids = { id: 'kids', name: 'Crianças', avatarKey: 'gold', isKids: true, sourceId: 'casa', createdAt: 2 };
    var rows = [
        app.item(window, 'casa', 'neutra', 'MOVIE', '1', 'Aventura na floresta'),
        app.item(window, 'casa', 'neutra', 'MOVIE', '2', 'XXX Proibido'),
        app.item(window, 'casa', 'terror', 'MOVIE', '3', 'Casa assombrada'),
        app.item(window, 'casa', 'series', 'SERIES', '4', 'Hentai collection')
    ];
    var episode = app.item(window, 'casa', rows[3].id, 'EPISODE', '5', 'S01E01');
    window.BuroXtream.loadItems = function () { return { abort: function () {} }; };
    window.BuroGuard.matches = function (value, record, success) { success(value === '2468'); };
    await app.seed(window, { sources: [source], categories: categories(), rows: rows });
    await app.call(window, 'put', ['items', episode]);
    state.items.push(episode);
    await app.call(window, 'put', ['profiles', kids]);
    state.profiles.push(kids);
    state.favorites = [];
    if (!options || options.pin !== false) { state.preferences.parentalPin = { salt: 's', hash: 'h' }; }
    return window;
}

function enter(window, pin) {
    app.select(window, '#unlock-pin').value = pin;
    app.activate(window, '[data-action="pin-unlock"]');
}

async function looseningAsksForThePin() {
    var window = await open();
    var state = window.BuroApp.state;
    var locked = '[data-action="category-locked"][data-id="neutra"]';
    var hidden = '[data-action="category-hidden"][data-id="neutra"]';
    app.section('Afrouxar a proteção pede o PIN');
    app.show(window, 'SETTINGS');
    app.activate(window, '[data-action="toggle-adult-lock"]');
    check('desligar o bloqueio adulto pede o PIN em vez de o desligar',
        state.screen === 'PIN_UNLOCK' && state.preferences.lockAdultCategories === true);
    enter(window, '1111');
    check('um PIN errado não muda nada', state.screen === 'PIN_UNLOCK' && state.preferences.lockAdultCategories === true);
    enter(window, '2468');
    check('o PIN certo desliga e volta aos ajustes',
        state.preferences.lockAdultCategories === false && state.screen === 'SHELL' && state.section === 'SETTINGS');
    app.activate(window, '[data-action="toggle-adult-lock"]');
    check('voltar a ligar é livre', state.preferences.lockAdultCategories === true && state.screen === 'SHELL');

    app.activate(window, '[data-action="category-settings"]');
    app.activate(window, locked);
    app.activate(window, hidden);
    check('bloquear e ocultar uma categoria é livre',
        state.preferences.lockedCategoryIds.join() === 'neutra' && state.preferences.hiddenCategoryIds.join() === 'neutra');
    app.activate(window, locked);
    check('desbloquear pede o PIN', state.screen === 'PIN_UNLOCK' && state.preferences.lockedCategoryIds.join() === 'neutra');
    app.press(window, 'RETURN');
    check('desistir deixa a categoria bloqueada',
        state.screen === 'CATEGORY_SETTINGS' && state.preferences.lockedCategoryIds.join() === 'neutra');
    app.activate(window, hidden);
    check('mostrar uma categoria oculta pede o PIN',
        state.screen === 'PIN_UNLOCK' && state.preferences.hiddenCategoryIds.join() === 'neutra');
    enter(window, '2468');
    check('e com ele a categoria volta', !state.preferences.hiddenCategoryIds.length && state.screen === 'CATEGORY_SETTINGS');
    window.close();
}

async function leavingKids() {
    var window = await open();
    var state = window.BuroApp.state;
    app.section('Sair do perfil Kids');
    state.unlockedCategoryIds = { adulta: true };
    app.show(window, 'PROFILES');
    app.activate(window, '[data-action="select-profile"][data-id="kids"]');
    check('entrar no perfil Kids é livre e volta a trancar o que estava aberto',
        state.activeProfile.id === 'kids' && !state.unlockedCategoryIds.adulta);
    app.show(window, 'PROFILES');
    app.activate(window, '[data-action="select-profile"][data-id="perfil"]');
    check('sair dele pede o PIN', state.screen === 'PIN_UNLOCK' && state.activeProfile.id === 'kids');
    app.press(window, 'RETURN');
    app.show(window, 'PROFILES');
    app.activate(window, '[data-action="profile-edit"][data-id="kids"]');
    app.activate(window, '[data-action="kids-toggle"]');
    app.activate(window, '[data-action="profile-save"]');
    check('tirar a marca Kids pede o PIN', state.screen === 'PIN_UNLOCK' && state.activeProfile.isKids);
    enter(window, '2468');
    await app.until(function () { return state.screen === 'SHELL'; });
    check('e com ele o perfil é guardado', state.activeProfile.id === 'kids' && !state.activeProfile.isKids);
    window.close();

    window = await open({ pin: false });
    state = window.BuroApp.state;
    app.show(window, 'PROFILES');
    app.activate(window, '[data-action="select-profile"][data-id="kids"]');
    app.show(window, 'PROFILES');
    app.activate(window, '[data-action="select-profile"][data-id="perfil"]');
    check('sem PIN configurado nada muda', state.activeProfile.id === 'perfil' && state.screen === 'SHELL');
    window.close();
}

async function kidsCatalogue() {
    var window = await open({ pin: false });
    var state = window.BuroApp.state;
    var guard = window.BuroGuard;
    var blocked = ['HENTAI', 'SEXO', 'Eróticos', 'Ero\u0301tica', 'TERROR', 'Filmes | Suspense', 'Thrillers', 'Filmes+18', '18+', 'XXX+18'];
    var shown = ['Lançamentos 2018+', '+180 canais', 'Essex', 'Exterminador', 'Território', 'Erro fatal', 'Desenhos', ''];
    app.section('O que um perfil Kids vê');
    check('esconde os mesmos nomes que o Windows e o Android',
        blocked.every(function (name) { return !guard.categoryVisible({ id: 'x', name: name }, {}, true); }));
    check('e não esconde o que só se parece',
        shown.every(function (name) { return guard.categoryVisible({ id: 'x', name: name }, {}, true); }));
    check('um adulto continua a ver terror, e sem PIN',
        guard.categoryVisible({ id: 'x', name: 'Terror' }, {}, false) &&
        !guard.requiresPin({ id: 'x', name: 'Terror' }, { parentalPin: {}, lockAdultCategories: true }));

    app.show(window, 'MOVIES');
    await app.until(function () { return app.names(window, '.content').indexOf('Casa assombrada') >= 0; });
    app.show(window, 'PROFILES');
    app.activate(window, '[data-action="select-profile"][data-id="kids"]');
    app.show(window, 'MOVIES');
    await app.until(function () { return app.names(window, '.content').indexOf('Aventura na floresta') >= 0; });
    check('a biblioteca do perfil Kids não herda a do adulto nem mostra títulos impróprios',
        app.names(window, '.content').indexOf('Aventura na floresta') >= 0 &&
        app.names(window, '.content').indexOf('Casa assombrada') < 0 &&
        app.names(window, '.content').indexOf('Proibido') < 0);
    window.BuroApp._openCategory('neutra');
    await app.until(function () { return state.screenData && state.screenData.kind === 'category'; });
    check('dentro de uma categoria neutra, o título impróprio também não aparece',
        app.names(window, '.content').indexOf('Aventura na floresta') >= 0 &&
        app.names(window, '.content').indexOf('Proibido') < 0);
    state.favorites = [{ id: 'f', profileId: 'kids', itemId: state.items.filter(function (row) {
        return row.contentType === 'EPISODE';
    })[0].id, createdAt: 1 }];
    app.show(window, 'MY_BURO');
    check('nem um episódio cuja série não é para crianças', app.names(window, '.content').indexOf('S01E01') < 0);
    app.show(window, 'SETTINGS');
    app.activate(window, '[data-action="category-settings"]');
    check('nem os nomes das categorias nos ajustes',
        app.names(window, '.guard-list').indexOf('Filmes') >= 0 && app.names(window, '.guard-list').indexOf('Terror') < 0);
    window.close();
}

app.run(async function () {
    await looseningAsksForThePin();
    await leavingKids();
    await kidsCatalogue();
});
