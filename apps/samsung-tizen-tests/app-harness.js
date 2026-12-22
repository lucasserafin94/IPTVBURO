/*
  Shared start-up for the tests that drive the real application.

  It loads index.html and its scripts into jsdom with an in-memory database and
  secure store, and replaces AVPlay by something that only takes notes: AVPlay
  does not exist outside a TV, and these tests measure what the application asks
  of it.
*/
'use strict';

var fs = require('fs');
var path = require('path');
var JSDOM = require('jsdom').JSDOM;
var VirtualConsole = require('jsdom').VirtualConsole;
var fakeIndexedDb = require('fake-indexeddb');

var APP_DIR = path.resolve(__dirname, '..', 'samsung-tizen');
var passed = 0;
var failures = [];

function check(label, condition) {
    if (condition) { passed += 1; process.stdout.write('  ok    ' + label + '\n'); }
    else { failures.push(label); process.stdout.write('  FALHA ' + label + '\n'); }
}

function section(title) { process.stdout.write('\n' + title + '\n'); }

function pause(milliseconds) {
    return new Promise(function (resolve) { setTimeout(resolve, milliseconds); });
}

/* Answers false on a timeout instead of throwing, so that a failed expectation
   is reported by the `check` that names it. */
async function until(predicate, timeoutMs) {
    var started = Date.now();
    while (Date.now() - started < (timeoutMs || 4000)) {
        if (predicate()) { return true; }
        await pause(10);
    }
    return Boolean(predicate());
}

async function open() {
    var html = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
    var pattern = /<script src="([^"]+)"><\/script>/g;
    var secureData = {};
    var match;
    var dom = new JSDOM(html, {
        runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://iptvburo.test/',
        virtualConsole: new VirtualConsole()
    });
    var window = dom.window;
    window.indexedDB = new fakeIndexedDb.IDBFactory();
    window.localStorage.setItem('iptvburo.preferences.v1', JSON.stringify({
        language: 'pt-BR', languageSelected: true, acceptedLegal: true
    }));
    window.tizen = {
        keymanager: {
            getDataAliasList: function () { return Object.keys(secureData).map(function (name) { return { name: name }; }); },
            saveData: function (name, value, password, success) { secureData[name] = value; success(); },
            getData: function (alias) { return secureData[alias.name]; },
            removeData: function (alias) { delete secureData[alias.name]; }
        },
        tvinputdevice: { registerKey: function () {} },
        application: { getCurrentApplication: function () { return { exit: function () {} }; } }
    };
    while ((match = pattern.exec(html)) !== null) {
        window.eval(fs.readFileSync(path.join(APP_DIR, match[1]), 'utf8'));
    }
    window._secure = secureData;
    window._plays = [];
    window._stops = 0;
    window.BuroPlayer.setListeners = (function (original) {
        return function (listeners) { window._listeners = listeners; original(listeners); };
    }(window.BuroPlayer.setListeners));
    window.BuroPlayer.play = function (url, positionMs, isLive, rect) {
        window._plays.push({ url: url, positionMs: positionMs, isLive: isLive, rect: rect });
    };
    window.BuroPlayer.stop = function () { window._stops += 1; };
    window.BuroApp.init();
    await until(function () { return window.BuroApp.state.ready && window.BuroApp.state.screen !== 'BOOT'; }, 15000);
    return window;
}

function call(window, method, args) {
    return new Promise(function (resolve, reject) {
        window.BuroStorage[method].apply(window.BuroStorage, args.concat([resolve, reject]));
    });
}

function press(window, name) {
    var keyCode = window.BuroKeys.CODES[name];
    var event;
    if (!keyCode) { throw new Error('tecla desconhecida: ' + name); }
    event = new window.KeyboardEvent('keydown', { keyCode: keyCode, bubbles: true });
    Object.defineProperty(event, 'keyCode', { get: function () { return keyCode; } });
    window.document.dispatchEvent(event);
}

