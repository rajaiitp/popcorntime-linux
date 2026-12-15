(function (App) {
    'use strict';

    // mpv as Popcorn Time's player: it plays every codec Chromium's <video> can't (HEVC,
    // 10-bit, Dolby, DTS, embedded ASS/PGS subtitles) with hardware decoding. The app drives
    // it over mpv's JSON IPC: resume, Trakt, watched, subtitles and the next episode work as
    // in the built-in player, and the Loading view's "playing in mpv" panel shows progress
    // and controls. The copy bundled with the app is preferred (macOS), then a system mpv.

    var MpvIpc = require('./lib/mpv/ipc');
    var mpvArgs = require('./lib/mpv/args');
    var collection = App.Device.Collection;

    var LOG_FILE = path.join(os.tmpdir(), 'popcorn-time-mpv.log');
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

    // One mpv process at a time, shared by every playback (the next episode loads into it).
    class MpvController {
        constructor() {
            this.proc = null;
            this.ipc = null;
            this.stream = null;
            this.session = null;
            this.reset();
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
                this.launch(device.get('path'), item);
            }
        }

        titleOf(streamModel) {
            var title = streamModel.get('title');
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
            var args = mpvArgs.buildArgs({
                socket: socket,
                volume: Settings.playerVolume,
                fullscreen: Settings.alwaysFullscreen,
                logFile: LOG_FILE,
                settings: Settings
            });
            win.info('mpv: launching', mpvPath, args.join(' '));
            var proc = child.spawn(mpvPath, args, { stdio: 'ignore' });
            this.proc = proc;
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
            ['time-pos', 'duration', 'pause', 'volume'].forEach((name) => ipc.observe(name).catch(() => {}));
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
            } else if (name === 'pause') {
                var was = this.paused;
                this.paused = Boolean(value);
                if (this.loaded && was !== this.paused) {
                    this.session.scrobble(this.paused ? 'pause' : 'start', this.time, this.duration);
                    this.emitStatus();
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
            this.emitStatus();
        }

        tick() {
            if (!this.loaded) {
                return;
            }
            this.emitStatus();
            this.session.preloadIfDue(this.time, this.duration);
            var next = this.session.nextEpisode();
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
            if (collection.selected && collection.selected.id !== 'mpv') {
                return;
            }
            App.vent.trigger('device:status', {
                playerState: this.paused ? 'PAUSED' : 'PLAYING',
                currentTime: this.time,
                media: { duration: this.duration }
            });
        }

        onMessage(args) {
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
            }
        }

        // --- subtitles ---

        // The default language comes from the streamer (subFile). A couple more of the
        // available languages (the app's language, English) are fetched in the background,
        // so mpv's subtitle key (j) can switch to them.
        addExtraSubtitles(streamModel) {
            var available = streamModel.get('subtitle') || {};
            var videoFile = streamModel.get('videoFile') ||
                (streamModel.get('torrentModel') && streamModel.get('torrentModel').get('video_file') &&
                 streamModel.get('torrentModel').get('video_file').path);
            if (typeof videoFile === 'string' && videoFile.startsWith('file://')) {
                videoFile = decodeURI(videoFile.slice('file://'.length)); // a dropped local file
            }
            if (!videoFile || !path.isAbsolute(videoFile) || !App.Subtitles || !App.Subtitles.downloadFromUrl) {
                return;
            }
            var defaultLang = streamModel.get('defaultSubtitle');
            var wanted = _.uniq([Settings.language, 'en'].filter((l) => l && l !== defaultLang && available[l]))
                .slice(0, EXTRA_SUB_LANGS);
            var ipc = this.ipc;
            wanted.forEach((lang) => {
                App.Subtitles.downloadFromUrl({ url: available[lang], path: videoFile, lang: lang }).then((file) => {
                    var name = (App.Localization.langcodes[lang] || {}).nativeName || lang;
                    return ipc.command(['sub-add', file, 'auto', name, lang]);
                }).catch((err) => win.warn('mpv: subtitle', lang, err && err.message));
            });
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
            App.vent.on('videojs:drop_sub', this.dropListener);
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
            } else if (e.reason === 'error') {
                win.error('mpv: playback error', e.file_error);
                notify(i18n.__('mpv could not play this stream'), e.file_error || '');
                this.errorShown = true;
                this.finishItem();
                this.endAll();
            }
            // 'stop' (a new file replaced it) and 'quit' (the process exits) need nothing here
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
                App.vent.off('videojs:drop_sub', this.dropListener);
                this.dropListener = null;
            }
            if (code !== 0 && code !== null && !this.loaded && !this.finished && !this.appStopping && !this.errorShown) {
                notify(i18n.__('mpv could not play this stream'), i18n.__('Its log is at %s', LOG_FILE));
            }
            this.finishItem();
            this.saveVolume();
            var byApp = this.appStopping;
            this.proc = null;
            this.ipc = null;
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
    win.on('close', () => controller.kill()); // app.js's handler closes the window
    process.on('exit', () => controller.kill());

    // Once mpv is found and the saved settings are loaded (either can come first): make
    // mpv the default player, once, for everyone still on the built-in one; afterwards
    // keep whatever the user picks.
    var mpvFound = false;
    function applyDefault() {
        if (!mpvFound || !App.settingsLoaded) {
            return;
        }
        // AdvSettings.set updates Settings only once the database write is done, and the
        // main window restores the player from Settings meanwhile: set both now
        if (!Settings.mpvDefaultApplied) {
            Settings.mpvDefaultApplied = true;
            AdvSettings.set('mpvDefaultApplied', true);
            if (!Settings.chosenPlayer || Settings.chosenPlayer === 'local') {
                Settings.chosenPlayer = 'mpv';
                AdvSettings.set('chosenPlayer', 'mpv');
            }
        }
        if (Settings.chosenPlayer === 'mpv') {
            collection.setDevice('mpv');
        }
    }
    App.vent.on('db:ready', applyDefault);

    class MpvPlayer extends App.Device.Loaders.Device {
        constructor(attrs) {
            super(Object.assign({
                id: 'mpv',
                type: 'external-mpv',
                typeFamily: 'internal', // a local player: the stream stays on 127.0.0.1
                name: 'mpv'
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
                collection.add(new MpvPlayer({ path: found.path, bundled: Boolean(found.bundled), version: found.version }));
                mpvFound = true;
                applyDefault();
            });
        }
    }

    App.Device.Loaders.Mpv = MpvPlayer;
})(window.App);
