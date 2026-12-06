/* Bounded M3U parser. Stream URLs remain in memory and are not catalog metadata. */
var BuroM3u = (function () {
    'use strict';

    var MAX_ITEMS = 100000;
    var MAX_LINE_LENGTH = 16384;

    function parseAttributes(payload) {
        var attributes = {};
        var expression = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))/g;
        var match;
        while ((match = expression.exec(payload)) !== null) {
            attributes[match[1].toLowerCase()] = match[2] != null ? match[2] :
                (match[3] != null ? match[3] : match[4]);
        }
        return attributes;
    }

    function contentType(url, group) {
        var value = (String(url || '') + ' ' + String(group || '')).toLowerCase();
        if (/\/(movie|vod)\//.test(value) || /\b(movie|movies|filmes|film)\b/.test(value)) {
            return BuroDomain.CONTENT.MOVIE;
        }
        if (/\/(series|episode)\//.test(value) || /\b(series|séries|serie)\b/.test(value)) {
            return BuroDomain.CONTENT.SERIES;
        }
        return BuroDomain.CONTENT.LIVE;
    }

    /*
      A vírgula que separa os atributos do título: a primeira fora de aspas,
      como no parser compartilhado. A última cortava "Eu, Robô" para "Robô".
      Aspas que nunca fecham não deixam achar a primeira; aí vale a última.
    */
    function titleSeparator(payload) {
        var quote = '';
        var index;
        var character;
        for (index = 0; index < payload.length; index += 1) {
            character = payload.charAt(index);
            if (quote) {
                if (character === quote) { quote = ''; }
            } else if (character === '"' || (character === "'" && payload.charAt(index - 1) === '=')) {
                quote = character;
            } else if (character === ',') { return index; }
        }
        return quote ? payload.lastIndexOf(',') : -1;
    }

    function parseExtInf(line) {
        var payload = line.substring(line.indexOf(':') + 1);
        var comma = titleSeparator(payload);
        var legacyComma = payload.lastIndexOf(',');
        var attributesPart = comma >= 0 ? payload.substring(0, comma) : payload;
        var displayName = comma >= 0 ? payload.substring(comma + 1) : '';
        return {
            attributes: parseAttributes(attributesPart),
            name: BuroDomain.trim(displayName),
            legacyName: BuroDomain.trim(legacyComma >= 0 ? payload.substring(legacyComma + 1) : '')
        };
    }

    function directFileExtension(url) {
        var path = String(url || '').split(/[?#]/)[0];
        var match = path.match(/\.([a-zA-Z0-9]{2,5})$/);
        var extension = match ? match[1].toLowerCase() : '';
        return /^(mp4|mkv|avi|mov|webm|ts|m2ts)$/.test(extension) ? extension : null;
    }

    function headerMetadata(line) {
        var attributes = parseAttributes(String(line || '').replace(/^#EXTM3U\s*/i, ''));
        var epgUrls = [];
        var seen = {};
        var candidates = [];
        var shift = Number(attributes['tvg-shift']);

        [attributes['url-tvg'], attributes['x-tvg-url']].forEach(function (value) {
            if (value) { candidates = candidates.concat(String(value).split(/[,;]/)); }
        });
        candidates.forEach(function (value) {
            var clean = BuroDomain.trim(value);
            if (clean && !seen[clean]) { seen[clean] = true; epgUrls.push(clean); }
        });
        return {
            epgUrls: epgUrls,
            tvgShiftHours: isFinite(shift) ? shift : 0
        };
    }

    function parse(text, sourceId) {
        var lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
        var entries = [];
        var warnings = [];
        var pending = null;
        var index;
        var line;
        var info;
        var attrs;
        var name;
        var group;
        var itemType;
        var item;
        var header;
        var tvgId;
        var titleKey;
        var occurrences = {};
        var legacyName;

        if (!/^#EXTM3U/i.test(BuroDomain.trim(lines[0] || ''))) {
            throw new Error('M3U_HEADER_REQUIRED');
        }
        header = headerMetadata(BuroDomain.trim(lines[0] || ''));

        for (index = 1; index < lines.length && entries.length < MAX_ITEMS; index += 1) {
            line = BuroDomain.trim(lines[index]);
            if (!line) { continue; }
            if (line.length > MAX_LINE_LENGTH) { warnings.push('LINE_TOO_LONG'); pending = null; continue; }
            if (/^#EXTINF:/i.test(line)) { pending = parseExtInf(line); continue; }
            if (line.charAt(0) === '#') { continue; }
            if (!pending || !/^https?:\/\//i.test(line)) { pending = null; continue; }

            info = pending;
            attrs = info.attributes;
            name = info.name || attrs['tvg-name'] || 'Sem título';
            group = attrs['group-title'] || 'Outros';
            itemType = contentType(line, group);
            tvgId = BuroDomain.trim(attrs['tvg-id']);
            legacyName = info.legacyName || attrs['tvg-name'] || 'Sem título';
            /* Sem tvg-id a identidade é o próprio título dentro do grupo, e nunca a
               posição: um filme novo no topo da lista mudava a identidade de todos
               os seguintes, e com ela iam embora favoritos e progresso. */
            titleKey = itemType + '\n' + group + '\n' + name;
            if (!tvgId) { occurrences[titleKey] = (occurrences[titleKey] || 0) + 1; }
            item = BuroDomain.createItem({
                sourceId: sourceId,
                providerItemId: tvgId ? attrs['tvg-id'] : titleIdentity(titleKey + '\n' + occurrences[titleKey]),
                name: name,
                categoryId: BuroDomain.id('category', sourceId + ':' + itemType + ':' + group),
                contentType: itemType,
                sortOrder: entries.length,
                // Arte de provedor pode conter token/URL assinada; não é persistida.
                logoUrl: null,
                locator: {
                    kind: 'm3u-index', entryIndex: entries.length,
                    extension: directFileExtension(line),
                    /* Identificador opaco e seguro; a URL do guia fica no KeyManager. */
                    tvgId: tvgId || null
                }
            });
            entries.push({
                item: item,
                group: group,
                streamUrl: line,
                // Mantida somente no resultado em memória; metadata() devolve apenas `item`.
                artworkUrl: attrs['tvg-logo'] || null,
                /* Como a versão anterior identificava esta mesma linha. */
                legacyName: storedName(legacyName),
                legacyId: BuroDomain.id('item', sourceId + ':' + (attrs['tvg-id'] || String(entries.length)) +
                    ':' + BuroDomain.trim(legacyName))
            });
            pending = null;
        }

        if (entries.length === MAX_ITEMS) { warnings.push('ITEM_LIMIT_REACHED'); }
        return { entries: entries, warnings: warnings, header: header };
    }

    /* Dois hashes de 32 bits: um só já colide numa lista de cem mil títulos. */
    function titleIdentity(seed) {
        return 'm3u-' + BuroDomain.stableHash(seed) + '-' + BuroDomain.stableHash('m3u\n' + seed);
    }

    /* O nome como `createItem` o grava. */
    function storedName(value) { return BuroDomain.trim(value).substring(0, 240); }

    function rowTvgId(row) {
        var provider = BuroDomain.trim(row.providerItemId);
        return (row.locator && row.locator.tvgId) || (/^(\d+|m3u-.*)$/.test(provider) ? '' : provider);
    }

    /*
      Onde foi parar, na lista nova, cada linha gravada que perdeu o seu id.

      Serve à troca da identidade por posição pela identidade por título, e
      depois dela a um grupo que o provedor renomeou. Devolve
      { idAntigo: { previous: linha, item: itemNovo } } só para o que se
      reconhece com segurança: levar um favorito para o filme errado é pior do
      que perdê-lo, então um nome ambíguo sem vizinhos que o confirmem fica de
      fora.
    */
    function movedItems(previousRows, entries) {
        var previous = previousRows.slice().sort(function (left, right) {
            return Number(left.sortOrder) - Number(right.sortOrder);
        });
        var current = {};
        var wanted = {};
        var moved = {};
        /* Quantas posições o último título confirmado andou: numa lista que só
           cresceu, os seguintes andaram o mesmo, e nem é preciso procurar. */
        var shift = 0;

        function keysFor(tvgId, categoryId, type, name) {
            return tvgId ? ['tvg\n' + tvgId + '\n' + name] :
                ['group\n' + categoryId + '\n' + name, 'type\n' + type + '\n' + name];
        }
        function rowKeys(row) { return keysFor(rowTvgId(row), row.categoryId, row.contentType, row.name); }
        function usesTitleIdentity(row) { return /^m3u-/.test(String(row.providerItemId || '')) && !rowTvgId(row); }
        function nameMatches(row, entry) {
            if (!row || !entry) { return false; }
            return row.name === entry.legacyName || row.name === entry.item.name;
        }
        function neighbours(position, entryPosition) {
            return (nameMatches(previous[position - 1], entries[entryPosition - 1]) ? 1 : 0) +
                (nameMatches(previous[position + 1], entries[entryPosition + 1]) ? 1 : 0);
        }
        function confirmedByNeighbours(position, candidates) {
            var best = 0;
            var chosen = null;
            var expected = entries[position + shift];
            if (expected && nameMatches(previous[position], expected) &&
                    expected.item.categoryId === previous[position].categoryId &&
                    neighbours(position, position + shift) === 2) { return position + shift; }
            candidates.forEach(function (candidate) {
                var score = neighbours(position, candidate);
                if (score > best) { best = score; chosen = candidate; }
                else if (score === best) { chosen = null; }
            });
            if (chosen !== null) { shift = chosen - position; }
            return chosen;
        }
        function choose(row, position, key, acrossGroups) {
            var slot = wanted[key];
            var candidates = usesTitleIdentity(row) ? slot.byName : slot.byLegacyName;
            var nth = slot.order[position];
            var confirmed;
            if (!candidates.length) { return null; }
            if (acrossGroups) {
                if (candidates.length === 1 && slot.count === 1) { return candidates[0]; }
                return confirmedByNeighbours(position, candidates);
            }
            /* Nomes inteiros iguais são o mesmo título: qualquer cópia serve. */
            if (candidates === slot.byName || !slot.mixedTitles) {
                return candidates[Math.min(nth, candidates.length - 1)];
            }
            confirmed = confirmedByNeighbours(position, candidates);
            if (confirmed !== null) { return confirmed; }
            return candidates.length === slot.count ? candidates[nth] : null;
        }

        entries.forEach(function (entry) { current[entry.item.id] = true; });
        if (!previous.length) {
            /* "Limpar catálogo" apaga as linhas e mantém favoritos e progresso: sem
               elas resta o id que a versão anterior daria a cada entrada. */
            entries.forEach(function (entry, position) {
                if (current[entry.legacyId]) { return; }
                moved[entry.legacyId] = { item: entry.item, previous: {
                    id: entry.legacyId, name: entry.legacyName, contentType: entry.item.contentType,
                    providerItemId: entry.item.locator.tvgId || String(position)
                } };
            });
            return moved;
        }
        previous.forEach(function (row) {
            if (current[row.id]) { return; }
            rowKeys(row).forEach(function (key) {
                wanted[key] = wanted[key] || {
                    count: 0, order: {}, byName: [], byLegacyName: [], mixedTitles: false
                };
            });
        });
        previous.forEach(function (row, position) {
            rowKeys(row).forEach(function (key) {
                if (wanted[key]) { wanted[key].order[position] = wanted[key].count; wanted[key].count += 1; }
            });
        });
        entries.forEach(function (entry, position) {
            var tvgId = entry.item.locator.tvgId;
            keysFor(tvgId, entry.item.categoryId, entry.item.contentType, entry.item.name).forEach(function (key) {
                if (wanted[key]) { wanted[key].byName.push(position); }
            });
            keysFor(tvgId, entry.item.categoryId, entry.item.contentType, entry.legacyName).forEach(function (key) {
                var slot = wanted[key];
                if (!slot) { return; }
                if (slot.byLegacyName.length &&
                        entries[slot.byLegacyName[0]].item.name !== entry.item.name) { slot.mixedTitles = true; }
                slot.byLegacyName.push(position);
            });
        });
        previous.forEach(function (row, position) {
            var chosen = null;
            if (current[row.id]) { return; }
            rowKeys(row).some(function (key, index) {
                chosen = choose(row, position, key, index > 0);
                return chosen !== null;
            });
            if (chosen !== null) { moved[row.id] = { previous: row, item: entries[chosen].item }; }
        });
        return moved;
    }

    function metadata(result) {
        return result.entries.map(function (entry) { return entry.item; });
    }

    return { parse: parse, parseAttributes: parseAttributes, metadata: metadata, movedItems: movedItems };
}());