function setHidden(window, hidden) {
    Object.defineProperty(window.document, 'hidden', { configurable: true, get: function () { return hidden; } });
    Object.defineProperty(window.document, 'visibilityState', {
        configurable: true, get: function () { return hidden ? 'hidden' : 'visible'; }
    });
    window.document.dispatchEvent(new window.Event('visibilitychange'));
}

function source(id, type) {
    return { id: id, name: 'Fonte ' + id, type: type || 'XTREAM', channelCount: 0, createdAt: 1, updatedAt: null };
}

function category(sourceId, id, name, contentType) {
    return { id: id, sourceId: sourceId, providerCategoryId: id, name: name, contentType: contentType, sortOrder: 0 };
}

/* `extra` overrides any field, the locator included. */
function item(window, sourceId, categoryId, contentType, key, name, extra) {
    var values = {
        sourceId: sourceId, providerItemId: key, name: name, categoryId: categoryId,
        contentType: contentType, sortOrder: 0, year: 2024,
        locator: { kind: 'xtream', contentType: contentType, providerItemId: key,
            extension: contentType === 'LIVE' ? 'ts' : 'mp4' }
    };
    Object.keys(extra || {}).forEach(function (field) { values[field] = extra[field]; });
    return window.BuroDomain.createItem(values);
}

/*
  Puts one or more sources in the database and in memory, with the first one
  active. `rows` go to the database only; `state.items` keeps what `inMemory`
  says, because on a large list most titles are not in memory.
*/
async function seed(window, options) {
    var state = window.BuroApp.state;
    var profile = { id: 'perfil', name: 'Casa', avatarKey: 'gold', isKids: false,
        sourceId: options.sources[0].id, createdAt: 1 };
    var index;
    var current;
    for (index = 0; index < options.sources.length; index += 1) {
        current = options.sources[index];
        await call(window, 'replaceSourceCatalogue', [
            current,
            options.categories.filter(function (row) { return row.sourceId === current.id; }),
            options.rows.filter(function (row) { return row.sourceId === current.id; }),
            true
        ]);
        await call(window, 'secureSave', [current.id, (options.secrets || {})[current.id] || {
            server: 'https://provider.test', username: 'usuario', password: 'senha'
        }]);
    }
    await call(window, 'put', ['profiles', profile]);
    state.sources = options.sources.slice();
    state.categories = options.categories.slice();
    state.items = (options.inMemory || options.rows).slice();
    state.profiles = [profile];
    state.activeProfile = profile;
    state.activeSource = options.sources[0];
    state.progress = [];
    show(window, options.section || 'HOME');
    return profile;
}

function show(window, sectionName, screenData) {
    var state = window.BuroApp.state;
    state.screen = 'SHELL';
    state.section = sectionName;
    state.screenData = screenData || null;
    window.BuroApp.render();
}

function select(window, selector) { return window.document.querySelector(selector); }

function names(window, selector) {
    return Array.prototype.slice.call(window.document.querySelectorAll(selector)).map(function (element) {
        return element.textContent;
    }).join('|');
}

function activate(window, selector) {
    var element = select(window, selector);
    if (!element) { return false; }
    window.BuroApp._activate(element);
    return true;
}

function finish() {
    process.stdout.write('\n');
    if (failures.length) {
        process.stdout.write(failures.length + ' falha(s); ' + passed + ' passaram\n');
        failures.forEach(function (label) { process.stdout.write(' - ' + label + '\n'); });
        process.exit(1);
    }
    process.stdout.write('Todos os ' + passed + ' testes passaram.\n');
    process.exit(0);
}

/* Runs the suite and always ends the process: the application keeps clocks that
   would hold it open. */
function run(suite) {
    suite().then(finish, function (error) {
        process.stderr.write('Falha na suite: ' + error.stack + '\n');
        process.exit(1);
    });
}

module.exports = {
    APP_DIR: APP_DIR, check: check, section: section, pause: pause, until: until, open: open, call: call,
    press: press, setHidden: setHidden, source: source, category: category, item: item, seed: seed,
    show: show, select: select, names: names, activate: activate, run: run
};
