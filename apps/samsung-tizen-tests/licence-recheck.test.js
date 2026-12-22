/*
  A TV on the lock screen finds out that the customer has paid: by the button,
  when the application comes back to the front, and by itself from time to time.
*/
'use strict';

var app = require('./app-harness.js');
var check = app.check;
var POLL = 30 * 1000;

async function locked() {
    var window = await app.open();
    var original = window.setTimeout;
    window._decision = { allowed: false, reason: 'EXPIRED' };
    window._validations = [];
    window._polls = [];
    window.setTimeout = function (callback, delay) {
        if (delay === POLL) { window._polls.push(callback); }
        return original.apply(window, arguments);
    };
    window.BuroLicense.decide = function () { return window._decision; };
    window.BuroLicense.validate = function (done, failed) { window._validations.push({ done: done, failed: failed }); };
    window.BuroXtream.loadItems = function () { return { abort: function () {} }; };
    await app.seed(window, { sources: [app.source('casa')],
        categories: [app.category('casa', 'filmes', 'Filmes', 'MOVIE')], rows: [] });
    return window;
}

function pay(window) { window._decision = { allowed: true, trial: false }; }

app.run(async function () {
    var window = await locked();
    var state = window.BuroApp.state;
    var before;
    app.section('Pagar com a TV bloqueada');
    check('a tela de bloqueio oferece verificar outra vez',
        state.screen === 'LICENCE' && Boolean(app.select(window, '[data-action="licence-check"]')));
    app.activate(window, '[data-action="licence-check"]');
    app.activate(window, '[data-action="licence-check"]');
    check('premir pergunta ao servidor uma vez, e diz que está a verificar', window._validations.length === 1 &&
        app.select(window, '[data-action="licence-check"]').textContent === window.BuroI18n.t('licenceChecking'));
    window._validations[0].done({});
    check('sem pagamento a tela fica, e explica',
        state.screen === 'LICENCE' && !window.document.getElementById('toast').hidden &&
        app.select(window, '[data-action="licence-check"]').textContent === window.BuroI18n.t('licenceCheck'));

    before = app.select(window, '#licence-key');
    window._polls[window._polls.length - 1]();
    check('a TV pergunta sozinha', window._validations.length === 2);
    window._validations[1].done({});
    check('e nada mudando não redesenha: o campo da chave é o mesmo', app.select(window, '#licence-key') === before);
    app.setHidden(window, true);
    check('escondida não pergunta', window._validations.length === 2);
    app.setHidden(window, false);
    check('ao voltar à frente pergunta', window._validations.length === 3);
    window._validations[2].failed({ code: 'NETWORK_ERROR' });
    check('sem rede fica como está, em silêncio',
        state.screen === 'LICENCE' && app.select(window, '#licence-key') === before);
    window._polls[window._polls.length - 1]();
    pay(window);
    window._validations[3].done({});
    check('depois de pagar a TV abre sozinha', state.screen === 'SHELL' && state.section === 'HOME');
    window._polls[window._polls.length - 1]();
    app.setHidden(window, true);
    app.setHidden(window, false);
    check('e deixa de perguntar', window._validations.length === 4);

    app.section('Tela de licença aberta por escolha');
    window._decision = { allowed: false, reason: 'NEEDS_VERIFICATION' };
    app.show(window, 'SETTINGS');
    before = window._polls.length;
    app.activate(window, '[data-action="licence-activate"]');
    check('não consulta sozinha', state.screen === 'LICENCE' && window._polls.length === before);
    app.activate(window, '[data-action="licence-check"]');
    pay(window);
    window._validations[4].done({});
    check('e continua aberta quando a verificação dá certo', state.screen === 'LICENCE');
    app.press(window, 'RETURN');
    check('de onde se sai com Return', state.screen === 'SHELL' && state.section === 'SETTINGS');
    window.close();
});
