/*
 * Fila retomável para hidratar catálogos Xtream sem bloquear o shell.
 *
 * O checkpoint contém somente ids, contagens e datas. Credenciais continuam
 * no KeyManager e existem nesta fila apenas durante a requisição em curso.
 * Uma categoria é marcada como concluída somente depois da transação IndexedDB.
 */
var BuroCatalogueSync = (function () {
    'use strict';

    var CHECKPOINT_KEY = 'iptvburo.xtream-catalogue-sync.v1';
    var FRESH_MILLIS = 24 * 60 * 60 * 1000;
    var RETRY_DELAY_MILLIS = 400;
    var MAX_NETWORK_ATTEMPTS = 2;
    /* After this many categories failing one after the other it is the provider
       that is in trouble, not a category. */
    var MAX_CONSECUTIVE_FAILURES = 3;
    /* An empty answer has to repeat after this long to be believed on its own. */
    var EMPTY_CONFIRM_MILLIS = 60 * 60 * 1000;
    var listeners = [];
    var active = null;
    var nextJobId = 0;

    function emptyCheckpoint() { return { version: 1, sources: {} }; }

    function loadCheckpoint() {
        var parsed;
        try { parsed = JSON.parse(localStorage.getItem(CHECKPOINT_KEY) || 'null'); }
        catch (ignoredParse) { parsed = null; }
        if (!parsed || parsed.version !== 1 || !parsed.sources || typeof parsed.sources !== 'object') {
            return emptyCheckpoint();
        }
        return parsed;
    }

    function saveCheckpoint(value) {
        try { localStorage.setItem(CHECKPOINT_KEY, JSON.stringify(value)); }
        catch (ignoredStorage) { /* A transação do catálogo continua sendo a fonte de verdade. */ }
    }

    function sourceCheckpoint(root, sourceId) {
        if (!root.sources[sourceId] || typeof root.sources[sourceId] !== 'object') {
            root.sources[sourceId] = { categories: {} };
        }
        if (!root.sources[sourceId].categories || typeof root.sources[sourceId].categories !== 'object') {
            root.sources[sourceId].categories = {};
        }
        return root.sources[sourceId];
    }

    function validCategories(source, categories) {
        var known = {};
        return (categories || []).filter(function (category) {
            if (!category || category.sourceId !== source.id || !category.id || known[category.id] ||
                    ['MOVIE', 'SERIES', 'LIVE'].indexOf(category.contentType) < 0) { return false; }
            known[category.id] = true;
            return true;
        }).sort(function (left, right) {
            var priority = { MOVIE: 0, SERIES: 1, LIVE: 2 };
            return priority[left.contentType] - priority[right.contentType] ||
                Number(left.sortOrder) - Number(right.sortOrder) || String(left.id).localeCompare(String(right.id));
        });
    }

    function reconcile(sourceId, categoryIds) {
        var root = loadCheckpoint();
        var source = sourceCheckpoint(root, sourceId);
        var allowed = {};
        (categoryIds || []).forEach(function (id) { allowed[id] = true; });
        Object.keys(source.categories).forEach(function (id) {
            if (!allowed[id]) { delete source.categories[id]; }
        });
        saveCheckpoint(root);
    }

    function resetSource(sourceId) {
        var root = loadCheckpoint();
        var previous = sourceCheckpoint(root, sourceId).categories;
        var kept = {};
        /* What went wrong last time still says what to try last, and which empty
           answer is the second one. */
        Object.keys(previous).forEach(function (id) {
            if (previous[id].failedAt || previous[id].emptyAt) {
                kept[id] = { failedAt: previous[id].failedAt, emptyAt: previous[id].emptyAt };
            }
        });
        root.sources[sourceId] = { categories: kept };
        saveCheckpoint(root);
    }

    function clearSource(sourceId) {
        var root = loadCheckpoint();
        if (active && active.source.id === sourceId && active.state === 'RUNNING') { cancel(); }
        delete root.sources[sourceId];
        saveCheckpoint(root);
    }

    function markCategoryComplete(sourceId, categoryId, itemCount) {
        var root = loadCheckpoint();
        var source = sourceCheckpoint(root, sourceId);
        source.categories[categoryId] = {
            completedAt: Date.now(),
            itemCount: Math.max(0, Number(itemCount) || 0)
        };
        saveCheckpoint(root);
    }

    /* `field` is failedAt or emptyAt. The category stays to be read, and the date
       of the first occurrence is the one that counts. */
    function markCategoryTrouble(sourceId, categoryId, field) {
        var root = loadCheckpoint();
        var categories = sourceCheckpoint(root, sourceId).categories;
        var entry = {
            failedAt: categories[categoryId] && categories[categoryId].failedAt,
            emptyAt: categories[categoryId] && categories[categoryId].emptyAt
        };
        if (!entry[field]) { entry[field] = Date.now(); }
        categories[categoryId] = entry;
        saveCheckpoint(root);
    }

    function emptyConfirmed(sourceId, categoryId) {
        var entry = sourceCheckpoint(loadCheckpoint(), sourceId).categories[categoryId];
        return Boolean(entry && Number(entry.emptyAt) > 0 && Date.now() - Number(entry.emptyAt) >= EMPTY_CONFIRM_MILLIS);
    }

    function checkpointSummary(source, categories) {
        var root = loadCheckpoint();
        var saved = sourceCheckpoint(root, source.id).categories;
        var now = Date.now();
        var completed = 0;
        var itemCount = 0;
        categories.forEach(function (category) {
            var entry = saved[category.id];
            if (entry && Number(entry.completedAt) > 0 && now - Number(entry.completedAt) < FRESH_MILLIS) {
                completed += 1;
                itemCount += Math.max(0, Number(entry.itemCount) || 0);
            }
        });
        return { saved: saved, completed: completed, itemCount: itemCount };
    }

    function publicStatus(job) {
        if (!job) { return null; }
        return {
            sourceId: job.source.id,
            state: job.state,
            phase: job.phase,
            completed: job.completed,
            total: job.total,
            itemCount: job.itemCount,
            currentCategoryId: job.current ? job.current.id : null,
            errorCode: job.errorCode || null,
            /* How many categories were left out, and the one that just was. */
            failed: job.failed,
            failedCategoryId: job.failedCategoryId || null,
            forced: Boolean(job.forced)
        };
    }

    function progress(source, categories) {
        var rows = validCategories(source, categories);
        var summary;
        if (active && active.source.id === source.id) { return publicStatus(active); }
        summary = checkpointSummary(source, rows);
        return {
            sourceId: source.id,
            state: rows.length && summary.completed === rows.length ? 'COMPLETE' : 'IDLE',
            phase: null,
            completed: summary.completed,
            total: rows.length,
            itemCount: summary.itemCount,
            currentCategoryId: null,
            errorCode: null,
            failed: 0,
            failedCategoryId: null,
            forced: false
        };
    }

    function notify(job) {
        var status = publicStatus(job);
        listeners.slice().forEach(function (listener) {
            try { listener(status); } catch (ignoredListener) {}
        });
        if (job.callbacks && job.callbacks.onStatus) {
            try { job.callbacks.onStatus(status); } catch (ignoredCallback) {}
        }
    }

    function watch(listener) {
        if (typeof listener !== 'function') { return function () {}; }
        listeners.push(listener);
        return function () {
            listeners = listeners.filter(function (candidate) { return candidate !== listener; });
        };
    }

    function finishCancelled(job) {
        if (job.finished) { return; }
        job.finished = true;
        job.state = 'CANCELLED';
        job.phase = null;
        job.current = null;
        job.request = null;
        notify(job);
    }

    function cancel() {
        var job = active;
        if (!job || job.state !== 'RUNNING') { return false; }
        job.cancelRequested = true;
        if (job.retryTimer) {
            window.clearTimeout(job.retryTimer);
            job.retryTimer = null;
            finishCancelled(job);
        } else if (job.phase === 'NETWORK' && job.request && job.request.abort) {
            job.request.abort();
            /* Alguns mocks/plataformas não disparam onabort. */
            job.cancelTimer = window.setTimeout(function () { finishCancelled(job); }, 0);
        } else if (job.phase !== 'PERSISTING') { finishCancelled(job); }
        return true;
    }

    function retryable(error) {
        var code = error && (error.code || error.message);
        return ['NETWORK_ERROR', 'NETWORK_TIMEOUT', 'HTTP_ERROR', 'NETWORK_SETUP_FAILED'].indexOf(code) >= 0;
    }

    /* The provider answered, and what it said is only about this category. */
    function categoryLevel(error) {
        var code = error && (error.code || error.message);
        return ['HTTP_ERROR', 'MALFORMED_JSON', 'MALFORMED_CATALOG', 'RESPONSE_TOO_LARGE'].indexOf(code) >= 0;
    }

    function failJob(job, error) {
        var category = job.current;
        if (job.finished) { return; }
        if (job.cancelTimer) { window.clearTimeout(job.cancelTimer); job.cancelTimer = null; }
        if (job.cancelRequested) { finishCancelled(job); return; }
        if (retryable(error) && job.attempt < MAX_NETWORK_ATTEMPTS) {
            job.phase = 'RETRY_WAIT';
            job.retryTimer = window.setTimeout(function () {
                job.retryTimer = null;
                fetchCurrent(job);
            }, RETRY_DELAY_MILLIS);
            notify(job);
            return;
        }
        job.phase = null;
        job.errorCode = error && (error.code || error.message) || 'CATALOGUE_SYNC_FAILED';
        job.request = null;
        if (category && categoryLevel(error)) {
            job.failed += 1;
            job.failureCode = job.errorCode;
            job.consecutiveFailures += 1;
            markCategoryTrouble(job.source.id, category.id, 'failedAt');
            if (job.consecutiveFailures < MAX_CONSECUTIVE_FAILURES) { skipCategory(job, category); return; }
        }
        job.state = 'ERROR';
        notify(job);
    }

    function skipCategory(job, category) {
        job.current = null;
        job.failedCategoryId = category.id;
        notify(job);
        job.failedCategoryId = null;
        window.setTimeout(function () { nextCategory(job); }, 0);
    }

    /*
      The end of the queue. What was put aside is decided here, when the answers
      of the other categories are known: an empty one is believed if the rest of
      the source came with titles.
    */
    function finishQueue(job) {
        var category = job.emptied.shift();
        var removed;
        if (category) {
            if (!job.sawItems) {
                job.failed += 1;
                job.failureCode = 'CATALOGUE_EMPTY';
                markCategoryTrouble(job.source.id, category.id, 'emptyAt');
                finishQueue(job);
                return;
            }
            job.phase = 'PERSISTING';
            BuroStorage.replaceCategoryItems(job.source.id, category.id, [], function (result) {
                job.phase = null;
                markCategoryComplete(job.source.id, category.id, 0);
                job.completed += 1;
                if (!announceCategory(job, category, [], {}, result)) { return; }
                if (job.cancelRequested) { finishCancelled(job); return; }
                finishQueue(job);
            }, function (error) { failJob(job, error); }, { keepReferences: true });
            return;
        }
        removed = Object.keys(job.removedTitleIds);
        /* Only a run that read every category knows that a title is in none. */
        if (!removed.length || !job.whole || job.failed || job.doubtful) { finishComplete(job); return; }
        job.phase = 'PERSISTING';
        BuroStorage.removeOrphanReferences(removed, function (orphans) {
            if (job.callbacks.onOrphans && orphans.length) {
                try { job.callbacks.onOrphans(orphans); } catch (ignoredOrphans) {}
            }
            if (job.cancelRequested) { finishCancelled(job); return; }
            finishComplete(job);
        }, function () { finishComplete(job); });
    }

    function finishComplete(job) {
        if (job.finished) { return; }
        job.finished = true;
        job.state = job.failed ? 'ERROR' : 'COMPLETE';
        job.errorCode = job.failed ? job.failureCode : null;
        job.phase = null;
        job.current = null;
        job.request = null;
        notify(job);
        if (job.callbacks && job.callbacks.onComplete) {
            try { job.callbacks.onComplete(publicStatus(job)); } catch (ignoredComplete) {}
        }
    }

    function nextCategory(job) {
        if (active !== job || job.finished) { return; }
        if (job.cancelRequested) { finishCancelled(job); return; }
        job.current = job.queue.shift() || null;
        job.attempt = 0;
        if (!job.current) { finishQueue(job); return; }
        fetchCurrent(job);
    }

    function announceCategory(job, category, items, artwork, result) {
        var removed = (result && result.removedTitleIds) || [];
        removed.forEach(function (id) { job.removedTitleIds[id] = true; });
        /* Believed or not, an emptied category costs nobody a favourite. */
        if (!items.length && removed.length) { job.doubtful = true; }
        if (job.callbacks && job.callbacks.onCategory) {
            try { job.callbacks.onCategory(category, items, artwork || {}, (result && result.removedItemIds) || []); }
            catch (callbackError) { failJob(job, callbackError); return false; }
        }
        return true;
    }

    function persisted(job, category, items, artwork, result) {
        job.consecutiveFailures = 0;
        if (items.length) { job.sawItems = true; }
        if (result && result.keptEmpty) {
            job.phase = null;
            job.emptied.push(category);
            job.current = null;
            notify(job);
            if (job.cancelRequested) { finishCancelled(job); return; }
            window.setTimeout(function () { nextCategory(job); }, 0);
            return;
        }
        markCategoryComplete(job.source.id, category.id, items.length);
        job.completed += 1;
        job.itemCount += items.length;
        job.phase = null;
        job.request = null;
        job.current = null;
        if (!announceCategory(job, category, items, artwork, result)) { return; }
        notify(job);
        if (job.cancelRequested) { finishCancelled(job); return; }
        window.setTimeout(function () { nextCategory(job); }, 0);
    }

    function fetchCurrent(job) {
        var category = job.current;
        var secret;
        var controller;
        if (active !== job || job.finished) { return; }
        if (job.cancelRequested) { finishCancelled(job); return; }
        job.attempt += 1;
        job.phase = 'NETWORK';
        job.errorCode = null;
        notify(job);
        try { secret = job.callbacks.getSecret(job.source.id); }
        catch (error) { failJob(job, error); return; }
        controller = BuroXtream.loadItems(secret, job.source.id, category.contentType, category, function (items, artwork) {
            secret = null;
            job.request = null;
            if (active !== job || job.finished) { return; }
            if (job.cancelRequested) { finishCancelled(job); return; }
            job.phase = 'PERSISTING';
            notify(job);
            BuroStorage.replaceCategoryItems(job.source.id, category.id, items, function (result) {
                persisted(job, category, items, artwork, result);
            }, function (error) { failJob(job, error); }, {
                keepReferences: true,
                refuseEmpty: !emptyConfirmed(job.source.id, category.id)
            });
        }, function (error) {
            secret = null;
            job.request = null;
            failJob(job, error);
        });
        /* Um adapter de teste pode concluir sincronamente antes de devolver o controller. */
        if (!job.finished && job.phase === 'NETWORK' && job.current === category) { job.request = controller || null; }
    }

    function start(source, categories, callbacks, force) {
        var rows;
        var summary;
        var queue;
        var job;
        function failedBefore(category) {
            return Boolean(summary.saved[category.id] && summary.saved[category.id].failedAt);
        }
        if (!source || source.type !== 'XTREAM' || !BuroDomain.safeId(source.id)) {
            throw new Error('SOURCE_TYPE_UNAVAILABLE');
        }
        callbacks = callbacks || {};
        if (typeof callbacks.getSecret !== 'function') { throw new Error('CREDENTIALS_REQUIRED'); }
        if (active && active.state === 'RUNNING') { cancel(); }
        rows = validCategories(source, categories);
        reconcile(source.id, rows.map(function (category) { return category.id; }));
        if (force) { resetSource(source.id); }
        summary = checkpointSummary(source, rows);
        queue = rows.filter(function (category) {
            var entry = summary.saved[category.id];
            return force || !entry || !Number(entry.completedAt) ||
                Date.now() - Number(entry.completedAt) >= FRESH_MILLIS;
        });
        /* The ones that failed last time go last, so they hold nothing back. */
        queue = queue.filter(function (category) { return !failedBefore(category); })
            .concat(queue.filter(failedBefore));
        active = {
            id: ++nextJobId,
            source: source,
            callbacks: callbacks,
            queue: queue,
            whole: queue.length === rows.length,
            /* Titles whose row went away in this run, still with their favourites
               and progress. A source refresh brings its own. */
            removedTitleIds: {},
            emptied: [],
            sawItems: false,
            doubtful: false,
            failed: 0,
            failureCode: null,
            consecutiveFailures: 0,
            failedCategoryId: null,
            total: rows.length,
            completed: force ? 0 : summary.completed,
            itemCount: force ? 0 : summary.itemCount,
            current: null,
            request: null,
            retryTimer: null,
            cancelTimer: null,
            state: queue.length ? 'RUNNING' : 'COMPLETE',
            phase: null,
            attempt: 0,
            forced: Boolean(force),
            cancelRequested: false,
            finished: !queue.length,
            errorCode: null
        };
        job = active;
        (callbacks.removedTitleIds || []).forEach(function (id) { job.removedTitleIds[id] = true; });
        notify(active);
        if (queue.length) { window.setTimeout(function () { nextCategory(job); }, 0); }
        return publicStatus(active);
    }

    function contains(sourceId, categoryId) {
        if (!active || active.source.id !== sourceId || active.state !== 'RUNNING') { return false; }
        if (active.current && active.current.id === categoryId) { return true; }
        return active.queue.some(function (category) { return category.id === categoryId; });
    }

    return {
        start: start,
        cancel: cancel,
        watch: watch,
        progress: progress,
        contains: contains,
        reconcile: reconcile,
        resetSource: resetSource,
        clearSource: clearSource,
        markCategoryComplete: markCategoryComplete,
        _checkpointKey: CHECKPOINT_KEY
    };
}());
