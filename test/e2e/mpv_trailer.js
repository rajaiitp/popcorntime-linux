'use strict';
// Trailers play in mpv (YouTube through yt-dlp) and leave the movie's resume point
// alone; one that can't play opens in the browser instead. Needs the network (YouTube):
// run.sh runs it only with PT_E2E_NETWORK=1. See README.md.

const h = require('./helpers');
const { check, until, sleep } = h;
const TRAILER = process.env.PT_E2E_TRAILER || 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
const BROKEN = 'https://www.youtube.com/watch?v=00000000000';

// as play_control.js playTrailer does
const playTrailer = (url) => `(() => {
    const trailer = new Backbone.Model({ src: '${url}', type: 'video/youtube', subtitle: null, quality: false, title: 'E2E Film' });
    const was = App.Device.Collection.selected.get('id');
    App.Device.Collection.setDevice('local');
    App.vent.trigger('stream:ready', trailer);
    App.Device.Collection.setDevice(was);
    return true; })()`;

(async () => {
    const { ws, js } = await h.app();
    await until(() => js(`App.Device.Collection.selected.get('type') === 'mpv'`), 30000, 'mpv selected');
    await js(`(() => { window.__tr = { opened: [], notes: [] };
        nw.Shell.openExternal = (u) => { window.__tr.opened.push(u); };
        App.vent.on('notification:show', (n) => { window.__tr.notes.push(n.get ? n.get('title') : String(n)); });
        Settings.lastWatchedTitle = 'E2E Film'; Settings.lastWatchedTime = 1800; return true; })()`);

    // 1. a trailer plays in mpv
    await js(playTrailer(TRAILER));
    const m = await h.attachMpv();
    check('mpv runs with yt-dlp on', /--ytdl=yes/.test(m.line) && /--ytdl-format=/.test(m.line));
    const loaded = await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 0.5, 45000, 'trailer playing').catch(() => false);
    const info = { title: await m.ipc.get('media-title').catch(() => null), path: await m.ipc.get('path').catch(() => null),
        height: await m.ipc.get('video-params').then((v) => v && v.h).catch(() => null), start: await m.ipc.get('start').catch(() => null) };
    check('the trailer plays in mpv, up to 1080p', loaded && info.path === TRAILER && info.height > 0 && info.height <= 1080, info);
    check('titled as a trailer, from the start (not the movie\'s resume point)', info.title === 'E2E Film - Trailer' && info.start === 'none', info);
    await sleep(1500);
    await m.ipc.command(['script-message', 'popcorn-close']).catch(() => {});
    await until(() => h.mpvProcs().length === 0, 10000, 'mpv closed');
    const res = await js(`({ title: Settings.lastWatchedTitle, time: Settings.lastWatchedTime })`);
    check('the movie\'s resume point is untouched', res.title === 'E2E Film' && res.time === 1800, res);

    // 2. a trailer that can't play opens in the browser
    await sleep(1000);
    await js(playTrailer(BROKEN));
    const opened = await until(() => js('window.__tr.opened[0]'), 45000, 'browser fallback').catch(() => null);
    check('a trailer that can\'t play opens in the browser', opened === BROKEN, await js('window.__tr'));
    await until(() => h.mpvProcs().length === 0, 10000, 'mpv closed (2)').catch(() => {});
    check('and mpv closes', h.mpvProcs().length === 0);

    ws.close();
    process.exit(h.summary('mpv trailer'));
})().catch((e) => { console.error('ERROR', e.message); process.exit(2); });
