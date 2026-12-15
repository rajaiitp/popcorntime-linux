'use strict';
// A local file whose title the app guessed: the player asks "Currently watching: ...?"
// (a uosc menu), and "No, it's not that" plays on as a plain file: title from the file
// name, no ids (no Trakt, no watched mark), the guessed title's subtitles removed.

const h = require('./helpers');
const { check, until, sleep } = h;

(async () => {
    const { ws, js } = await h.app();
    await until(() => js(`App.Device.Collection.selected.get('type') === 'mpv'`), 30000, 'mpv selected');
    // as when the app recognises the file: a guessed show and episode
    await js(`(() => { App.vent.once('stream:ready', (m) => m.set({ metadataCheckRequired: true, title: 'E2E Show - S01E02 - Pilot',
        tvdb_id: '123', imdb_id: 'tt999', season: 1, episode: 2, episode_id: 'e2', filename: 'pt-e2e-clip.mkv' })); return true; })()`);
    await h.play(js);
    const m = await h.attachMpv();
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 0.5, 30000, 'playing');
    const menu = await until(async () => (await m.ipc.get('user-data/uosc/menu/type').catch(() => null)) === 'popcorn-metadata', 6000, 'question').catch(() => false);
    check('the player asks whether the guessed title is right', menu);

    // a subtitle fetched for the guessed title
    const srt = h.DIR + '/media/pt-e2e-guess.en.srt';
    require('fs').writeFileSync(srt, '1\n00:00:00,000 --> 00:00:40,000\nGuess\n');
    await m.ipc.command(['sub-add', srt, 'select', 'English', 'en']);
    await m.ipc.command(['script-message', 'popcorn-metadata', 'no']);
    await sleep(1000);
    const model = await js(`(() => { const s = App.Player.stream(); return { title: s.get('title'), tvdb: s.get('tvdb_id'), imdb: s.get('imdb_id'),
        check: s.get('metadataCheckRequired'), kind: App.PlaybackSession.create(s).kind() }; })()`);
    check('"No": a plain file now (title from its name, no ids)', model.title === 'pt-e2e-clip.mkv' && model.tvdb === false && model.imdb === false &&
        model.check === false && model.kind === undefined, model);
    const after = { title: await m.ipc.get('media-title'), subs: (await m.ipc.get('track-list')).filter((t) => t.type === 'sub').length };
    check('mpv shows the file name; the guessed title\'s subtitles are gone', after.title === 'pt-e2e-clip.mkv' && after.subs === 0, after);

    await m.ipc.command(['script-message', 'popcorn-close']).catch(() => {});
    await until(() => h.mpvProcs().length === 0, 10000, 'mpv closed');
    ws.close();
    process.exit(h.summary('mpv metadata'));
})().catch((e) => { console.error('ERROR', e.message); process.exit(2); });
