/*
  The guide driven by the remote control: arrows choose a channel, OK plays it.

  live-guide.test.js only looks for names in the source, and those names were
  there while no key reached them. Here the keys are pressed.
*/
'use strict';

var h = require('./app-harness');
var check = h.check;

function epg(title) {
    var now = Math.floor(Date.now() / 1000);
    return [{ title: title, description: '', startEpochSeconds: now - 600, endEpochSeconds: now + 3000 }];
}

function channels(window, sourceId, categoryId, count, extra) {
    var rows = [];
    var index;
    var name;
    for (index = 1; index <= count; index += 1) {
        name = 'Canal ' + (index < 10 ? '0' : '') + index;
        rows.push(h.item(window, sourceId, categoryId, 'LIVE', 'k' + index, name, extra ? extra(index) : null));
        rows[rows.length - 1].sortOrder = index;
    }
    return rows;
}

function selected(window) {
    var element = h.select(window, '.guide-channel.selected strong');
    return element ? element.textContent : null;
}

function panel(window) {
    var element = h.select(window, '.guide-panel');
    return element ? element.textContent : '';
}

async function keys() {
    var window = await h.open();
    var asked = [];
    var rows = channels(window, 'xt', 'cat', 30);
    var before;
    h.section('As setas escolhem o canal e o OK assiste');
    window.BuroXtream.loadLiveEpg = function (secret, channel, success) {
        asked.push(channel.name);
        setTimeout(function () { success(epg('Programa de ' + channel.name)); }, 0);
    };
    await h.seed(window, {
        sources: [h.source('xt')], categories: [h.category('xt', 'cat', 'Abertos', 'LIVE')],
        rows: rows, inMemory: [], section: 'GUIDE'
    });
    await h.until(function () { return selected(window) && panel(window).indexOf('Programa de') >= 0; });
    before = selected(window);
    window.BuroApp._focusAction('guide-focus');
    h.press(window, 'DOWN');
    check('a seta para baixo escolhe o canal seguinte', Boolean(before) && selected(window) !== before);
    check('a programação dele aparece', await h.until(function () {
        return panel(window).indexOf('Programa de ' + selected(window)) >= 0;
    }));
    check('os vizinhos ficam em mãos', await h.until(function () { return asked.length >= 5; }));
    check('o foco continua na lista de canais',
        Boolean(h.select(window, '.guide-channel.focused')));
    h.press(window, 'ENTER');
    check('o OK toca o canal', await h.until(function () { return window._plays.length === 1; }));

    h.section('A lista passa da primeira página');
    h.show(window, 'GUIDE');
    check('há botões de página', Boolean(h.select(window, '.guide-channels [data-action="catalogue-page-next"]')));
    before = h.names(window, '.guide-channel strong');
    h.activate(window, '.guide-channels [data-action="catalogue-page-next"]');
    check('a segunda página traz outros canais', await h.until(function () {
        var now = h.names(window, '.guide-channel strong');
        return now && now !== before && now.split('|').length === 9;
    }));

    h.section('A busca da aba Ao Vivo não esconde canais do guia');
    h.show(window, 'LIVE');
    await h.until(function () { return h.select(window, '#catalogue-query'); });
    h.select(window, '#catalogue-query').value = 'Canal 07';
    h.select(window, '#catalogue-query').dispatchEvent(new window.Event('input', { bubbles: true }));
    await h.until(function () { return window.document.querySelectorAll('.media-card').length === 1; });
    check('a busca filtrou a aba', window.document.querySelectorAll('.media-card').length === 1);
    h.show(window, 'GUIDE');
    await h.pause(80);
    check('o guia continua completo', window.document.querySelectorAll('.guide-channel').length > 1);
    window.close();
}

async function playlistGuide() {
    var window = await h.open();
    var downloads = 0;
    var answer = null;
    var rows = channels(window, 'm3u', 'cat', 6, function (index) {
        return { locator: { kind: 'm3u', contentType: 'LIVE', providerItemId: 'k' + index,
            tvgId: index === 6 ? '' : 'canal.' + index } };
    });
    var now = Math.floor(Date.now() / 1000);
    function stamp(epoch) { return new Date(epoch * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000'; }
    h.section('Uma lista M3U usa o XMLTV dela, lido uma vez');
    window.BuroXtream.loadLiveEpg = function () { throw new Error('não é Xtream'); };
    window.BuroNetwork.text = function (request, success) {
        downloads += 1;
        answer = function () {
            success('<tv>' + [1, 2, 3, 4].map(function (index) {
                return '<programme start="' + stamp(now - 600) + '" stop="' + stamp(now + 3000) +
                    '" channel="canal.' + index + '"><title>Programa ' + index + '</title></programme>';
            }).join('') + '</tv>');
        };
        return { abort: function () {} };
    };
    await h.seed(window, {
        sources: [h.source('m3u', 'REMOTE_M3U')], categories: [h.category('m3u', 'cat', 'Abertos', 'LIVE')],
        rows: rows, secrets: { m3u: { url: 'https://lists.test/a.m3u', epgUrls: ['https://guide.test/epg.xml'] } },
        section: 'GUIDE'
    });
    await h.until(function () { return h.select(window, '.guide-channel'); });
    window.BuroApp._focusAction('guide-focus');
    h.press(window, 'DOWN');
    h.press(window, 'DOWN');
    await h.until(function () { return answer; });
    await h.pause(60);
    if (answer) { answer(); }
    check('a programação do canal em foco aparece', await h.until(function () {
        return /Programa \d/.test(panel(window));
    }));
    check('o arquivo foi baixado uma vez para todos', downloads === 1);

    h.section('Um canal sem programação diz isso, em vez de carregar para sempre');
    Array.prototype.some.call(window.document.querySelectorAll('.guide-channel'), function () {
        if (selected(window) === 'Canal 05') { return true; }
        h.press(window, 'DOWN');
        return false;
    });
    check('o canal fora do arquivo responde que não há programação', await h.until(function () {
        return panel(window).indexOf('Este canal não enviou programação.') >= 0;
    }));
    check('e o arquivo não é baixado outra vez', downloads === 1);
    window.close();
}

async function portal() {
    var window = await h.open();
    h.section('Um portal também sai do carregando');
    await h.seed(window, {
        sources: [h.source('st', 'STALKER')], categories: [h.category('st', 'cat', 'Abertos', 'LIVE')],
        rows: channels(window, 'st', 'cat', 2), section: 'GUIDE'
    });
    check('o painel responde', await h.until(function () {
        return panel(window).indexOf('Este canal não enviou programação.') >= 0;
    }));
    window.close();
}

h.run(async function () {
    await keys();
    await playlistGuide();
    await portal();
});
