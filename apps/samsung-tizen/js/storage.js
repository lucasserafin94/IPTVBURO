/* Persistence adapters. Sensitive values are accepted only by Tizen KeyManager. */
var BuroStorage = (function () {
    'use strict';

    var PREFERENCES_KEY = 'iptvburo.preferences.v1';
    var DB_NAME = 'iptvburo.catalog';
    /* v4 acrescenta o indice ordenado e paginavel de categoria. */
    var DB_VERSION = 4;
    var db = null;

    function searchRank(contentType) {
        if (contentType === 'MOVIE') { return 0; }
        if (contentType === 'SERIES') { return 1; }
        return 2;
    }

    function searchableItem(value) {
        var row = {};
        var order = Number(value && value.sortOrder);
        Object.keys(value || {}).forEach(function (key) { row[key] = value[key]; });
        row.searchName = BuroDomain.foldAccents(value && value.name || '');
        row.searchRank = searchRank(value && value.contentType);
        row.searchSort = isFinite(order) ? order : 0;
        return row;
    }

    function defaultPreferences() {
        return {
            acceptedLegal: false,
            language: 'pt-BR',
            languageSelected: false,
            activeProfileId: null,
            section: 'HOME',
            reducedMotion: false,
            /* Uma televisao que comeca a falar sozinha assim que se liga e pior
               que uma calada. O trailer arranca sempre em silencio; isto so diz
               se o som sobe depois de ele ja estar a tocar. */
            bannerTrailerSound: false,
            highContrast: false,
            reducedTransparency: false,
            hiddenCategoryIds: [],
            lockedCategoryIds: [],
            lockAdultCategories: true,
            parentalPin: null,
            subtitleSize: 'medium',
            subtitleColour: 'white',
            subtitleBackground: true,
            uses24HourClock: true,
            /* Igual ao Windows: listas reais repetem o mesmo filme por
               qualidade/dublagem. A visualizacao limpa e o padrao, sem apagar
               nenhuma linha do catalogo. */
            collapseDuplicateTitles: true,
            tmdbRegion: 'BR',
            /* Regiao por perfil, como no Windows. `tmdbRegion` permanece como
               compatibilidade de leitura para instalacoes anteriores. */
            tmdbRegionsByProfile: {},
            /* Os avisos do sino. Ficam nas preferências e não no IndexedDB
               porque são derivados: se sumirem, a próxima abertura reconstrói o
               digest do dia a partir dos lembretes. */
            /* O cache de capas no pendrive: desligado ate alguem ligar, porque
               depende de um aparelho que a pessoa precisa plugar. */
            artworkCacheEnabled: false,
            artworkCacheLimitMb: 512,
            notifications: []
        };
    }

    function loadPreferences() {
        var defaults = defaultPreferences();
        var raw;
        var parsed;
        var regions = {};
        try {
            raw = localStorage.getItem(PREFERENCES_KEY);
            parsed = raw ? JSON.parse(raw) : {};
        } catch (error) {
            parsed = {};
        }
        Object.keys(defaults).forEach(function (key) {
            if (parsed[key] !== undefined) { defaults[key] = parsed[key]; }
        });
        if (parsed.tmdbRegionsByProfile && typeof parsed.tmdbRegionsByProfile === 'object' &&
                !Array.isArray(parsed.tmdbRegionsByProfile)) {
            Object.keys(parsed.tmdbRegionsByProfile).forEach(function (profileId) {
                var region;
                if (profileId === '__proto__' || profileId === 'constructor' || profileId === 'prototype') { return; }
                region = String(parsed.tmdbRegionsByProfile[profileId] || '').toUpperCase();
                if (['BR', 'PT', 'US', 'DE', 'IT'].indexOf(region) >= 0) { regions[profileId] = region; }
            });
        } else if (parsed.activeProfileId) {
            /* A preferencia global antiga pertencia, na pratica, ao perfil que
               estava ativo. Migra-la evita trocar silenciosamente o pais. */
            regions[String(parsed.activeProfileId)] =
                ['BR', 'PT', 'US', 'DE', 'IT'].indexOf(String(parsed.tmdbRegion || '').toUpperCase()) >= 0 ?
                    String(parsed.tmdbRegion).toUpperCase() : 'BR';
        }
        defaults.tmdbRegionsByProfile = regions;
        defaults.tmdbRegion = ['BR', 'PT', 'US', 'DE', 'IT'].indexOf(String(defaults.tmdbRegion || '').toUpperCase()) >= 0 ?
            String(defaults.tmdbRegion).toUpperCase() : 'BR';
        return defaults;
    }

    function savePreferences(preferences) {
        var safe = defaultPreferences();
        Object.keys(safe).forEach(function (key) { safe[key] = preferences[key]; });
        safe.tmdbRegionsByProfile = preferences.tmdbRegionsByProfile &&
            typeof preferences.tmdbRegionsByProfile === 'object' && !Array.isArray(preferences.tmdbRegionsByProfile) ?
                preferences.tmdbRegionsByProfile : {};
        localStorage.setItem(PREFERENCES_KEY, JSON.stringify(safe));
    }

    function configureSchema(database, transaction, oldVersion) {
        var store;
        if (!database.objectStoreNames.contains('profiles')) {
            database.createObjectStore('profiles', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('sources')) {
            database.createObjectStore('sources', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('categories')) {
            store = database.createObjectStore('categories', { keyPath: 'id' });
            store.createIndex('bySource', 'sourceId', { unique: false });
            store.createIndex('bySourceType', ['sourceId', 'contentType'], { unique: false });
        }
        if (!database.objectStoreNames.contains('items')) {
            store = database.createObjectStore('items', { keyPath: 'id' });
            store.createIndex('bySource', 'sourceId', { unique: false });
            store.createIndex('byCategory', ['sourceId', 'categoryId'], { unique: false });
            store.createIndex('byCategoryOrder', ['sourceId', 'categoryId', 'searchSort', 'id'], { unique: false });
            store.createIndex('byType', ['sourceId', 'contentType'], { unique: false });
            store.createIndex('bySearchOrder', ['searchRank', 'searchSort', 'id'], { unique: false });
        } else if (transaction) {
            store = transaction.objectStore('items');
            if (!store.indexNames.contains('byCategoryOrder')) {
                store.createIndex('byCategoryOrder', ['sourceId', 'categoryId', 'searchSort', 'id'], { unique: false });
            }
            if (!store.indexNames.contains('bySearchOrder')) {
                store.createIndex('bySearchOrder', ['searchRank', 'searchSort', 'id'], { unique: false });
            }
            if (oldVersion < 2) {
                (function migrateSearchMetadata() {
                    var request = store.openCursor();
                    request.onsuccess = function (event) {
                        var cursor = event.target.result;
                        if (!cursor) { return; }
                        cursor.update(searchableItem(cursor.value));
                        cursor.continue();
                    };
                }());
            }
        }
        if (!database.objectStoreNames.contains('favorites')) {
            store = database.createObjectStore('favorites', { keyPath: 'id' });
            store.createIndex('byProfile', 'profileId', { unique: false });
        }
        if (!database.objectStoreNames.contains('progress')) {
            store = database.createObjectStore('progress', { keyPath: 'id' });
            store.createIndex('byProfile', 'profileId', { unique: false });
        }
        /*
          Lembretes (v3).

          Mesma forma de favorites/progress porque respondem à mesma pergunta:
          o que ESTE perfil marcou. A chave é a identidade de conteúdo, nunca o
          id da linha do catálogo — um lembrete costuma existir justamente para
          um título que ainda não está na lista, e uma nova importação troca
          todos os ids.

          Criar um store novo não precisa de migration de dados: quem vem da v2
          simplesmente ganha um store vazio, e nenhum registro existente é lido
          ou reescrito.
        */
        if (!database.objectStoreNames.contains('reminders')) {
            store = database.createObjectStore('reminders', { keyPath: 'id' });
            store.createIndex('byProfile', 'profileId', { unique: false });
        }
    }

    function open(success, failure) {
        var request;
        if (db) { success(db); return; }
        if (!window.indexedDB) { failure(new Error('INDEXED_DB_UNAVAILABLE')); return; }
        request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = function (event) {
            configureSchema(event.target.result, event.target.transaction, event.oldVersion || 0);
        };
        request.onsuccess = function (event) { db = event.target.result; success(db); };
        request.onerror = function () { failure(request.error || new Error('DATABASE_OPEN_FAILED')); };
    }

    function requestStore(storeName, mode, operation, success, failure) {
        open(function (database) {
            var transaction;
            var request;
            try {
                transaction = database.transaction([storeName], mode);
                request = operation(transaction.objectStore(storeName));
                request.onsuccess = function () { success(request.result); };
                request.onerror = function () { failure(request.error || new Error('DATABASE_REQUEST_FAILED')); };
            } catch (error) { failure(error); }
        }, failure);
    }

    function put(storeName, value, success, failure) {
        requestStore(storeName, 'readwrite', function (store) {
            return store.put(storeName === 'items' ? searchableItem(value) : value);
        }, success, failure);
    }

    /*
      Grava muitos registros de uma vez.

      O custo do IndexedDB está na transação, não no dado: gravar mil itens com
      uma transação cada leva cerca de vinte e cinco vezes mais tempo do que
      uma transação para o lote inteiro. Numa lista de vinte mil canais isso é
      a diferença entre um segundo e a TV parada por meio minuto — com o
      controle sem resposta, porque o JavaScript da TV é de uma thread só.

      Os lotes são fatiados em blocos: uma transação única para vinte mil
      registros mantém tudo pendente na memória até o commit, e a TV tem bem
      menos memória que um PC — onde estourar significa a aba morrer, não
      ficar lenta.

      Mil por bloco: medindo dez mil itens, blocos de 250 levaram 1149ms, de
      500 953ms, de 1000 887ms e de 2000 840ms. Depois de mil o ganho vira
      ruído e o pico de memória continua subindo, então é onde a curva se
      achata sem cobrar por isso.

      Entre blocos o controle volta ao navegador. Sem isso a gravação inteira
      vira um bloqueio contínuo, e o usuário vê a mesma tela congelada que
      queríamos evitar.
    */
    var BATCH_SIZE = 1000;

    /*
      Enfileira uma coleção grande dentro de uma transação que já existe sem
      colocar todos os `put()` na mesma tarefa JavaScript.

      O último request de cada bloco agenda o próximo enquanto a transação
      ainda está ativa. Assim o commit continua atômico — requisito das
      fotografias de catálogo — mas o navegador pode atender render/input
      entre eventos do IndexedDB. Não usar `setTimeout` aqui: ao devolver o
      controle sem request pendente o IndexedDB pode fechar a transação.
    */
    function putRowsInTransaction(store, rows, transform, done) {
        var values = rows || [];
        var index = 0;
        function queueChunk() {
            var end = Math.min(values.length, index + BATCH_SIZE);
            var lastRequest = null;
            while (index < end) {
                lastRequest = store.put(transform ? transform(values[index]) : values[index]);
                index += 1;
            }
            if (index >= values.length) { done(); return; }
            /* Há requests anteriores pendentes; a transação não pode fazer
               auto-commit antes deste callback enfileirar o bloco seguinte. */
            lastRequest.onsuccess = queueChunk;
        }
        if (!values.length) { done(); return; }
        queueChunk();
    }

    function putBatch(storeName, values, success, failure) {
        var items = values || [];
        var index = 0;

        if (!items.length) { success(0); return; }

        function writeChunk() {
            var chunk = items.slice(index, index + BATCH_SIZE);
            open(function (database) {
                var transaction;
                var store;
                var position;
                try {
                    transaction = database.transaction([storeName], 'readwrite');
                    store = transaction.objectStore(storeName);
                    for (position = 0; position < chunk.length; position += 1) {
                        store.put(storeName === 'items'
                            ? searchableItem(chunk[position])
                            : chunk[position]);
                    }
                    /*
                      Uma só espera por bloco: aguardar cada `put` individual
                      recriaria o custo por item que este método existe para
                      eliminar.
                    */
                    transaction.oncomplete = function () {
                        index += chunk.length;
                        if (index >= items.length) { success(index); return; }
                        window.setTimeout(writeChunk, 0);
                    };
                    transaction.onerror = function () {
                        failure(transaction.error || new Error('DATABASE_BATCH_FAILED'));
                    };
                    transaction.onabort = function () {
                        failure(transaction.error || new Error('DATABASE_BATCH_ABORTED'));
                    };
                } catch (error) { failure(error); }
            }, failure);
        }

        writeChunk();
    }

    function remove(storeName, key, success, failure) {
        requestStore(storeName, 'readwrite', function (store) { return store.delete(key); }, success, failure);
    }

    /*
      Remove todas as linhas que pertencem a uma chave de indice em uma unica
      transacao. Historico e isolado por perfil; percorrer `byProfile` impede
      que "limpar" alcance outro perfil e evita abrir uma transacao por linha,
      custo que fica perceptivel no Web Runtime de TVs antigas.
    */
    function removeByIndex(storeName, indexName, key, success, failure) {
        var settled = false;
        var removed = 0;
        open(function (database) {
            var transaction;
            var request;
            function fail(error) {
                if (!settled) {
                    settled = true;
                    failure(error || new Error('DATABASE_REQUEST_FAILED'));
                }
            }
            try {
                transaction = database.transaction([storeName], 'readwrite');
                request = transaction.objectStore(storeName).index(indexName).openCursor(key);
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (settled || !cursor) { return; }
                    cursor.delete();
                    removed += 1;
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
                transaction.oncomplete = function () {
                    if (!settled) { settled = true; success(removed); }
                };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
            } catch (error) { fail(error); }
        }, failure);
    }

    function get(storeName, key, success, failure) {
        requestStore(storeName, 'readonly', function (store) { return store.get(key); }, success, failure);
    }

    function all(storeName, success, failure) {
        requestStore(storeName, 'readonly', function (store) { return store.getAll(); }, success, failure);
    }

    function take(storeName, count, success, failure) {
        requestStore(storeName, 'readonly', function (store) {
            return store.getAll(undefined, Math.max(1, Number(count) || 1));
        }, success, failure);
    }

    /*
      Quantos registros existem, sem materializar nenhum.

      O IndexedDB conta no motor; percorrer um cursor para chegar ao mesmo número
      custaria a leitura de dezenas de milhares de linhas, e este número aparece
      numa tela de configurações que o usuário abre para ver o tamanho do
      catálogo, não para esperar.
    */
    function count(storeName, success, failure) {
        requestStore(storeName, 'readonly', function (store) {
            return store.count();
        }, success, failure);
    }

    function countByIndex(storeName, indexName, key, success, failure) {
        requestStore(storeName, 'readonly', function (store) {
            return store.index(indexName).count(key);
        }, success, failure);
    }

    function byIndex(storeName, indexName, key, success, failure) {
        requestStore(storeName, 'readonly', function (store) {
            return store.index(indexName).getAll(key);
        }, success, failure);
    }

    /*
      Le uma categoria na mesma ordem estavel usada pelo Android
      (sortOrder, id), sem materializar todos os seus registros.

      O cursor e opaco para a UI e aponta para o ultimo item devolvido. A
      retomada e exclusiva, portanto blocos consecutivos nao repetem o item da
      fronteira. `byCategory` conta no motor; `byCategoryOrder` percorre apenas
      o bloco solicitado.
    */
    function categoryPage(sourceId, categoryId, afterKey, limit, success, failure) {
        var settled = false;
        var maximum = Math.min(200, Math.max(1, Number(limit) || 1));
        var cursorKey = Array.isArray(afterKey) && afterKey.length === 4 ? afterKey : null;
        var rows = [];
        var lastIncludedKey = null;
        var totalCount = 0;
        var countReady = false;
        var pageReady = false;
        var pageHasMore = false;
        var startKey;
        if (!BuroDomain.safeId(sourceId) || !categoryId || String(categoryId).length > 200 ||
                (cursorKey && (cursorKey[0] !== sourceId || cursorKey[1] !== categoryId))) {
            failure(new Error('CATEGORY_PAGE_INVALID')); return;
        }
        startKey = cursorKey || [sourceId, categoryId];
        function finish() {
            if (settled || !countReady || !pageReady) { return; }
            settled = true;
            success({
                rows: rows,
                hasMore: pageHasMore,
                /* Preserve the last key even at the current end. A remote
                   Stalker page can append more rows later and resume exactly
                   here without rereading the category. */
                nextCursor: lastIncludedKey,
                totalCount: totalCount
            });
        }
        open(function (database) {
            var transaction;
            var orderIndex;
            var countRequest;
            var cursorRequest;
            function fail(error) {
                if (!settled) { settled = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            try {
                transaction = database.transaction(['items'], 'readonly');
                orderIndex = transaction.objectStore('items').index('byCategoryOrder');
                countRequest = transaction.objectStore('items').index('byCategory').count([sourceId, categoryId]);
                cursorRequest = orderIndex.openCursor();
                countRequest.onsuccess = function () {
                    totalCount = Number(countRequest.result) || 0;
                    countReady = true;
                    finish();
                };
                countRequest.onerror = function () { fail(countRequest.error); };
                cursorRequest.onsuccess = function (event) {
                    var cursor = event.target.result;
                    var key;
                    if (settled || pageReady) { return; }
                    if (!cursor) { pageReady = true; finish(); return; }
                    key = cursor.key;
                    try {
                        if (indexedDB.cmp(key, startKey) < 0) {
                            cursor.continue(startKey);
                            return;
                        }
                        if (key[0] !== sourceId || key[1] !== categoryId) {
                            pageReady = true;
                            finish();
                            return;
                        }
                        if (cursorKey && indexedDB.cmp(key, cursorKey) <= 0) {
                            cursor.continue();
                            return;
                        }
                    } catch (compareError) { fail(compareError); return; }
                    if (rows.length >= maximum) {
                        pageHasMore = true;
                        pageReady = true;
                        finish();
                        return;
                    }
                    rows.push(cursor.value);
                    lastIncludedKey = Array.prototype.slice.call(key);
                    cursor.continue();
                };
                cursorRequest.onerror = function () { fail(cursorRequest.error); };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
            } catch (error) { fail(error); }
        }, failure);
    }

    function where(storeName, predicate, limit, success, failure) {
        var settled = false;
        var maximum = Math.max(1, Number(limit) || 1);
        var rows = [];
        open(function (database) {
            var transaction;
            var request;
            try {
                transaction = database.transaction([storeName], 'readonly');
                request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (settled) { return; }
                    if (!cursor || rows.length >= maximum) {
                        settled = true;
                        success(rows);
                        return;
                    }
                    try {
                        if (predicate(cursor.value)) { rows.push(cursor.value); }
                    } catch (error) {
                        settled = true;
                        failure(error);
                        return;
                    }
                    if (rows.length >= maximum) {
                        settled = true;
                        success(rows);
                    } else { cursor.continue(); }
                };
                request.onerror = function () {
                    if (!settled) { settled = true; failure(request.error || new Error('DATABASE_REQUEST_FAILED')); }
                };
                transaction.onerror = function () {
                    if (!settled) { settled = true; failure(transaction.error || new Error('DATABASE_REQUEST_FAILED')); }
                };
            } catch (error) { failure(error); }
        }, failure);
    }

    /* Percorre um store inteiro sem materializar o catálogo em memória. */
    function fold(storeName, reducer, initialValue, success, failure) {
        var settled = false;
        var accumulator = initialValue;
        open(function (database) {
            var transaction;
            var request;
            function fail(error) {
                if (!settled) {
                    settled = true;
                    failure(error || new Error('DATABASE_REQUEST_FAILED'));
                }
            }
            try {
                transaction = database.transaction([storeName], 'readonly');
                request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (settled) { return; }
                    if (!cursor) {
                        settled = true;
                        success(accumulator);
                        return;
                    }
                    try { accumulator = reducer(accumulator, cursor.value); }
                    catch (error) { fail(error); return; }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
            } catch (error) { fail(error); }
        }, failure);
    }

    /* Percorre apenas uma chave de índice e mantém um acumulador O(1). */
    function foldByIndex(storeName, indexName, key, reducer, initialValue, success, failure) {
        var settled = false;
        var accumulator = initialValue;
        open(function (database) {
            var transaction;
            var request;
            function fail(error) {
                if (!settled) { settled = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            try {
                transaction = database.transaction([storeName], 'readonly');
                request = transaction.objectStore(storeName).index(indexName).openCursor(key);
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (settled) { return; }
                    if (!cursor) { settled = true; success(accumulator); return; }
                    try { accumulator = reducer(accumulator, cursor.value); }
                    catch (error) { fail(error); return; }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
            } catch (error) { fail(error); }
        }, failure);
    }

    /*
      Quantos registros satisfazem o predicado, sem materializar nenhum.

      O total da prateleira — "230 páginas", "18353 itens" — não cabe no
      `count()` do IndexedDB, que só conta o store inteiro. Aqui o cursor
      percorre as chaves e conta, sem montar objeto: é a diferença entre ler o
      índice e ler o catálogo.
    */
    function countWhere(storeName, predicate, success, failure) {
        var settled = false;
        var total = 0;
        open(function (database) {
            var transaction;
            var request;
            function fail(error) {
                if (!settled) { settled = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            try {
                transaction = database.transaction([storeName], 'readonly');
                request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    var matches;
                    if (settled) { return; }
                    if (!cursor) { settled = true; success(total); return; }
                    try { matches = predicate(cursor.value); } catch (error) { fail(error); return; }
                    if (matches) { total += 1; }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
            } catch (error) { fail(error); }
        }, failure);
    }

    function wherePage(storeName, predicate, offset, limit, success, failure) {
        var settled = false;
        var skipped = 0;
        var start = Math.max(0, Number(offset) || 0);
        var maximum = Math.max(1, Number(limit) || 1);
        var rows = [];
        open(function (database) {
            var transaction;
            var request;
            function fail(error) {
                if (!settled) { settled = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            try {
                transaction = database.transaction([storeName], 'readonly');
                request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    var matches;
                    if (settled) { return; }
                    if (!cursor) {
                        settled = true;
                        success({ rows: rows, hasMore: false });
                        return;
                    }
                    try { matches = predicate(cursor.value); } catch (error) { fail(error); return; }
                    if (matches) {
                        if (skipped < start) { skipped += 1; }
                        else if (rows.length < maximum) { rows.push(cursor.value); }
                        else {
                            settled = true;
                            success({ rows: rows, hasMore: true });
                            return;
                        }
                    }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
            } catch (error) { fail(error); }
        }, failure);
    }

    /*
      Busca por trecho com a mesma prioridade do Android (filmes, séries e
      depois os demais tipos). O cursor opaco evita reler páginas anteriores;
      searchName já vem normalizado pela migration v2.
    */
    function searchPage(query, predicate, afterKey, limit, success, failure) {
        var settled = false;
        var needle = BuroDomain.foldAccents(BuroDomain.trim(query || ''));
        var maximum = Math.min(200, Math.max(1, Number(limit) || 1));
        var cursorKey = Array.isArray(afterKey) && afterKey.length === 3 ? afterKey : null;
        var jumped = !cursorKey;
        var rows = [];
        var lastIncludedKey = null;
        if (needle.length < 2) { success({ rows: [], hasMore: false, nextCursor: null }); return; }
        open(function (database) {
            var transaction;
            var request;
            function fail(error) {
                if (!settled) { settled = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            try {
                transaction = database.transaction(['items'], 'readonly');
                request = transaction.objectStore('items').index('bySearchOrder').openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    var row;
                    var matches;
                    if (settled) { return; }
                    if (!cursor) {
                        settled = true;
                        success({ rows: rows, hasMore: false, nextCursor: null });
                        return;
                    }
                    if (!jumped) {
                        jumped = true;
                        try {
                            if (indexedDB.cmp(cursor.key, cursorKey) < 0) {
                                cursor.continue(cursorKey);
                                return;
                            }
                        } catch (jumpError) { fail(jumpError); return; }
                    }
                    if (cursorKey && indexedDB.cmp(cursor.key, cursorKey) <= 0) {
                        cursor.continue();
                        return;
                    }
                    row = cursor.value;
                    try {
                        matches = String(row.searchName || BuroDomain.foldAccents(row.name || '')).indexOf(needle) >= 0 &&
                            (!predicate || predicate(row));
                    } catch (error) { fail(error); return; }
                    if (matches) {
                        if (rows.length >= maximum) {
                            settled = true;
                            success({ rows: rows, hasMore: true, nextCursor: lastIncludedKey });
                            return;
                        }
                        rows.push(row);
                        lastIncludedKey = Array.prototype.slice.call(cursor.key);
                    }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
            } catch (error) { fail(error); }
        }, failure);
    }

    function deleteSourceData(sourceId, success, failure) {
        if (!BuroDomain.safeId(sourceId)) { failure(new Error('SOURCE_ID_INVALID')); return; }
        open(function (database) {
            var names = ['sources', 'categories', 'items', 'favorites', 'progress', 'profiles'];
            var transaction;
            var itemIds = {};
            var failed = false;
            function fail(error) {
                if (!failed) { failed = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            function deleteProfileReferences() {
                var request = transaction.objectStore('profiles').openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    var value;
                    if (!cursor) {
                        transaction.objectStore('sources').delete(sourceId);
                        return;
                    }
                    value = cursor.value;
                    if (value.sourceId === sourceId) {
                        value.sourceId = null;
                        cursor.update(value);
                    }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
            }
            function deleteReferences(storeName, next) {
                var request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (!cursor) { next(); return; }
                    if (itemIds[cursor.value.itemId]) { cursor.delete(); }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
            }
            function deleteCategories() {
                var request = transaction.objectStore('categories').index('bySource').openCursor(sourceId);
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (!cursor) {
                        deleteReferences('favorites', function () {
                            deleteReferences('progress', deleteProfileReferences);
                        });
                        return;
                    }
                    cursor.delete();
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
            }
            try {
                transaction = database.transaction(names, 'readwrite');
                transaction.oncomplete = function () { if (!failed) { success(); } };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
                (function deleteItems() {
                    var request = transaction.objectStore('items').index('bySource').openCursor(sourceId);
                    request.onsuccess = function (event) {
                        var cursor = event.target.result;
                        if (!cursor) { deleteCategories(); return; }
                        itemIds[cursor.value.id] = true;
                        cursor.delete();
                        cursor.continue();
                    };
                    request.onerror = function () { fail(request.error); };
                }());
            } catch (error) { fail(error); }
        }, failure);
    }

    /*
      Substitui a fotografia persistida de uma fonte em uma única transação.
      M3U entrega todos os itens e usa replaceAllItems=true. Xtream atualiza as
      categorias, mas preserva o cache dos itens cujas categorias continuam
      existindo. Favoritos e progresso sobrevivem enquanto a identidade do
      item continuar válida.

      With replaceAllItems=false the answer names categories only, so it cannot
      say that a title is gone: it may be in another category now. Favourites and
      progress stay, and the full sync that follows decides (see
      removeOrphanReferences).
    */
    /*
      Esvazia o catálogo gravado, preservando o que não pode ser buscado de novo.

      Só `categories` e `items` saem. Fontes, perfis, favoritos, progresso e
      lembretes ficam: a fonte guarda a credencial que traz o catálogo de volta,
      e o resto é escolha do usuário, não cópia de dado remoto.

      Uma transação para os dois stores, então ou os dois esvaziam ou nenhum: um
      catálogo com categorias sem itens seria pior do que um catálogo cheio.
    */
    function clearCatalogue(success, failure) {
        open(function (database) {
            var names = ['categories', 'items'];
            var transaction;
            var failed = false;
            function fail(error) {
                if (!failed) { failed = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            try {
                transaction = database.transaction(names, 'readwrite');
                names.forEach(function (name) { transaction.objectStore(name).clear(); });
                transaction.oncomplete = function () { if (!failed) { success(); } };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
            } catch (error) { fail(error); }
        }, failure);
    }

    /* `findMoved`, opcional, recebe as linhas gravadas e diz quais delas só
       trocaram de id (ver BuroM3u.movedItems): essas levam consigo a data de
       inclusão e o que o usuário marcou, na mesma transação. */
    function replaceSourceCatalogue(source, categories, items, replaceAllItems, success, failure, findMoved) {
        var sourceId = source && source.id;
        var categoryRows = Array.isArray(categories) ? categories : [];
        var itemRows = Array.isArray(items) ? items : [];
        var nextCategoryIds = {};
        var nextItemIds = {};
        var nextItemsById = {};
        if (!BuroDomain.safeId(sourceId)) { failure(new Error('SOURCE_ID_INVALID')); return; }
        try {
            categoryRows.forEach(function (row) {
                if (!row || !BuroDomain.safeId(row.id) || row.sourceId !== sourceId) {
                    throw new Error('CATEGORY_SOURCE_INVALID');
                }
                nextCategoryIds[row.id] = true;
            });
            itemRows.forEach(function (row) {
                if (!row || !row.id || String(row.id).length > 200 || row.sourceId !== sourceId ||
                        (row.categoryId && !nextCategoryIds[row.categoryId])) {
                    throw new Error('ITEM_SOURCE_INVALID');
                }
                nextItemIds[row.id] = true;
                nextItemsById[row.id] = row;
            });
        } catch (validationError) { failure(validationError); return; }
        open(function (database) {
            var transaction;
            var removedItemIds = {};
            var removedTitleIds = {};
            var removedSeriesIds = {};
            var previousRows = [];
            var moved = {};
            var failed = false;
            function fail(error) {
                if (!failed) { failed = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            function removeReferences(storeName, next) {
                var request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (!cursor) { next(); return; }
                    if (removedItemIds[cursor.value.itemId]) { cursor.delete(); }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
            }
            function carryReferences(storeName, next) {
                var store = transaction.objectStore(storeName);
                var request;
                if (!Object.keys(moved).length) { next(); return; }
                request = store.getAll();
                request.onsuccess = function () {
                    var carried = BuroDomain.carryReferences(storeName, request.result, moved);
                    carried.removedIds.forEach(function (id) { store.delete(id); });
                    carried.rows.forEach(function (row) { store.put(row); });
                    next();
                };
                request.onerror = function () { fail(request.error); };
            }
            function writeSnapshot() {
                if (findMoved) {
                    moved = findMoved(previousRows);
                    Object.keys(moved).forEach(function (id) {
                        var addedAt = Number(moved[id].previous.addedAt);
                        if (addedAt > 0) { moved[id].item.addedAt = addedAt; }
                    });
                }
                previousRows = null;
                categoryRows.forEach(function (row) { transaction.objectStore('categories').put(row); });
                putRowsInTransaction(transaction.objectStore('items'), itemRows, searchableItem, function () {
                    if (!replaceAllItems) { return; }
                    carryReferences('reminders', function () {
                        carryReferences('favorites', function () {
                            removeReferences('favorites', function () {
                                carryReferences('progress', function () {
                                    removeReferences('progress', function () {});
                                });
                            });
                        });
                    });
                });
            }
            /* An episode names its series, not a category, in `categoryId`: it goes
               only when that series went. */
            function reconcileEpisodes() {
                var request;
                if (replaceAllItems || !Object.keys(removedSeriesIds).length) { writeSnapshot(); return; }
                request = transaction.objectStore('items').index('bySource').openCursor(sourceId);
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (!cursor) { writeSnapshot(); return; }
                    if (cursor.value.contentType === 'EPISODE' && removedSeriesIds[cursor.value.categoryId]) {
                        removedItemIds[cursor.value.id] = true;
                        cursor.delete();
                    }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
            }
            function reconcileItems() {
                var request = transaction.objectStore('items').index('bySource').openCursor(sourceId);
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    var row;
                    var removed;
                    if (!cursor) { reconcileEpisodes(); return; }
                    row = cursor.value;
                    if (findMoved) {
                        previousRows.push({
                            id: row.id, name: row.name, categoryId: row.categoryId, contentType: row.contentType,
                            providerItemId: row.providerItemId, locator: row.locator,
                            sortOrder: row.sortOrder, addedAt: row.addedAt
                        });
                    }
                    if (nextItemsById[row.id] && Number(row.addedAt) > 0) {
                        nextItemsById[row.id].addedAt = Number(row.addedAt);
                    }
                    removed = replaceAllItems ? !nextItemIds[row.id] :
                        row.contentType !== 'EPISODE' && !nextCategoryIds[row.categoryId];
                    if (removed) {
                        removedItemIds[row.id] = true;
                        removedTitleIds[row.id] = true;
                        if (row.contentType === 'SERIES') { removedSeriesIds[row.id] = true; }
                        cursor.delete();
                    }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
            }
            try {
                transaction = database.transaction(['sources', 'categories', 'items', 'favorites', 'progress', 'reminders'], 'readwrite');
                transaction.oncomplete = function () {
                    if (!failed) {
                        success({ removedItemIds: Object.keys(removedItemIds),
                            removedTitleIds: Object.keys(removedTitleIds), moved: moved });
                    }
                };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
                transaction.objectStore('sources').put(source);
                (function reconcileCategories() {
                    var request = transaction.objectStore('categories').index('bySource').openCursor(sourceId);
                    request.onsuccess = function (event) {
                        var cursor = event.target.result;
                        if (!cursor) { reconcileItems(); return; }
                        if (!nextCategoryIds[cursor.value.id]) { cursor.delete(); }
                        cursor.continue();
                    };
                    request.onerror = function () { fail(request.error); };
                }());
            } catch (error) { fail(error); }
        }, failure);
    }

    /*
      Atualiza uma categoria, ou os episódios de uma série, sem tocar no restante
      da fonte.

      `options`:
      - keepReferences: one category cannot say that a title left the source, so
        only its rows go. They come back in `removedTitleIds`, and
        `removedItemIds` (whose favourites and progress are gone) stays empty.
      - refuseEmpty: an empty answer over stored rows changes nothing and answers
        `keptEmpty`; a provider in trouble also answers 200 with an empty list.
      - merge: the answer is one page of the category, so nothing is removed.
    */
    function replaceCategoryItems(sourceId, categoryId, items, success, failure, options) {
        var itemRows = Array.isArray(items) ? items : [];
        var nextItemIds = {};
        var nextItemsById = {};
        options = options || {};
        if (!BuroDomain.safeId(sourceId) || !categoryId || String(categoryId).length > 200) {
            failure(new Error('CATEGORY_ID_INVALID')); return;
        }
        try {
            itemRows.forEach(function (row) {
                if (!row || !row.id || String(row.id).length > 200 || row.sourceId !== sourceId ||
                        row.categoryId !== categoryId) { throw new Error('ITEM_CATEGORY_INVALID'); }
                nextItemIds[row.id] = true;
                nextItemsById[row.id] = row;
            });
        } catch (validationError) { failure(validationError); return; }
        open(function (database) {
            var transaction;
            var removedItemIds = {};
            var keptEmpty = false;
            var failed = false;
            function fail(error) {
                if (!failed) { failed = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            function removeReferences(storeName, next) {
                var request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (!cursor) { next(); return; }
                    if (removedItemIds[cursor.value.itemId]) { cursor.delete(); }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
            }
            function writeItems() {
                putRowsInTransaction(transaction.objectStore('items'), itemRows, searchableItem, function () {
                    if (options.keepReferences) { return; }
                    removeReferences('favorites', function () {
                        removeReferences('progress', function () {});
                    });
                });
            }
            try {
                transaction = database.transaction(['items', 'favorites', 'progress'], 'readwrite');
                transaction.oncomplete = function () {
                    if (failed) { return; }
                    success({
                        removedItemIds: options.keepReferences ? [] : Object.keys(removedItemIds),
                        removedTitleIds: Object.keys(removedItemIds),
                        keptEmpty: keptEmpty
                    });
                };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
                (function reconcileItems() {
                    var request = transaction.objectStore('items').index('byCategory').openCursor([sourceId, categoryId]);
                    request.onsuccess = function (event) {
                        var cursor = event.target.result;
                        if (!cursor) { writeItems(); return; }
                        if (options.refuseEmpty && !itemRows.length) { keptEmpty = true; return; }
                        if (nextItemsById[cursor.value.id] && Number(cursor.value.addedAt) > 0) {
                            nextItemsById[cursor.value.id].addedAt = Number(cursor.value.addedAt);
                        }
                        if (!nextItemIds[cursor.value.id] && !options.merge) {
                            removedItemIds[cursor.value.id] = true;
                            cursor.delete();
                        }
                        cursor.continue();
                    };
                    request.onerror = function () { fail(request.error); };
                }());
            } catch (error) { fail(error); }
        }, failure);
    }

    /* Drops the favourites and progress of those of `itemIds` that are in no
       category any more. Only a sync that read the whole source can say so. */
    function removeOrphanReferences(itemIds, success, failure) {
        open(function (database) {
            var transaction;
            var pending = {};
            var orphans = {};
            var failed = false;
            function fail(error) {
                if (!failed) { failed = true; failure(error || new Error('DATABASE_REQUEST_FAILED')); }
            }
            function sweep(storeName, next) {
                var request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (!cursor) { next(); return; }
                    if (orphans[cursor.value.itemId]) { cursor.delete(); }
                    cursor.continue();
                };
                request.onerror = function () { fail(request.error); };
            }
            function collect(storeName, next) {
                var request = transaction.objectStore(storeName).openCursor();
                request.onsuccess = function (event) {
                    var cursor = event.target.result;
                    var itemId;
                    var lookup;
                    if (!cursor) { next(); return; }
                    itemId = cursor.value.itemId;
                    if (!pending[itemId]) { cursor.continue(); return; }
                    lookup = transaction.objectStore('items').get(itemId);
                    lookup.onsuccess = function () {
                        if (!lookup.result) { orphans[itemId] = true; }
                        cursor.continue();
                    };
                    lookup.onerror = function () { fail(lookup.error); };
                };
                request.onerror = function () { fail(request.error); };
            }
            (itemIds || []).forEach(function (id) { pending[id] = true; });
            try {
                transaction = database.transaction(['items', 'favorites', 'progress'], 'readwrite');
                transaction.oncomplete = function () { if (!failed) { success(Object.keys(orphans)); } };
                transaction.onerror = function () { fail(transaction.error); };
                transaction.onabort = function () { fail(transaction.error); };
                collect('favorites', function () {
                    collect('progress', function () {
                        sweep('favorites', function () { sweep('progress', function () {}); });
                    });
                });
            } catch (error) { fail(error); }
        }, failure);
    }

    function secureAvailable() {
        return Boolean(window.tizen && tizen.keymanager && tizen.keymanager.saveData);
    }

    function alias(sourceId) {
        if (!BuroDomain.safeId(sourceId)) { throw new Error('SOURCE_ID_INVALID'); }
        return 'iptvburo.source.' + sourceId;
    }

    function secureSave(sourceId, value, success, failure) {
        var name;
        var aliases;
        if (!secureAvailable()) { failure(new Error('SECURE_STORE_UNAVAILABLE')); return; }
        name = alias(sourceId);
        try {
            aliases = tizen.keymanager.getDataAliasList();
            aliases.forEach(function (item) {
                if (item.name === name) { tizen.keymanager.removeData({ name: name }); }
            });
            tizen.keymanager.saveData(name, JSON.stringify(value), null, success, failure);
        } catch (error) { failure(error); }
    }

    function secureGet(sourceId) {
        var raw;
        if (!secureAvailable()) { throw new Error('SECURE_STORE_UNAVAILABLE'); }
        raw = tizen.keymanager.getData({ name: alias(sourceId) });
        return JSON.parse(raw);
    }

    function secureRemove(sourceId) {
        if (!secureAvailable()) { throw new Error('SECURE_STORE_UNAVAILABLE'); }
        try { tizen.keymanager.removeData({ name: alias(sourceId) }); } catch (error) {
            if (!error || error.name !== 'NotFoundError') { throw error; }
        }
    }

    return {
        loadPreferences: loadPreferences,
        savePreferences: savePreferences,
        open: open,
        put: put,
        putBatch: putBatch,
        remove: remove,
        removeByIndex: removeByIndex,
        get: get,
        all: all,
        take: take,
        count: count,
        byIndex: byIndex,
        categoryPage: categoryPage,
        where: where,
        fold: fold,
        foldByIndex: foldByIndex,
        wherePage: wherePage,
        countWhere: countWhere,
        countByIndex: countByIndex,
        searchPage: searchPage,
        deleteSourceData: deleteSourceData,
        clearCatalogue: clearCatalogue,
        replaceSourceCatalogue: replaceSourceCatalogue,
        replaceCategoryItems: replaceCategoryItems,
        removeOrphanReferences: removeOrphanReferences,
        secureAvailable: secureAvailable,
        secureSave: secureSave,
        secureGet: secureGet,
        secureRemove: secureRemove
    };
}());
