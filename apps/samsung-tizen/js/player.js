/* AVPlay state adapter. Playback URLs stay only in AVPlay memory. */
var BuroPlayer = (function () {
    'use strict';

    var listeners = {
        onStatus: function () {}, onError: function () {}, onTime: function () {},
        onSubtitle: function () {}, onComplete: function () {}
    };
    var phase = 'IDLE';
    var session = 0;

    /*
      O AVPlay nao oferece dois controles separados para "comece agora" e
      "mantenha minutos a frente". setBufferingParam define quanto precisa
      chegar ANTES de iniciar ou retomar, em segundos, e a documentacao exige
      no minimo quatro. Pedir 120 ali faria a tela esperar dois minutos.

      Usamos o minimo oficial nos dois cenarios: a imagem entra cedo e o AVPlay
      continua abastecendo o proprio buffer enquanto reproduz.
    */
    var FAST_START_BUFFER_SECONDS = 4;
    var PREPARE_TIMEOUT_MS = 20000;
    var prepareTimer = null;
    var audioTrackPosition = -1;
    var subtitleTrackPosition = -1;
    var subtitlesSilent = false;
    var playbackRate = 1;
    var displayMode = 'LETTER_BOX';
    var DISPLAY_MODES = [
        { id: 'LETTER_BOX', api: 'PLAYER_DISPLAY_MODE_LETTER_BOX' },
        { id: 'FULL_SCREEN', api: 'PLAYER_DISPLAY_MODE_FULL_SCREEN' },
        { id: 'AUTO_ASPECT_RATIO', api: 'PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO' }
    ];

    function available() {
        return typeof webapis !== 'undefined' && Boolean(webapis.avplay);
    }

    var subtitleOffsetMs = 0;

    function styledSubtitlesAvailable() {
        return available() && typeof webapis.avplay.setSilentSubtitle === 'function';
    }

    function clearSubtitleCue() { listeners.onSubtitle('', 0); }

    /*
      O atraso da legenda, em milissegundos.

      Numa lista IPTV a legenda dessincroniza do audio com frequencia: o
      provedor remuxa o arquivo e o offset embutido deixa de valer. Sem ajuste a
      unica saida e desligar a legenda.

      setSubtitlePosition existe em parte dos firmwares e resolve na fonte,
      antes de o texto chegar. Onde nao existe, subtitleOffsetMs guarda o
      valor e quem desenha a legenda o aplica — a que chega adiantada espera, e
      a atrasada aparece de imediato porque o tempo dela ja passou.

      Nao ha equivalente para o audio: o AVPlay nao expoe atraso de faixa, e
      fingir um controle que nao funciona seria pior do que nao ter nenhum.
    */
    function subtitleOffsetAvailable() {
        return available() && typeof webapis.avplay.setSubtitlePosition === 'function';
    }

    function setSubtitleOffset(milliseconds) {
        var value = Math.max(-10000, Math.min(10000, Number(milliseconds) || 0));
        subtitleOffsetMs = value;
        if (subtitleOffsetAvailable()) {
            try { webapis.avplay.setSubtitlePosition(value); }
            catch (ignoredOffset) { /* Fica o atraso aplicado no desenho. */ }
        }
        return value;
    }

    function subtitleOffset() { return subtitleOffsetMs; }

    /*
      O que esta reproducao consegue dizer sobre si.

      Cada leitura vem separada e com a propria guarda porque o AVPlay nao e
      uniforme entre modelos: uma TV devolve resolucao e nao devolve bitrate,
      outra lanca em vez de devolver vazio. Um bloco unico dentro de um
      try/catch perderia tudo por causa de uma chamada que falha.

      O que nao vier fica ausente do resultado, e a tela nao inventa um
      tracinho no lugar: uma linha "Bitrate: —" e pior do que a ausencia da
      linha, porque parece um numero que deveria estar la e nao esta.

      `getStreamingProperty` responde por bitrate e buffer; `getCurrentStreamInfo`
      pelas faixas. Nenhuma das duas e obrigatoria na plataforma.
    */
    function readStreamingProperty(name) {
        var raw;
        if (!available() || typeof webapis.avplay.getStreamingProperty !== 'function') { return null; }
        try { raw = webapis.avplay.getStreamingProperty(name); }
        catch (ignored) { return null; }
        return raw === undefined || raw === null || raw === '' ? null : String(raw);
    }

    function videoTrackInfo() {
        var tracks;
        var found = null;
        if (!available() || typeof webapis.avplay.getCurrentStreamInfo !== 'function') { return null; }
        try { tracks = webapis.avplay.getCurrentStreamInfo(); }
        catch (ignored) { return null; }
        (tracks || []).forEach(function (track) {
            var extra;
            if (found || !track || String(track.type).toUpperCase() !== 'VIDEO') { return; }
            /* `extra_info` chega como JSON em texto na maioria dos firmwares,
               e ja como objeto em alguns. */
            extra = track.extra_info;
            if (typeof extra === 'string') {
                try { extra = JSON.parse(extra); } catch (ignoredParse) { extra = null; }
            }
            found = extra && typeof extra === 'object' ? extra : null;
        });
        return found;
    }

    function statistics() {
        var video = videoTrackInfo();
        var bitrate = readStreamingProperty('CURRENT_BANDWIDTH');
        var buffered = readStreamingProperty('AVAILABLE_BITRATE');
        var stats = {};
        var width = video && Number(video.Width || video.width);
        var height = video && Number(video.Height || video.height);
        if (width > 0 && height > 0) { stats.resolution = width + '\u00d7' + height; }
        if (video && (video.Codec || video.codec)) { stats.codec = String(video.Codec || video.codec); }
        if (bitrate && Number(bitrate) > 0) { stats.bitrateKbps = Math.round(Number(bitrate) / 1000); }
        if (buffered) { stats.bitrates = String(buffered); }
        return stats;
    }

    function status(code, value) { listeners.onStatus(code, value); }

    function clearPrepareTimer() {
        if (prepareTimer !== null && typeof clearTimeout === 'function') {
            clearTimeout(prepareTimer);
        }
        prepareTimer = null;
    }

    function startPrepareTimer(token) {
        clearPrepareTimer();
        if (typeof setTimeout !== 'function') { return; }
        prepareTimer = setTimeout(function () {
            prepareTimer = null;
            if (token === session && phase === 'OPEN') {
                fail({ code: 'PLAYBACK_CONNECTION' });
            }
        }, PREPARE_TIMEOUT_MS);
    }

    function safeClose() {
        var current;
        clearPrepareTimer();
        clearSubtitleCue();
        if (!available()) { phase = 'IDLE'; return; }
        try {
            current = webapis.avplay.getState ? webapis.avplay.getState() : phase;
            if (current === 'PLAYING' || current === 'PAUSED' || current === 'READY') {
                webapis.avplay.stop();
            }
        } catch (ignoredStop) { /* close abaixo continua sendo necessário. */ }
        try { webapis.avplay.close(); } catch (ignoredClose) { /* Já estava fechado. */ }
        phase = 'IDLE';
    }

    function fail(error) {
        safeClose();
        listeners.onError(error && error.code ? error : { code: 'PLAYBACK_UNKNOWN' });
    }

    function classifyFailure(error) {
        var value = String(error && (error.name || error.message || error) || '').toLowerCase();
        if (/invalidaccess|no[_\s-]*such[_\s-]*file|not[_\s-]*found|\b(401|403|404|410)\b/.test(value)) {
            return { code: 'PLAYBACK_SOURCE_UNAVAILABLE' };
        }
        if (/network|connection|timeout|ioerror/.test(value)) { return { code: 'PLAYBACK_CONNECTION' }; }
        if (/codec|decoder|format|unsupported|not[_\s-]*supported/.test(value)) { return { code: 'PLAYBACK_UNSUPPORTED' }; }
        return { code: 'PLAYBACK_UNKNOWN' };
    }

    function displayModeAvailable() {
        return available() && typeof webapis.avplay.setDisplayMethod === 'function';
    }

    function displayModeEntry(id) {
        var result = DISPLAY_MODES[0];
        DISPLAY_MODES.some(function (entry) {
            if (entry.id === id) { result = entry; return true; }
            return false;
        });
        return result;
    }

    function applyDisplayMode(id) {
        var entry = displayModeEntry(id);
        if (!displayModeAvailable()) { return false; }
        try {
            webapis.avplay.setDisplayMethod(entry.api);
            displayMode = entry.id;
            status('DISPLAY_MODE', displayMode);
            return true;
        } catch (ignoredDisplayMode) {
            status('UNAVAILABLE');
            return false;
        }
    }

    function cycleDisplayMode() {
        var index;
        if (!displayModeAvailable() || (phase !== 'OPEN' && phase !== 'PLAYING' && phase !== 'PAUSED')) { return false; }
        index = DISPLAY_MODES.map(function (entry) { return entry.id; }).indexOf(displayMode);
        return applyDisplayMode(DISPLAY_MODES[(index + 1) % DISPLAY_MODES.length].id);
    }

    function callbacks(token) {
        return {
            onbufferingstart: function () { if (token === session) { status('BUFFERING'); } },
            onbufferingprogress: function (percent) {
                if (token === session) { status('BUFFERING', Math.round(Number(percent) || 0)); }
            },
            onbufferingcomplete: function () { if (token === session) { status('PLAYING'); } },
            oncurrentplaytime: function (time) {
                var duration = 0;
                if (token !== session) { return; }
                try { duration = Number(webapis.avplay.getDuration()) || 0; } catch (ignoredDuration) {}
                listeners.onTime(Number(time) || 0, duration);
            },
            onevent: function () {},
            onsubtitlechange: function (duration, value) {
                if (token === session && !subtitlesSilent) {
                    listeners.onSubtitle(String(value || ''), Math.max(0, Number(duration) || 0));
                }
            },
            ondrmevent: function () {},
            onstreamcompleted: function () {
                if (token === session) { clearSubtitleCue(); status('ENDED'); listeners.onComplete(); safeClose(); }
            },
            onerror: function (error) {
                if (token === session) {
                    fail(classifyFailure(error));
                }
            }
        };
    }

    /*
      Quanto o player le a frente da imagem, e por que a resposta muda.

      Um filme que para porque a conexao tropecou dez segundos e a falha mais
      visivel deste aplicativo, e e evitavel: um filme e um arquivo, entao o
      player pode estar minutos a frente e nao notar um corte tao curto.

      Um canal ao vivo nao tem "a frente": o que ainda nao foi transmitido nao
      pode ser lido cedo. Um buffer grande ali nao compra nada e custa duas
      coisas — o canal comeca mais tarde, e a imagem fica atrasada, o que
      transforma um jogo no grito do vizinho chegando antes do gol.

      Neither AVPlay parameter means "read this far ahead"; AVPlay decides that
      by itself. PLAYER_BUFFER_FOR_PLAY is how much must arrive before the first
      picture, and PLAYER_BUFFER_FOR_RESUME how much must arrive before the
      picture comes back after the buffer ran dry. The shared
      PlaybackBuffering.ON_DEMAND_MILLIS is a read-ahead, so its two minutes do
      not belong here: they would keep a film frozen until two minutes had been
      downloaded again.

      A film waits a little longer than the start does, so a weak connection
      does not stop again right away. A live channel takes the official minimum.
    */
    var ON_DEMAND_RESUME_SECONDS = 12;
    var LIVE_RESUME_SECONDS = 4;

    function applyFastStartBuffering(isLive) {
        try {
            if (webapis.avplay.setBufferingParam) {
                webapis.avplay.setBufferingParam(
                    'PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', FAST_START_BUFFER_SECONDS
                );
                webapis.avplay.setBufferingParam(
                    'PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND',
                    isLive ? LIVE_RESUME_SECONDS : ON_DEMAND_RESUME_SECONDS
                );
            }
        } catch (ignore) {
            /* Uma televisao sem esta API reproduz na mesma, com o buffer que ja tinha. */
        }
    }

    /* `displayRect` is only given by the channel preview; without it the
       picture takes the whole screen. */
    function play(url, startPositionMs, isLive, displayRect) {
        var token;
        var rect = displayRect || { left: 0, top: 0, width: 1920, height: 1080 };
        var initialPosition = Math.max(0, Number(startPositionMs) || 0);
        if (!available()) {
            fail({ code: 'PLAYBACK_UNSUPPORTED' });
            return;
        }
        session += 1;
        token = session;
        audioTrackPosition = -1;
        subtitleTrackPosition = -1;
        subtitlesSilent = false;
        playbackRate = 1;
        displayMode = 'LETTER_BOX';
        safeClose();
        try {
            webapis.avplay.open(url);
            phase = 'OPEN';
            webapis.avplay.setListener(callbacks(token));
            webapis.avplay.setDisplayRect(rect.left, rect.top, rect.width, rect.height);
            if (displayModeAvailable()) { applyDisplayMode(displayMode); }
            /* Antes de preparar: o limite so pode ser definido no estado IDLE.
               `isLive` decide o tamanho — um canal nao tem o que ler adiante. */
            applyFastStartBuffering(isLive);
            status('PREPARING');
            startPrepareTimer(token);
            webapis.avplay.prepareAsync(function () {
                var started = false;
                function startPrepared() {
                    if (started || token !== session) { return; }
                    started = true;
                    try {
                        /*
                          Silent subtitle mode keeps AVPlay's native glyph layer hidden while
                          preserving onsubtitlechange events. The shell can then apply the same
                          size/colour/background preferences as Android without parsing the stream.
                        */
                        if (styledSubtitlesAvailable()) { webapis.avplay.setSilentSubtitle(true); }
                        webapis.avplay.play();
                        phase = 'PLAYING';
                        status('PLAYING');
                    } catch (error) { fail(classifyFailure(error)); }
                }
                clearPrepareTimer();
                if (token !== session) { return; }
                if (initialPosition > 0 && typeof webapis.avplay.seekTo === 'function') {
                    status('RESUMING');
                    try { webapis.avplay.seekTo(initialPosition, startPrepared, startPrepared); }
                    catch (ignoredInitialSeek) { startPrepared(); }
                } else { startPrepared(); }
            }, function (error) {
                clearPrepareTimer();
                if (token === session) { fail(classifyFailure(error)); }
            });
        } catch (error) { fail(classifyFailure(error)); }
    }

    function stop() {
        session += 1;
        safeClose();
    }

    function pause() {
        if (!available() || phase !== 'PLAYING') { return; }
        try { webapis.avplay.pause(); phase = 'PAUSED'; status('PAUSED'); }
        catch (error) { fail(classifyFailure(error)); }
    }

    function resume() {
        if (!available() || phase !== 'PAUSED') { return; }
        try { webapis.avplay.play(); phase = 'PLAYING'; status('PLAYING'); }
        catch (error) { fail(classifyFailure(error)); }
    }

    /*
      The TV takes the hardware decoder away when the app leaves the screen.
      AVPlay keeps the session only when it is told so, and both calls answer
      whether it worked: a caller that gets false has to open the stream again.
    */
    function suspend() {
        if (!available() || (phase !== 'PLAYING' && phase !== 'PAUSED') ||
                typeof webapis.avplay.suspend !== 'function') { return false; }
        try { webapis.avplay.suspend(); return true; }
        catch (ignoredSuspend) { return false; }
    }

    function restore() {
        if (!available() || (phase !== 'PLAYING' && phase !== 'PAUSED') ||
                typeof webapis.avplay.restore !== 'function') { return false; }
        try { webapis.avplay.restore(); return true; }
        catch (ignoredRestore) { return false; }
    }

    function togglePause() {
        if (phase === 'PLAYING') { pause(); }
        else if (phase === 'PAUSED') { resume(); }
    }

    function seekBy(offsetMs) {
        var amount = Math.abs(Number(offsetMs) || 0);
        if (!available() || (phase !== 'PLAYING' && phase !== 'PAUSED') || !amount) { return; }
        try {
            if (offsetMs > 0 && webapis.avplay.jumpForward) {
                webapis.avplay.jumpForward(amount, function () { status('SEEK_FORWARD'); }, function () {});
            } else if (offsetMs < 0 && webapis.avplay.jumpBackward) {
                webapis.avplay.jumpBackward(amount, function () { status('SEEK_BACK'); }, function () {});
            }
        } catch (ignoredSeek) { status('UNAVAILABLE'); }
    }

    function tracksOf(type) {
        var tracks = [];
        if (!available() || !webapis.avplay.getTotalTrackInfo) { return tracks; }
        try {
            tracks = webapis.avplay.getTotalTrackInfo().filter(function (track) { return track.type === type; });
        } catch (ignoredTracks) { tracks = []; }
        return tracks;
    }

    function trackLabel(track, position) {
        var info = {};
        var label;
        try { info = track.extra_info ? JSON.parse(track.extra_info) : {}; } catch (ignoredInfo) { info = {}; }
        label = info.track_lang || info.language || info.lang || info.title || info.name;
        label = String(label || '').replace(/^\s+|\s+$/g, '').substring(0, 48);
        return label || '#' + (position + 1);
    }

    function trackOptions(type) {
        return tracksOf(type).map(function (track, position) {
            return {
                index: Number(track.index),
                label: trackLabel(track, position),
                selected: type === 'AUDIO' ? position === audioTrackPosition :
                    (!subtitlesSilent && position === subtitleTrackPosition)
            };
        });
    }

    function selectTrack(type, trackIndex) {
        var tracks = tracksOf(type);
        var position = -1;
        var selector;
        tracks.some(function (track, index) {
            if (Number(track.index) === Number(trackIndex)) { position = index; return true; }
            return false;
        });
        selector = webapis.avplay.setSelectTrack || webapis.avplay.selectTrack;
        if (position < 0 || !selector) { status('UNAVAILABLE'); return false; }
        try {
            if (type === 'TEXT') {
                subtitlesSilent = false;
                if (styledSubtitlesAvailable()) { webapis.avplay.setSilentSubtitle(true); }
                subtitleTrackPosition = position;
            } else { audioTrackPosition = position; }
            selector.call(webapis.avplay, type, tracks[position].index);
            status(type === 'AUDIO' ? 'AUDIO_SELECTED' : 'SUBTITLE_SELECTED', (position + 1) + '/' + tracks.length);
            return true;
        } catch (ignoredSelect) { status('UNAVAILABLE'); return false; }
    }

    function cycleTrack(type) {
        var tracks = tracksOf(type);
        var position;
        var track;
        if (!tracks.length || !(webapis.avplay.setSelectTrack || webapis.avplay.selectTrack)) {
            status(type === 'AUDIO' ? 'NO_AUDIO_TRACKS' : 'NO_SUBTITLE_TRACKS'); return;
        }
        if (type === 'AUDIO') {
            audioTrackPosition = (audioTrackPosition + 1) % tracks.length;
            position = audioTrackPosition;
        } else {
            subtitlesSilent = false;
            subtitleTrackPosition = (subtitleTrackPosition + 1) % tracks.length;
            position = subtitleTrackPosition;
        }
        track = tracks[position];
        selectTrack(type, track.index);
    }

    function toggleSubtitles() {
        if (!styledSubtitlesAvailable()) { cycleTrack('TEXT'); return; }
        subtitlesSilent = !subtitlesSilent;
        try {
            webapis.avplay.setSilentSubtitle(true);
            if (subtitlesSilent) { clearSubtitleCue(); }
            status(subtitlesSilent ? 'SUBTITLES_OFF' : 'SUBTITLES_ON');
        }
        catch (ignoredSubtitle) { status('UNAVAILABLE'); }
    }

    function disableSubtitles() {
        if (!styledSubtitlesAvailable()) { return false; }
        subtitlesSilent = true;
        try { webapis.avplay.setSilentSubtitle(true); clearSubtitleCue(); status('SUBTITLES_OFF'); return true; }
        catch (ignoredSubtitle) { status('UNAVAILABLE'); return false; }
    }

    function playbackRates() {
        if (!available() || typeof webapis.avplay.setSpeed !== 'function') { return []; }
        /* AVPlay recebe multiplicadores inteiros; 1x e 2x são a interseção útil com o Media3. */
        return [1, 2];
    }

    function setPlaybackRate(rate) {
        rate = Number(rate);
        if (playbackRates().indexOf(rate) < 0 || (phase !== 'PLAYING' && phase !== 'PAUSED')) { return false; }
        try {
            webapis.avplay.setSpeed(rate);
            playbackRate = rate;
            status('SPEED', rate);
            return true;
        } catch (ignoredSpeed) {
            status('UNAVAILABLE');
            return false;
        }
    }

    function setListeners(next) {
        next = next || {};
        listeners.onStatus = next.onStatus || listeners.onStatus;
        listeners.onError = next.onError || listeners.onError;
        listeners.onTime = next.onTime || listeners.onTime;
        listeners.onSubtitle = next.onSubtitle || listeners.onSubtitle;
        listeners.onComplete = next.onComplete || listeners.onComplete;
    }

    return {
        play: play,
        stop: stop,
        pause: pause,
        resume: resume,
        suspend: suspend,
        restore: restore,
        togglePause: togglePause,
        seekBy: seekBy,
        cycleAudio: function () { cycleTrack('AUDIO'); },
        cycleSubtitle: function () { cycleTrack('TEXT'); },
        trackOptions: trackOptions,
        selectTrack: selectTrack,
        disableSubtitles: disableSubtitles,
        toggleSubtitles: toggleSubtitles,
        statistics: statistics,
        setSubtitleOffset: setSubtitleOffset,
        subtitleOffset: subtitleOffset,
        playbackRates: playbackRates,
        playbackRate: function () { return playbackRate; },
        setPlaybackRate: setPlaybackRate,
        playbackRateAvailable: function () { return playbackRates().length > 0; },
        displayModeAvailable: displayModeAvailable,
        styledSubtitlesAvailable: styledSubtitlesAvailable,
        displayMode: function () { return displayMode; },
        displayModes: function () { return DISPLAY_MODES.map(function (entry) { return entry.id; }); },
        cycleDisplayMode: cycleDisplayMode,
        isPlaying: function () { return phase === 'PLAYING' || phase === 'PAUSED' || phase === 'OPEN'; },
        isPaused: function () { return phase === 'PAUSED'; },
        setListeners: setListeners,
        available: available
    };
}());
