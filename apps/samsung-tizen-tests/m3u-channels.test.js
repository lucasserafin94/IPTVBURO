/*
  Channels of an M3U list: which rows are channels, a channel that the list
  repeats in several groups, and what 4.5.0 had stored for both.
*/
'use strict';

var app = require('./app-harness.js');
var check = app.check;
var SOURCE = 'lista';

function line(name, group, url, tvgId) {
    return '#EXTINF:-1' + (tvgId ? ' tvg-id="' + tvgId + '"' : '') + ' group-title="' + group + '",' + name + '\n' + url;
}
function playlist(lines) { return ['#EXTM3U'].concat(lines).join('\n'); }

app.run(async function () {
    var window = await app.open();
    var domain = window.BuroDomain;
    var m3u = window.BuroM3u;
    var state = window.BuroApp.state;
    function parse(lines) { return m3u.parse(playlist(lines), SOURCE).entries; }
    function typeOf(group, url) { return parse([line('Título', group, url)])[0].item.contentType; }

    app.section('O que é canal');
    var stream = 'https://example.test/u/1.ts';
    check('grupos de canais que falam de filmes e séries são canais',
        ['Canais | Filmes e Series', 'TV Filmes', '★ Canais Filmes', 'Live Movies', 'Ao Vivo - Filmes', 'CANAL Series']
            .every(function (group) { return typeOf(group, stream) === 'LIVE'; }));
    check('o endereço /live/ decide antes do grupo', typeOf('Movies HD', 'https://example.test/live/u/1.m3u8') === 'LIVE');
    check('e /movie/, /vod/ e /series/ também', typeOf('Canais', 'https://example.test/movie/u/1.ts') === 'MOVIE' &&
        typeOf('TV', 'https://example.test/vod/u/1.m3u8') === 'MOVIE' && typeOf('Canais', 'https://example.test/series/u/1.ts') === 'SERIES');
    check('um arquivo de vídeo não vira canal', typeOf('TV Filmes', 'https://example.test/u/1.mp4?a=1') === 'MOVIE');
    check('filmes servidos em ts ou m3u8 continuam filmes', typeOf('Filmes 2024', stream) === 'MOVIE' &&
        typeOf('Séries | Drama', 'https://example.test/u/1.m3u8') === 'SERIES' && typeOf('TV Series', stream) === 'SERIES');
    check('"Televisão" e "Canalhas" não são a palavra tv nem canal', typeOf('Canalhas Filmes', stream) === 'MOVIE');

    app.section('Canal repetido em vários grupos');
    var open = line('Globo SP', 'Abertos', 'https://example.test/live/a.ts', 'globo.br');
    var fhd = line('Globo SP', 'FHD', 'https://example.test/live/b.ts', 'globo.br');
    var other = line('SBT', 'Abertos', 'https://example.test/live/c.ts', 'sbt.br');
    var rows = parse([open, other, fhd]);
    var stored = domain.id('item', SOURCE + ':globo.br:Globo SP');
    check('cada grupo tem o seu', rows[0].item.id !== rows[2].item.id && rows[0].item.categoryId !== rows[2].item.categoryId);
    check('o primeiro mantém o id que os favoritos conhecem', rows[0].item.id === stored);
    var grown = parse([line('Novo', 'FHD', 'https://example.test/live/n.ts', 'novo.br'), open, other, fhd]);
    check('um canal novo na lista não muda o do segundo', grown[3].item.id === rows[2].item.id);
    check('o mesmo canal repetido no mesmo grupo continua um só', parse([open, open])[1].item.id === stored);

    app.section('O que já estava guardado');
    /* 4.5.0 read "Canais | Filmes" as films. */
    var channel = line('Telecine', 'Canais | Filmes', 'https://example.test/u/7.ts');
    var name = 'MOVIE\nCanais | Filmes\nTelecine';
    var oldProvider = 'm3u-' + domain.stableHash(name + '\n1') + '-' + domain.stableHash('m3u\n' + name + '\n1');
    var oldCategory = { id: domain.id('category', SOURCE + ':MOVIE:Canais | Filmes'), sourceId: SOURCE,
        providerCategoryId: 'x', name: 'Canais | Filmes', contentType: 'MOVIE', sortOrder: 0 };
    var row = domain.createItem({ sourceId: SOURCE, providerItemId: oldProvider, name: 'Telecine',
        categoryId: oldCategory.id, contentType: 'MOVIE', sortOrder: 0, addedAt: 1000,
        locator: { kind: 'm3u-index', entryIndex: 0, extension: 'ts', tvgId: null } });
    var globo = domain.createItem({ sourceId: SOURCE, providerItemId: 'globo.br', name: 'Globo SP',
        categoryId: oldCategory.id, contentType: 'MOVIE', sortOrder: 1, addedAt: 1000,
        locator: { kind: 'm3u-index', entryIndex: 1, extension: 'ts', tvgId: 'globo.br' } });
    var list = [channel, open, fhd];
    var fresh = parse(list);
    check('sem o catálogo, o id antigo ainda leva ao canal',
        m3u.movedItems([], fresh)[row.id].item.id === fresh[0].item.id);

    await app.seed(window, { sources: [Object.assign(app.source(SOURCE), { type: 'REMOTE_M3U' })], categories: [oldCategory], rows: [row, globo] });
    var profile = state.activeProfile.id;
    var favorites = [row, globo].map(function (item) {
        return { id: domain.id('favorite', profile + ':' + item.id), profileId: profile, itemId: item.id, createdAt: 5 };
    });
    await app.call(window, 'putBatch', ['favorites', favorites]);
    await app.call(window, 'secureSave', [SOURCE, { url: 'https://example.test/list.m3u' }]);
    state.favorites = favorites.slice();
    window.BuroNetwork.text = function (options, success) { success(playlist(list)); return { abort: function () {} }; };
    app.show(window, 'HOME');
    var before = state.sources[0];
    app.activate(window, '[data-action="active-source-refresh"]');
    await app.until(function () { return state.sources[0] !== before; });
    var kept = (await app.call(window, 'all', ['favorites'])).map(function (favorite) { return favorite.itemId; }).sort();
    check('atualizar a fonte leva o favorito ao canal, em Ao vivo',
        kept.join() === [fresh[0].item.id, stored].sort().join() &&
        (await app.call(window, 'all', ['items'])).every(function (item) { return item.contentType === 'LIVE'; }));

    window._opened = [];
    window.BuroPlayer.play = function (url) { window._opened.push(url); };
    async function plays(group) {
        var wanted = fresh.filter(function (entry) { return entry.group === group; })[0].item;
        var button = window.document.createElement('button');
        window._opened = [];
        /* The list has moved since: only the id says which copy it is. */
        state.items.forEach(function (item) { if (item.id === wanted.id) { item.locator.entryIndex = 0; } });
        button.setAttribute('data-action', 'play');
        button.setAttribute('data-id', wanted.id);
        window.BuroApp._activate(button);
        await app.until(function () { return window._opened.length > 0; });
        return window._opened[0];
    }
    check('e cada cópia toca o endereço do seu grupo',
        await plays('FHD') === 'https://example.test/live/b.ts' && await plays('Abertos') === 'https://example.test/live/a.ts');
    window.close();
});
