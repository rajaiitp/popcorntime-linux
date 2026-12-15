'use strict';

// What happens around one playback, whichever player shows it (the built-in video.js
// player, or mpv): resume position, Trakt scrobbling, marking as watched, the next
// episode and its preload. Players report times; this module decides. Its app
// dependencies are passed in, so it runs (and is tested) outside NW.js:
//   settings: { get(key), set(key, value) }      AdvSettings
//   trakt:    { scrobble(method, type, id, pct), getPlayback(type, id) -> Promise<pct> }
//   vent:     { trigger(event, ...args) }        App.vent
//   makeModel(attrs) -> a Backbone model
//   log:      { info(...), error(...) }

const WATCHED = 0.8; // played fraction from which an item counts as watched
const QUALITIES = ['2160p', '1080p', '720p', '480p'];

// a real number above zero (not NaN, undefined or null)
const positive = (n) => typeof n === 'number' && n > 0;

class PlaybackSession {
    constructor(model, deps) {
        this.model = model;
        this.deps = deps;
        this.preloaded = false;
        this._next = undefined;
    }

    get(key) {
        return this.model.get(key);
    }

    isTrailer() {
        return this.get('type') === 'video/youtube';
    }

    // 'movie', 'episode', or undefined (a trailer, or a file nothing is known about)
    // (ids are false once the user says a guessed title is wrong)
    kind() {
        if (this.isTrailer()) {
            return undefined;
        }
        if (this.get('tvdb_id')) {
            return 'episode';
        }
        return this.get('imdb_id') ? 'movie' : undefined;
    }

    traktId() {
        return this.kind() === 'movie' ? this.get('imdb_id') : this.get('episode_id');
    }

    // Seconds to resume from, saved locally when this title was last closed early.
    resumeLocal() {
        if (this.isTrailer()) {
            return 0; // a trailer has its movie's title: never its resume point
        }
        const s = this.deps.settings;
        const time = s.get('lastWatchedTime');
        if (s.get('lastWatchedTitle') === this.get('title') && time > 0) {
            return time;
        }
        return 0;
    }

    // Percent to resume from, as Trakt reports (0 when off or unknown).
    resumeTrakt() {
        if (!this.deps.settings.get('traktPlayback') || !this.kind() || !this.deps.trakt) {
            return Promise.resolve(0);
        }
        return Promise.resolve(this.deps.trakt.getPlayback(this.kind(), this.traktId()))
            .then((pct) => (pct > 0 ? pct : 0))
            .catch(() => 0);
    }

    scrobble(method, time, duration) {
        const trakt = this.deps.trakt;
        if (!trakt || !positive(duration)) {
            return;
        }
        const progress = time / duration * 100 | 0;
        try {
            trakt.scrobble(method, this.kind(), this.traktId(), progress);
        } catch (e) {
            this.deps.log.error('Trakt scrobble failed:', e);
        }
    }

    // The player has closed at TIME of DURATION seconds: mark as watched, or remember
    // where to resume. Nothing is decided without a known duration.
    close(time, duration) {
        if (this.isTrailer() || !positive(duration) || !(typeof time === 'number' && time >= 0)) {
            return; // a trailer leaves its movie's resume point alone
        }
        const played = time / duration;
        const kind = this.kind();
        if (played >= WATCHED && kind !== undefined && this.get('metadataCheckRequired') !== false) {
            this.deps.vent.trigger((kind === 'episode' ? 'show' : 'movie') + ':watched', this.model.attributes, 'database');
        }
        const s = this.deps.settings;
        if (played < WATCHED) {
            s.set('lastWatchedTitle', this.get('title'));
            s.set('lastWatchedTime', Math.max(0, time - 5)); // resume a little before
        } else {
            s.set('lastWatchedTime', false);
        }
    }

    autoPlay() {
        const torrent = this.get('torrentModel');
        return Boolean(torrent && torrent.get('auto_play'));
    }

    // The next episode's stream model, when auto-play is on and there is one.
    nextEpisode() {
        if (this._next !== undefined) {
            return this._next;
        }
        this._next = null;
        const torrent = this.get('torrentModel');
        if (this.kind() !== 'episode' || !this.autoPlay()) {
            return null;
        }
        const episodes = torrent.get('episodes') || [];
        const data = torrent.get('auto_play_data') || [];
        const autoId = torrent.get('auto_id');
        if (!episodes.length || autoId === episodes[episodes.length - 1]) {
            return null;
        }
        const idx = data.findIndex((d) => d.id === autoId);
        const next = idx >= 0 ? Object.assign({}, data[idx + 1]) : null;
        if (!next || !next.torrents) {
            return null;
        }
        const quality = torrent.get('quality');
        let pick = next.torrents[quality];
        if (!pick || !pick.url) {
            const best = QUALITIES.find((q) => next.torrents[q] && next.torrents[q].url)
                || Object.keys(next.torrents).find((q) => next.torrents[q] && next.torrents[q].url);
            pick = best ? next.torrents[best] : null;
        }
        if (!pick) {
            return null;
        }
        Object.assign(next, {
            auto_play: true,
            auto_id: parseInt(next.season, 10) * 100 + parseInt(next.episode, 10),
            tvdb_id: torrent.get('tvdb_id'),
            auto_play_data: data,
            episodes: episodes,
            quality: quality,
            torrent: pick.url,
            file_name: pick.file || ''
        });
        this._next = this.deps.makeModel(next);
        return this._next;
    }

    // Start downloading the next episode PRELOAD minutes before the end (setting
    // preloadNextEpisodeTime). Returns true when it started now.
    preloadIfDue(time, duration) {
        const minutes = parseFloat(this.deps.settings.get('preloadNextEpisodeTime'));
        if (this.preloaded || !positive(minutes) || !positive(duration) || time <= 30) {
            return false;
        }
        const next = this.nextEpisode();
        if (!next || duration - time >= minutes * 60) {
            return false;
        }
        this.preloaded = true;
        this.deps.vent.trigger('stream:start', next, 'preload');
        return true;
    }
}

module.exports = { PlaybackSession, WATCHED };
