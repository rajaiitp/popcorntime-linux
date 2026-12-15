(function (App) {
    'use strict';

    // mpv as Popcorn Time's player: it plays every codec Chromium's <video> can't (HEVC,
    // 10-bit, Dolby, DTS, embedded ASS/PGS subtitles) with hardware decoding. The app drives
    // it over mpv's JSON IPC: resume, Trakt, watched, subtitles and the next episode work as
    // in the built-in player, and the Loading view's "playing in mpv" panel shows progress
    // and controls. The copy bundled with the app is preferred (macOS), then a system mpv.
    //
    // On Linux mpv draws inside the app's own window (X11/XWayland --wid) with the app's
    // mpv config (src/app/mpv: uosc controls, the player's keys); elsewhere, or when the
    // window can't be found, in a window of its own.

    var MpvIpc = require('./lib/mpv/ipc');
    var mpvArgs = require('./lib/mpv/args');
    var x11 = require('./lib/mpv/x11');
    var mpvKeys = require('./lib/mpv/keys');
    var collection = App.Device.Collection;

    var LOG_FILE = path.join(os.tmpdir(), 'popcorn-time-mpv.log');
    var CONFIG_DIR = path.join(process.cwd(), 'src', 'app', 'mpv');
    var launches = 0;
    var NOTICE_BEFORE_END = 60; // seconds left when the next episode is announced
    var EXTRA_SUB_LANGS = 2;    // subtitle languages loaded besides the default one

    function notify(title, body, type) {
        App.vent.trigger('notification:show', new App.Model.Notification({
            title: title,
            body: body || '',
            showRestart: false,
            type: type || 'error',
            autoclose: true
        }));
    }

    function isExecutable(file) {
        try {
            fs.accessSync(file, fs.constants.X_OK);
            return fs.statSync(file).isFile();
        } catch (e) {
            return false;
        }
    }

    // Test-run a candidate: a copy that can't start here (too old a macOS for the bundled
    // build, a blocked or broken install) is skipped for the next one.
    function runs(candidate) {
        return new Promise(function (resolve) {
            child.execFile(candidate.path, ['--no-config', '--version'], { timeout: 10000 }, function (err, stdout) {
                var first = String(stdout || '').split('\n')[0];
                if (!err && /^mpv /.test(first)) {
                    resolve(Object.assign({ version: first }, candidate));
                } else {
                    win.warn('mpv: skipping', candidate.path, err ? err.message : first);
                    resolve(null);
                }
            });
        });
    }

    function firstThatRuns(list) {
        return list.reduce(function (found, c) {
            return found.then(function (hit) { return hit || runs(c); });
        }, Promise.resolve(null));
    }

    // The app's X11 window for mpv to draw in, or null: then mpv opens its own window.
    function appWindow() {
        if (process.platform !== 'linux' || Settings.mpvInWindow === false || !process.env.DISPLAY ||
            !fs.existsSync(path.join(CONFIG_DIR, 'mpv.conf'))) {
            return Promise.resolve(null);
        }
        return x11.findAppWindow().then(function (w) {
            if (!w) {
                win.warn('mpv: the app window was not found on X11; mpv opens its own');
            }
            return w ? w.id : null;
        }).catch(function (err) {
            win.warn('mpv: no X11 window to play in:', err.message);
            return null;
        });
    }

    function langName(lang) {
        return ((App.Localization.langcodes || {})[lang] || {}).nativeName || lang;
    }

    // One mpv process at a time, shared by every playback (the next episode loads into it).
    class MpvController {
        constructor() {
            this.proc = null;
            this.ipc = null;
            this.stream = null;
            this.session = null;
            this.embedded = false;
            this.videoShown = false;
            this.reset();
            // inside the app window, keys reach the app when the pointer isn't over the
            // video: pass them on to mpv (its input.conf has the player's keys)
            document.addEventListener('keydown', (e) => this.forwardKey(e), true);
            win.on('enter-fullscreen', () => this.onFullscreen());
            win.on('leave-fullscreen', () => this.onFullscreen());
        }

        reset() {
            this.time = 0;
            this.duration = 0;
            this.paused = false;
            this.loaded = false;
            this.finished = false;
            this.noticeShown = false;
            this.errorShown = false;
            this.pendingSubs = [];
            this.trustStart = 0;
            this.loadingLangs = new Set();
            this.nextShown = undefined;
        }

        alive() {
            return Boolean(this.proc && this.proc.exitCode === null && this.ipc && !this.ipc.closed);
        }

        // --- starting a playback ---

        play(device, streamModel) {
            // An mpv that is still open (the next episode, or a new title started while it
            // plays) takes the new stream; one that is shutting down doesn't.
            var reuse = this.alive() && !this.appStopping;
            if (reuse) {
                this.finishItem();
            }
            this.waitingNext = false;
            this.appStopping = false;
            this.stream = streamModel;
            this.session = App.PlaybackSession.create(streamModel);
            this.reset();
            var item = {
                url: streamModel.get('src'),
                title: this.titleOf(streamModel),
                start: this.session.resumeLocal(),
                subs: streamModel.get('subFile') ? [streamModel.get('subFile')] : []
            };
            this.trustStart = item.start;
            this.listenForDroppedSubs();
            if (reuse) {
                this.loadInto(item);
            } else {
                this.mpvVersion = device.get('version');
                this.launch(device.get('path'), item);
            }
        }

        titleOf(streamModel) {
            var title = streamModel.get('title');
            if (title && this.isTrailer(streamModel)) {
                return title + ' - ' + i18n.__('Trailer');
            }
            if (title) {
                return title;
            }
            var videoFile = streamModel.get('torrentModel') && streamModel.get('torrentModel').get('video_file');
            return videoFile ? videoFile.name : 'Popcorn Time';
        }

        // mpv starts idle (its window shows at once) and gets the file once the control
        // connection is up, so no event about the file can be missed.
        launch(mpvPath, item) {
            // a fresh socket each time: an mpv still exiting removes its own on the way out
            var socket = mpvArgs.socketPath(process.pid + '-' + (++launches));
            try {
                fs.unlinkSync(socket);
            } catch (e) {}
            var token = this.launchToken = {};
            appWindow().then((wid) => {
                if (this.launchToken === token && !this.appStopping) {
                    this.spawn(mpvPath, item, socket, wid);
                }
            });
        }

        spawn(mpvPath, item, socket, wid) {
            var args = mpvArgs.buildArgs({
                socket: socket,
                volume: Settings.playerVolume,
                fullscreen: Settings.alwaysFullscreen,
                logFile: LOG_FILE,
                settings: Settings,
                wid: wid,
                configDir: CONFIG_DIR,
                ytdlPath: mpvArgs.findYtdl(isExecutable),
                lifelineFd: mpvArgs.atLeast(this.mpvVersion, 0, 34) ? 3 : null, // --input-ipc-client: mpv 0.34+
                extra: mpvArgs.extraOptions()
            });
            win.info('mpv: launching', mpvPath, args.join(' '));
            // fd 3, the lifeline: if the app dies (crash, kill), the pipe closes and mpv quits
            // instead of playing on by itself. mpv sends it events too: read and drop them.
            var proc = child.spawn(mpvPath, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe'], env: wid ? mpvArgs.embedEnv() : process.env });
            if (proc.stdio[3]) {
                proc.stdio[3].on('data', () => {});
                proc.stdio[3].on('error', () => {});
            }
            this.proc = proc;
            this.embedded = Boolean(wid);
            this.videoShown = false;
            this.wasFullscreen = win.isFullscreen;
            this.fullscreenApplied = false;
            proc.on('error', (err) => {
                win.error('mpv: could not start', err);
                notify(i18n.__('mpv could not start'), String(err.message || err));
                this.onExit(proc, -1);
            });
            proc.on('exit', (code) => this.onExit(proc, code));

            var ipc = new MpvIpc();
            this.ipc = ipc;
            ipc.connect(socket).then(() => {
                this.wire(ipc);
                this.loadInto(item);
            }).catch((err) => {
                win.error('mpv: IPC', err);
                if (proc.exitCode === null) {
                    proc.kill();
                }
            });
        }

        // Load a file: the first one, or the next episode into the same window.
        loadInto(item) {
            var ipc = this.ipc;
            this.pendingSubs = item.subs;
            Promise.all([
                ipc.set('force-media-title', item.title).catch(() => {}),
                ipc.set('start', item.start > 0 ? String(Math.floor(item.start)) : 'none').catch(() => {})
            ]).then(() => ipc.command(['loadfile', item.url, 'replace'])).catch((err) => {
                win.error('mpv: loadfile', err);
                this.endAll();
            });
        }

        wire(ipc) {
            clearInterval(this.statusTimer);
            ['time-pos', 'duration', 'pause', 'volume', 'mute', 'vo-configured'].forEach((name) => ipc.observe(name).catch(() => {}));
            // for the remote-control API: a seek is done when playback restarts
            ipc.on('playback-restart', () => this.loaded && App.vent.trigger('seekchange'));
            ipc.on('property', (name, value) => this.onProperty(name, value));
            ipc.on('file-loaded', () => this.onLoaded());
            ipc.on('end-file', (e) => this.onEndFile(e));
            ipc.on('client-message', (e) => this.onMessage(e.args || []));
            ipc.on('error', (err) => win.error('mpv: IPC', err));
            // mpv 0.38+: keys that reach back to the app (older mpv: no such command, no keys)
            this.keysBound = false;
            Promise.all([
                ipc.command(['keybind', 'Ctrl+n', 'script-message popcorn-next']),
                ipc.command(['keybind', 'Ctrl+x', 'script-message popcorn-no-next'])
            ]).then(() => { this.keysBound = true; }).catch(() => {});
            // the subtitle look, for what the command line can't say on older mpv
            var props = mpvArgs.subtitleStyle(Settings).props;
            Object.keys(props).forEach((name) => ipc.set(name, props[name]).catch(() => {}));
            this.statusTimer = setInterval(() => this.tick(), 1000);
        }

        // --- while it plays ---

        onProperty(name, value) {
            if (name === 'time-pos' && typeof value === 'number') {
                this.time = value;
            } else if (name === 'duration' && typeof value === 'number') {
                this.duration = value;
            } else if (name === 'volume' && typeof value === 'number') {
                this.volume = value;
                App.vent.trigger('volumechange');
            } else if (name === 'mute') {
                this.muted = Boolean(value);
                App.vent.trigger('volumechange');
            } else if (name === 'vo-configured') {
                this.onVideoShown(Boolean(value));
            } else if (name === 'pause') {
                var was = this.paused;
                this.paused = Boolean(value);
                if (this.loaded && was !== this.paused) {
                    this.session.scrobble(this.paused ? 'pause' : 'start', this.time, this.duration);
                    this.emitStatus();
                    App.vent.trigger(this.paused ? 'player:pause' : 'player:play');
                }
            }
        }

        onLoaded() {
            var first = !this.loaded;
            this.loaded = true;
            this.finished = false;
            var ipc = this.ipc;
            ipc.set('start', 'none').catch(() => {}); // the resume point was for this file only
            this.pendingSubs.forEach((sub) => ipc.command(['sub-add', sub, 'select']).catch(() => {}));
            this.pendingSubs = [];
            ipc.get('duration').then((d) => {
                this.duration = d || this.duration;
                this.session.scrobble('start', this.time, this.duration);
            }).catch(() => {});
            if (first && this.trustStart <= 0) {
                this.session.resumeTrakt().then((pct) => {
                    if (pct > 0 && pct < 95) {
                        win.info('mpv: resuming at', pct + '% (reported by Trakt)');
                        ipc.command(['seek', pct, 'absolute-percent']).catch(() => {});
                    }
                });
            }
            this.addExtraSubtitles(this.stream);
            this.updateButtons();
            this.emitStatus();
            if (first && this.stream.get('metadataCheckRequired')) {
                setTimeout(() => this.askMetadata(), 1000);
            }
        }

        // A local file whose title the app guessed: ask if it's right (the old player's
        // "Currently watching" box). Inside the app window only: the menu is uosc's.
        askMetadata() {
            var m = this.stream;
            if (!this.embedded || !this.alive() || !m || !m.get('metadataCheckRequired')) {
                return;
            }
            var parts = (m.get('title') || '').split(/\s-\s/);
            var what = m.get('episode') ? parts[0] + ', ' + i18n.__('Season %s', m.get('season')) + ', ' +
                i18n.__('Episode %s', m.get('episode')) + (parts[2] ? ': ' + parts[2] : '')
                : m.get('title') + (m.get('year') ? ' (' + m.get('year') + ')' : '');
            this.uosc('open-menu', {
                type: 'popcorn-metadata',
                title: i18n.__('Currently watching') + ': ' + what,
                items: [
                    { title: i18n.__('Correct'), value: 'script-message popcorn-metadata yes' },
                    { title: i18n.__('No, it\'s not that'), value: 'script-message popcorn-metadata no' }
                ]
            });
        }

        // "No, it's not that": play on as a plain file, without the guessed title's Trakt
        // scrobbles, watched mark and subtitles (a subtitle file found next to it stays).
        wrongMetadata() {
            var m = this.stream;
            if (!m || !this.alive()) {
                return;
            }
            this.session.scrobble('stop', this.time, this.duration);
            var title = m.get('filename') || path.basename(String(m.get('src') || ''));
            var subs = m.get('subtitle') || {};
            m.set({
                imdb_id: false, cover: false, title: title, season: false, episode: false,
                tvdb_id: false, episode_id: false, metadataCheckRequired: false,
                subtitle: subs.local ? { local: subs.local } : {}
            });
            var ipc = this.ipc;
            ipc.set('force-media-title', title).catch(() => {});
            ipc.get('track-list').then((tracks) => (tracks || []).filter((t) => t.type === 'sub' && t.external &&
                !(subs.local && t['external-filename'] === subs.local))
                .forEach((t) => ipc.command(['sub-remove', t.id]).catch(() => {})))
                .catch(() => {});
            this.updateButtons();
        }

        onFullscreen() {
            this.updateButtons();
            if (this.alive()) {
                App.vent.trigger('fullscreenchange');
            }
        }

        // --- inside the app window ---

        // mpv's video window inside the app's appeared (a file plays) or went (idle).
        onVideoShown(shown) {
            this.videoShown = shown;
            if (shown && this.embedded && !this.fullscreenApplied) {
                this.fullscreenApplied = true;
                if (Settings.alwaysFullscreen && !win.isFullscreen) {
                    win.enterFullscreen();
                }
            }
        }

        forwardKey(e) {
            if (!this.embedded || !this.videoShown || !this.alive()) {
                return;
            }
            var name = mpvKeys.mpvKey(e);
            if (!name) {
                return;
            }
            // the app's own shortcuts (the Loading view under the video) don't run
            e.preventDefault();
            e.stopImmediatePropagation();
            this.ipc.command(['keypress', name]).catch(() => {});
        }

        // A message to uosc, mpv's controls; objects go as JSON.
        uosc() {
            var args = Array.prototype.slice.call(arguments).map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a)));
            if (this.alive()) {
                this.ipc.command(['script-message-to', 'uosc'].concat(args)).catch(() => {});
            }
        }

        // The Next episode and fullscreen buttons of the control bar (uosc.conf: button:popcorn-*).
        updateButtons() {
            if (!this.embedded || !this.alive()) {
                return;
            }
            var next = this.session && this.session.nextEpisode();
            this.nextShown = Boolean(next);
            this.uosc('set-button', 'popcorn-next', {
                icon: 'skip_next',
                tooltip: next ? i18n.__('Next episode') + (next.get('title') ? ': ' + next.get('title') : '') : '',
                command: 'script-message popcorn-next',
                hide: !next
            });
            this.uosc('set-button', 'popcorn-fullscreen', {
                icon: win.isFullscreen ? 'fullscreen_exit' : 'fullscreen',
                tooltip: win.isFullscreen ? i18n.__('Exit Fullscreen') : i18n.__('Fullscreen'),
                command: 'script-message popcorn-fullscreen'
            });
        }

        toggleFullscreen() {
            if (this.embedded) {
                win.toggleFullscreen();
            } else {
                this.ipc.command(['cycle', 'fullscreen']).catch(() => {});
            }
        }

        // Esc: out of fullscreen, else back to Popcorn Time (as in the old player).
        escape() {
            if (this.embedded && win.isFullscreen) {
                win.leaveFullscreen();
            } else {
                this.endAll();
            }
        }

        // The subtitle menu: tracks loaded in mpv, Popcorn Time's other languages (fetched
        // when picked), a file.
        openSubtitleMenu() {
            var ipc = this.ipc;
            ipc.get('track-list').then((tracks) => {
                var subs = (tracks || []).filter((t) => t.type === 'sub');
                var have = new Set(subs.map((t) => t.lang).filter(Boolean));
                var available = (this.stream && this.stream.get('subtitle')) || {};
                var items = [{ title: i18n.__('Disabled'), value: 'set sid no', active: !subs.some((t) => t.selected) }];
                subs.forEach((t) => items.push({
                    title: t.title || (t.lang ? langName(t.lang) : i18n.__('Track %s', t.id)),
                    hint: t.lang || '',
                    value: 'set sid ' + t.id,
                    active: Boolean(t.selected)
                }));
                var more = Object.keys(available).filter((l) => l !== 'local' && !have.has(l) && !this.loadingLangs.has(l))
                    .sort((a, b) => langName(a).localeCompare(langName(b)));
                if (more.length) {
                    items.push({
                        title: i18n.__('More languages'),
                        hint: String(more.length),
                        items: more.map((l) => ({ title: langName(l), hint: l, value: 'script-message popcorn-sub-lang ' + l }))
                    });
                }
                items.push({ title: i18n.__('Load from a file'), value: 'script-binding uosc/load-subtitles' });
                this.uosc('open-menu', { type: 'popcorn-subtitles', title: i18n.__('Subtitles'), items: items });
            }).catch((err) => win.warn('mpv: subtitle menu', err && err.message));
        }

        tick() {
            if (!this.loaded) {
                return;
            }
            this.emitStatus();
            this.session.preloadIfDue(this.time, this.duration);
            var next = this.session.nextEpisode();
            if (this.embedded && Boolean(next) !== this.nextShown) {
                this.updateButtons();
            }
            var left = this.duration - this.time;
            if (next && !this.noticeShown && this.duration > 0 && left < NOTICE_BEFORE_END && left > 0) {
                this.noticeShown = true;
                var text = this.keysBound ? i18n.__('Next: %s. Ctrl+N plays it now, Ctrl+X cancels', next.get('title') || '')
                    : i18n.__('Next: %s', next.get('title') || '');
                this.ipc.command(['show-text', text, 8000]).catch(() => {});
            }
        }

        emitStatus() {
            if (this.duration <= 0) {
                return;
            }
            if (collection.selected && collection.selected.get('type') !== 'mpv') {
                return;
            }
            App.vent.trigger('device:status', {
                playerState: this.paused ? 'PAUSED' : 'PLAYING',
                currentTime: this.time,
                media: { duration: this.duration }
            });
        }

        onMessage(args) {
            switch (args[0]) {
                case 'popcorn-close':
                    return this.endAll();
                case 'popcorn-escape':
                    return this.escape();
                case 'popcorn-fullscreen':
                    return this.toggleFullscreen();
                case 'popcorn-subtitles':
                    return this.openSubtitleMenu();
                case 'popcorn-sub-lang':
                    return this.loadSubtitleLang(this.stream, args[1], true);
                case 'popcorn-metadata':
                    return args[1] === 'no' && this.wrongMetadata();
            }
            if (args[0] === 'popcorn-next' && this.session && this.session.nextEpisode()) {
                this.finishItem();
                this.playNext();
            } else if (args[0] === 'popcorn-no-next' && this.stream) {
                var torrent = this.stream.get('torrentModel');
                if (torrent) {
                    torrent.set('auto_play', false);
                }
                this.session._next = null;
                this.ipc.command(['show-text', i18n.__('Next episode cancelled'), 3000]).catch(() => {});
                this.updateButtons();
            }
        }

        // --- subtitles ---

        // The default language comes from the streamer (subFile). A couple more of the
        // available languages (the app's language, English) are fetched in the background,
        // so mpv's subtitle key (j) can switch to them.
        addExtraSubtitles(streamModel) {
            var available = streamModel.get('subtitle') || {};
            var defaultLang = streamModel.get('defaultSubtitle');
            _.uniq([Settings.language, 'en'].filter((l) => l && l !== defaultLang && available[l]))
                .slice(0, EXTRA_SUB_LANGS)
                .forEach((lang) => this.loadSubtitleLang(streamModel, lang, false));
        }

        // Fetch one of the stream's subtitle languages and add it to mpv (SELECT: show it).
        loadSubtitleLang(streamModel, lang, select) {
            var available = (streamModel && streamModel.get('subtitle')) || {};
            var videoFile = streamModel && (streamModel.get('videoFile') ||
                (streamModel.get('torrentModel') && streamModel.get('torrentModel').get('video_file') &&
                 streamModel.get('torrentModel').get('video_file').path));
            if (typeof videoFile === 'string' && videoFile.startsWith('file://')) {
                videoFile = decodeURI(videoFile.slice('file://'.length)); // a dropped local file
            }
            if (!lang || !available[lang] || this.loadingLangs.has(lang) || !videoFile || !path.isAbsolute(videoFile) ||
                !App.Subtitles || !App.Subtitles.downloadFromUrl) {
                return;
            }
            this.loadingLangs.add(lang);
            var ipc = this.ipc;
            if (select) {
                ipc.command(['show-text', i18n.__('Loading subtitles…'), 3000]).catch(() => {});
            }
            App.Subtitles.downloadFromUrl({ url: available[lang], path: videoFile, lang: lang }).then((file) => {
                if (this.stream !== streamModel) {
                    return; // another title plays now
                }
                return ipc.command(['sub-add', file, select ? 'select' : 'auto', langName(lang), lang]);
            }).catch((err) => {
                win.warn('mpv: subtitle', lang, err && err.message);
                if (select) {
                    ipc.command(['show-text', i18n.__('Subtitles could not be loaded'), 3000]).catch(() => {});
                }
            }).then(() => this.loadingLangs.delete(lang));
        }

        listenForDroppedSubs() {
            if (this.dropListener) {
                return;
            }
            this.dropListener = () => {
                if (!this.alive() || !Settings.droppedSub) {
                    return;
                }
                var file = path.isAbsolute(Settings.droppedSub) ? Settings.droppedSub
                    : path.join(App.settings.tmpLocation, Settings.droppedSub);
                win.info('mpv: subtitle dropped', file);
                this.ipc.command(['sub-add', file, 'select']).catch(() => {});
            };
            App.vent.on('subtitle:dropped', this.dropListener);
        }

        // --- ending ---

        // Record what was watched, once per item.
        finishItem() {
            if (this.finished || !this.loaded) {
                return;
            }
            this.finished = true;
            this.session.scrobble('stop', this.time, this.duration);
            this.session.close(this.time, this.duration);
        }

        onEndFile(e) {
            if (e.reason === 'eof') {
                this.time = this.duration || this.time;
                this.finishItem();
                this.loaded = false;
                if (this.session.nextEpisode() && this.session.autoPlay()) {
                    this.playNext();
                } else {
                    this.endAll();
                }
            } else if (e.reason === 'error' && this.isTrailer(this.stream)) {
                // most likely no yt-dlp (or YouTube changed again): the browser can play it
                win.error('mpv: trailer', e.file_error);
                notify(i18n.__('The trailer opens in your browser'),
                    i18n.__('To watch trailers in Popcorn Time, install yt-dlp.'), 'info');
                nw.Shell.openExternal(this.stream.get('src'));
                this.errorShown = true;
                this.endAll();
            } else if (e.reason === 'error') {
                win.error('mpv: playback error', e.file_error);
                notify(i18n.__('mpv could not play this stream'), e.file_error || '');
                this.errorShown = true;
                this.finishItem();
                this.endAll();
            }
            // 'stop' (a new file replaced it) and 'quit' (the process exits) need nothing here
        }

        isTrailer(streamModel) {
            return Boolean(streamModel) && streamModel.get('type') === 'video/youtube';
        }

        // Close this stream and start the next episode's; it loads into this mpv when ready.
        playNext() {
            var next = this.session.nextEpisode();
            this.loaded = false;
            // Ctrl+N mid-episode: stop it (mpv stays open, idle) before its stream goes away
            this.ipc.command(['stop']).catch(() => {});
            this.ipc.command(['show-text', i18n.__('Loading the next episode…'), 600000]).catch(() => {});
            next.set('device', collection.selected);
            this.switching = true; // this stream:stop is ours
            App.vent.trigger('player:close');
            App.vent.trigger('preload:stop');
            App.vent.trigger('stream:stop');
            this.switching = false;
            App.vent.trigger('stream:start', next);
            // until it plays, a cancel in the app (stream:stop) closes the waiting mpv
            this.waitingNext = true;
        }

        // The app stopped the stream (Cancel while the next episode connects, a file
        // dropped on the window...): mpv can't go on without it.
        onStreamStop() {
            if (this.switching || this.appStopping || !this.alive()) {
                return;
            }
            if (this.waitingNext) {
                this.waitingNext = false;
                this.endAll();
            } else {
                this.stop();
            }
        }

        // Popcorn Time is closing.
        kill() {
            if (this.proc && this.proc.exitCode === null) {
                this.proc.kill();
            }
        }

        // Nothing more to play: close mpv and the stream.
        endAll() {
            this.appStopping = false;
            this.quit();
        }

        // The app stops playback (Cancel / Stop in the Loading view, which then stops the stream).
        stop() {
            this.appStopping = true;
            this.waitingNext = false;
            this.finishItem();
            this.quit();
        }

        quit() {
            this.saveVolume();
            var proc = this.proc;
            if (this.alive()) {
                this.ipc.command(['quit']).catch(() => {});
            }
            if (proc) {
                setTimeout(() => {
                    if (proc.exitCode === null) {
                        proc.kill();
                    }
                }, 3000);
            }
        }

        saveVolume() {
            if (typeof this.volume === 'number') {
                AdvSettings.set('playerVolume', String(Math.min(this.volume, 100) / 100));
            }
        }

        // mpv exited: the user closed it, or we quit it.
        onExit(proc, code) {
            if (proc !== this.proc || this.exited === proc) {
                return;
            }
            this.exited = proc;
            clearInterval(this.statusTimer);
            if (this.ipc) {
                this.ipc.close();
            }
            if (this.dropListener) {
                App.vent.off('subtitle:dropped', this.dropListener);
                this.dropListener = null;
            }
            if (code !== 0 && code !== null && !this.loaded && !this.finished && !this.appStopping && !this.errorShown) {
                notify(i18n.__('mpv could not play this stream'), i18n.__('Its log is at %s', LOG_FILE));
            }
            this.finishItem();
            this.saveVolume();
            // back to the window as it was before playing (as the old player did)
            if (this.embedded && !this.wasFullscreen && win.isFullscreen) {
                win.leaveFullscreen();
            }
            var byApp = this.appStopping;
            this.proc = null;
            this.ipc = null;
            this.embedded = false;
            this.videoShown = false;
            this.waitingNext = false;
            if (!byApp) {
                App.vent.trigger('player:close');
                App.vent.trigger('stream:stop');
                App.vent.trigger('preload:stop');
            }
        }
    }

    var controller = new MpvController();
    App.vent.on('stream:stop', () => controller.onStreamStop());

    // The player as the rest of the app sees it (the remote-control API, httpapi.js).
    // Volume is 0..1, as the old built-in player had it.
    var command = (args) => (controller.alive() ? controller.ipc.command(args).catch(() => {}) : Promise.resolve());
    App.Player = {
        active: () => controller.alive() && controller.loaded,
        stream: () => controller.stream,
        state: () => ({
            playing: !controller.paused,
            currentTime: controller.time,
            duration: controller.duration,
            volume: Math.min(1, (typeof controller.volume === 'number' ? controller.volume : 100) / 100),
            muted: Boolean(controller.muted),
            fullscreen: controller.embedded ? win.isFullscreen : false
        }),
        // the language of the subtitles shown, '' for none
        subtitleLang: () => (controller.alive() ? controller.ipc.get('current-tracks/sub/lang').catch(() => '') : Promise.resolve(''))
            .then((lang) => lang || ''),
        togglePause: () => command(['cycle', 'pause']),
        toggleMute: () => command(['cycle', 'mute']),
        // (mpv's set takes its value as a string)
        setVolume: (level) => (level > 0 ? command(['set', 'mute', 'no']).then(() => command(['set', 'volume', String(Math.round(Math.min(level, 1) * 100))]))
            : command(['set', 'mute', 'yes'])),
        seekBy: (seconds) => command(['seek', seconds, 'relative']),
        subtitleOffset: (seconds) => command(['add', 'sub-delay', seconds]),
        toggleSubtitles: () => command(['cycle', 'sub-visibility']),
        toggleCrop: () => command(['cycle-values', 'panscan', '0.0', '1.0']),
        toggleFullscreen: () => controller.alive() && controller.toggleFullscreen(),
        // 'no-subs', or a language: a track mpv has, else fetched from the stream's list
        setSubtitle: (lang) => {
            if (!controller.alive()) {
                return Promise.resolve();
            }
            if (lang === 'no-subs') {
                return command(['set', 'sid', 'no']);
            }
            return controller.ipc.get('track-list').then((tracks) => {
                var track = (tracks || []).find((t) => t.type === 'sub' && t.lang === lang);
                if (track) {
                    return command(['set', 'sid', String(track.id)]);
                }
                controller.loadSubtitleLang(controller.stream, lang, true);
            }).catch(() => {});
        }
    };
    win.on('close', () => controller.kill()); // app.js's handler closes the window
    process.on('exit', () => controller.kill());

    // mpv is Popcorn Time's player: it takes the place of the 'local' device. Settings
    // saved while it was a separate choice ('mpv') point to 'local' again.
    App.vent.on('db:ready', function () {
        if (Settings.chosenPlayer === 'mpv') {
            // AdvSettings.set updates Settings only once the database write is done, and the
            // main window restores the player from Settings meanwhile: set both now
            Settings.chosenPlayer = 'local';
            AdvSettings.set('chosenPlayer', 'local');
            collection.setDevice('local');
        }
    });

    // No mpv: the plain 'local' device stays, and can't play.
    App.vent.on('stream:local', function () {
        App.vent.trigger('notification:show', new App.Model.Notification({
            title: i18n.__('Popcorn Time needs mpv to play videos'),
            body: process.platform === 'darwin' ? i18n.__('Install mpv (mpv.io, or brew install mpv), then restart Popcorn Time.')
                : i18n.__('Install mpv with your package manager (for example: sudo apt install mpv), then restart Popcorn Time.'),
            showRestart: true,
            type: 'error'
        }));
        App.vent.trigger('player:close');
        App.vent.trigger('stream:stop');
        App.vent.trigger('preload:stop');
    });

    class MpvPlayer extends App.Device.Loaders.Device {
        constructor(attrs) {
            super(Object.assign({
                id: 'local',
                type: 'mpv',
                typeFamily: 'internal', // a local player: the stream stays on 127.0.0.1
                name: 'Popcorn Time'
            }, attrs));
        }

        play(streamModel) {
            controller.play(this, streamModel);
        }

        pause() {
            if (controller.alive()) {
                controller.ipc.set('pause', true).catch(() => {});
            }
        }

        unpause() {
            if (controller.alive()) {
                controller.ipc.set('pause', false).catch(() => {});
            }
        }

        stop() {
            controller.stop();
        }

        forward() {
            this.seekBy(30);
        }

        backward() {
            this.seekBy(-30);
        }

        seekBy(seconds) {
            if (controller.alive()) {
                controller.ipc.command(['seek', seconds, 'relative']).catch(() => {});
            }
        }

        seekTo(seconds) {
            if (controller.alive()) {
                controller.ipc.command(['seek', seconds, 'absolute']).catch(() => {});
            }
        }

        seekPercentage(percentage) {
            if (controller.alive()) {
                controller.ipc.command(['seek', percentage, 'absolute-percent']).catch(() => {});
            }
        }

        updateStatus() {
            controller.emitStatus();
        }

        static scan() {
            var list = mpvArgs.candidates().filter(function (c) { return isExecutable(c.path); });
            return firstThatRuns(list).then(function (found) {
                if (!found) {
                    win.info('mpv: not found');
                    return;
                }
                win.info('mpv: using', found.path, found.bundled ? '(bundled)' : '', found.version);
                // replace the plain 'local' device, first in the list, still selected if it was
                var old = collection.get('local');
                var wasSelected = !collection.selected || collection.selected === old;
                collection.remove(old);
                collection.add(new MpvPlayer({ path: found.path, bundled: Boolean(found.bundled), version: found.version }), { at: 0 });
                if (wasSelected) {
                    collection.setDevice('local');
                }
            });
        }
    }

    App.Device.Loaders.Mpv = MpvPlayer;
})(window.App);
