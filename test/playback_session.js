'use strict';

const assert = require('assert');
const { PlaybackSession } = require('../src/app/lib/playback/session');

// Small stand-ins for Backbone models and the app's services.
class Model {
    constructor(attrs) { this.attributes = Object.assign({}, attrs); }
    get(k) { return this.attributes[k]; }
    set(k, v) { this.attributes[k] = v; }
}

function deps(settings, extra) {
    const calls = { scrobble: [], trigger: [], set: [] };
    const store = Object.assign({}, settings);
    return {
        calls,
        store,
        settings: { get: (k) => store[k], set: (k, v) => { store[k] = v; calls.set.push([k, v]); } },
        trakt: Object.assign({
            scrobble: (...args) => calls.scrobble.push(args),
            getPlayback: () => Promise.resolve(0)
        }, extra && extra.trakt),
        vent: { trigger: (...args) => calls.trigger.push(args) },
        makeModel: (attrs) => new Model(attrs),
        log: { info() {}, error() {} }
    };
}

(async function () {
    // kind
    assert.strictEqual(new PlaybackSession(new Model({ imdb_id: 'tt1' }), deps()).kind(), 'movie');
    assert.strictEqual(new PlaybackSession(new Model({ imdb_id: 'tt1', tvdb_id: 5 }), deps()).kind(), 'episode');
    assert.strictEqual(new PlaybackSession(new Model({}), deps()).kind(), undefined);
    assert.strictEqual(new PlaybackSession(new Model({ imdb_id: 'tt1', type: 'video/youtube' }), deps()).kind(), undefined);
    // a guessed title the user said is wrong: ids set to false
    assert.strictEqual(new PlaybackSession(new Model({ imdb_id: false, tvdb_id: false, episode_id: false }), deps()).kind(), undefined);

    // a trailer shares its movie's title: it neither resumes at nor overwrites the movie's point
    let td = deps({ lastWatchedTitle: 'Film', lastWatchedTime: 1800 });
    let trailer = new PlaybackSession(new Model({ title: 'Film', type: 'video/youtube' }), td);
    assert.strictEqual(trailer.resumeLocal(), 0);
    trailer.close(30, 120);
    assert.deepStrictEqual([td.store.lastWatchedTitle, td.store.lastWatchedTime, td.calls.set.length], ['Film', 1800, 0]);
    assert.strictEqual(new PlaybackSession(new Model({ title: 'Film' }), td).resumeLocal(), 1800);

    // a movie closed at 40 %: resume point saved, not watched
    let d = deps();
    let s = new PlaybackSession(new Model({ imdb_id: 'tt1', title: 'Film' }), d);
    s.close(400, 1000);
    assert.strictEqual(d.store.lastWatchedTitle, 'Film');
    assert.strictEqual(d.store.lastWatchedTime, 395);
    assert.strictEqual(d.calls.trigger.length, 0);
    assert.strictEqual(s.resumeLocal(), 395);
    assert.strictEqual(new PlaybackSession(new Model({ title: 'Other' }), d).resumeLocal(), 0);

    // closed in the first seconds: no negative resume point
    s.close(2, 1000);
    assert.strictEqual(d.store.lastWatchedTime, 0);
    assert.strictEqual(s.resumeLocal(), 0);

    // closed at 85 %: watched, resume point cleared
    s.close(850, 1000);
    assert.deepStrictEqual(d.calls.trigger[0].slice(0, 1), ['movie:watched']);
    assert.strictEqual(d.store.lastWatchedTime, false);

    // an episode -> show:watched; unknown metadata (metadataCheckRequired false) -> not marked
    d = deps();
    new PlaybackSession(new Model({ imdb_id: 'tt1', tvdb_id: 3 }), d).close(900, 1000);
    assert.strictEqual(d.calls.trigger[0][0], 'show:watched');
    d = deps();
    new PlaybackSession(new Model({ imdb_id: 'tt1', metadataCheckRequired: false }), d).close(900, 1000);
    assert.strictEqual(d.calls.trigger.length, 0);

    // no known duration (the stream never loaded): nothing saved, nothing cleared
    d = deps({ lastWatchedTitle: 'Film', lastWatchedTime: 300 });
    new PlaybackSession(new Model({ imdb_id: 'tt1', title: 'Film' }), d).close(0, NaN);
    assert.deepStrictEqual(d.calls.set, []);

    // Trakt scrobble: movie id for movies, episode id for episodes, progress in whole %
    d = deps();
    new PlaybackSession(new Model({ imdb_id: 'tt1' }), d).scrobble('start', 250, 1000);
    new PlaybackSession(new Model({ imdb_id: 'tt1', tvdb_id: 3, episode_id: 77 }), d).scrobble('stop', 999, 1000);
    new PlaybackSession(new Model({ imdb_id: 'tt1' }), d).scrobble('start', 10, 0); // no duration: skipped
    assert.deepStrictEqual(d.calls.scrobble, [['start', 'movie', 'tt1', 25], ['stop', 'episode', 77, 99]]);

    // Trakt resume only when the setting is on
    d = deps({ traktPlayback: false }, { trakt: { getPlayback: () => Promise.resolve(40) } });
    assert.strictEqual(await new PlaybackSession(new Model({ imdb_id: 'tt1' }), d).resumeTrakt(), 0);
    d = deps({ traktPlayback: true }, { trakt: { getPlayback: () => Promise.resolve(40) } });
    assert.strictEqual(await new PlaybackSession(new Model({ imdb_id: 'tt1' }), d).resumeTrakt(), 40);
    d = deps({ traktPlayback: true }, { trakt: { getPlayback: () => Promise.reject(new Error('offline')) } });
    assert.strictEqual(await new PlaybackSession(new Model({ imdb_id: 'tt1' }), d).resumeTrakt(), 0);

    // next episode: the one after auto_id, at the same quality, else the best available
    const autoPlayData = [
        { id: 101, season: '1', episode: '1', torrents: { '720p': { url: 'magnet:e1' } } },
        { id: 102, season: '1', episode: '2', title: 'Show - S01E02', torrents: { '480p': { url: 'magnet:e2-480' }, '1080p': { url: 'magnet:e2-1080', file: 'e2.mkv' } } },
        { id: 103, season: '1', episode: '3', torrents: {} }
    ];
    const torrent = new Model({ auto_play: true, auto_id: 101, episodes: [101, 102, 103], auto_play_data: autoPlayData,
                                quality: '720p', tvdb_id: 9 });
    d = deps({ preloadNextEpisodeTime: 1 });
    s = new PlaybackSession(new Model({ imdb_id: 'tt1', tvdb_id: 9, torrentModel: torrent }), d);
    const next = s.nextEpisode();
    assert.strictEqual(next.get('torrent'), 'magnet:e2-1080');
    assert.strictEqual(next.get('file_name'), 'e2.mkv');
    assert.strictEqual(next.get('auto_id'), 102);
    assert.strictEqual(next.get('auto_play'), true);
    assert.strictEqual(next.get('tvdb_id'), 9);
    assert.strictEqual(autoPlayData[1].auto_play, undefined, 'the show data is not changed');
    assert.strictEqual(s.nextEpisode(), next, 'computed once');

    // preload: one minute before the end, once, never in the first 30 s
    assert.strictEqual(s.preloadIfDue(100, 1000), false);
    assert.strictEqual(s.preloadIfDue(950, 1000), true);
    assert.deepStrictEqual(d.calls.trigger[0], ['stream:start', next, 'preload']);
    assert.strictEqual(s.preloadIfDue(960, 1000), false);
    d = deps({ preloadNextEpisodeTime: 1 });
    assert.strictEqual(new PlaybackSession(new Model({ imdb_id: 'tt1', tvdb_id: 9, torrentModel: torrent }), d).preloadIfDue(20, 50), false);
    d = deps({ preloadNextEpisodeTime: 0 });
    assert.strictEqual(new PlaybackSession(new Model({ imdb_id: 'tt1', tvdb_id: 9, torrentModel: torrent }), d).preloadIfDue(950, 1000), false);

    // no next: last episode, auto-play off, or a movie
    const last = new Model({ auto_play: true, auto_id: 103, episodes: [101, 102, 103], auto_play_data: autoPlayData });
    assert.strictEqual(new PlaybackSession(new Model({ tvdb_id: 9, torrentModel: last }), deps()).nextEpisode(), null);
    const off = new Model({ auto_play: false, auto_id: 101, episodes: [101, 102], auto_play_data: autoPlayData });
    assert.strictEqual(new PlaybackSession(new Model({ tvdb_id: 9, torrentModel: off }), deps()).nextEpisode(), null);
    assert.strictEqual(new PlaybackSession(new Model({ imdb_id: 'tt1', torrentModel: torrent }), deps()).nextEpisode(), null);
    const noTorrents = new Model({ auto_play: true, auto_id: 102, episodes: [101, 102, 103], auto_play_data: autoPlayData, quality: '720p' });
    assert.strictEqual(new PlaybackSession(new Model({ tvdb_id: 9, torrentModel: noTorrents }), deps()).nextEpisode(), null);

    console.log('playback session: ok');
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
