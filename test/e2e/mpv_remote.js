'use strict';
// The remote-control API (httpapi.js, JSON-RPC over HTTP, what phone remotes use) drives
// mpv: status, play/pause, volume and mute, seek, subtitles, crop, fullscreen, the
// notification long-poll. Turns the API on in the test instance, on its own port.

const http = require('http');
const h = require('./helpers');
const { check, until, sleep } = h;
const API_PORT = Number(process.env.PT_E2E_API_PORT || 18008);

let rpcId = 0;
function rpc(method, params = []) {
    const body = JSON.stringify({ jsonrpc: '2.0', method, params, id: ++rpcId });
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: API_PORT, method: 'POST', path: '/', timeout: 12000,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
                       Authorization: 'Basic ' + Buffer.from('popcorn:popcorn').toString('base64') }
        }, (res) => {
            let b = '';
            res.on('data', (c) => (b += c));
            res.on('end', () => {
                try {
                    const r = JSON.parse(b);
                    r.error ? reject(new Error(method + ': ' + JSON.stringify(r.error))) : resolve(r.result);
                } catch (e) { reject(new Error(method + ': ' + b.slice(0, 200))); }
            });
        });
        req.on('error', reject).on('timeout', () => req.destroy(new Error(method + ': timeout')));
        req.end(body);
    });
}

(async () => {
    const { ws, js } = await h.app();
    await until(() => js(`App.Device.Collection.selected.get('type') === 'mpv'`), 30000, 'mpv selected');
    await js(`(() => { Settings.httpApiEnabled = true; Settings.httpApiPort = ${API_PORT}; App.vent.trigger('initHttpApi'); return true; })()`);
    // (the app's own start-up may restart the API right after: let it settle)
    await sleep(2000);
    await until(() => rpc('ping').then(() => true, () => false), 10000, 'API up');
    check('nothing playing: getplaying says so', (await rpc('getplaying')).playing === false);

    await h.play(js);
    const m = await h.attachMpv();
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 1, 30000, 'playing');
    let p = await rpc('getplaying');
    check('getplaying: title, time, duration, stream, not a movie or episode',
        p.playing === true && p.title === 'pt-e2e-clip.mkv' && Math.round(p.duration) === 40 && p.currentTime > 0 &&
        /^http:\/\/127\.0\.0\.1:\d+\//.test(p.streamUrl) && p.imdb_id === false && p.isFullscreen === false, p);

    // the long-poll reports a pause
    const poll = rpc('listennotifications');
    await sleep(300);
    await rpc('toggleplaying');
    const events = (await poll).events || {};
    check('toggleplaying pauses mpv, and the long-poll reports it', (await m.ipc.get('pause')) === true && events.playing === false, events);
    await rpc('toggleplaying');
    await until(async () => (await m.ipc.get('pause')) === false, 3000, 'playing again');

    await rpc('volume', [0.3]);
    const v1 = { volume: await until(async () => { const x = await m.ipc.get('volume'); return x === 30 && x; }, 3000, 'volume 30').catch(() => null) };
    await rpc('volume', [0]);
    v1.mutedAt0 = await until(() => m.ipc.get('mute'), 3000, 'muted').catch(() => false);
    const back = await rpc('volume', [0.8]);
    v1.after = { volume: await m.ipc.get('volume'), mute: await m.ipc.get('mute'), reply: back.volume };
    check('volume sets mpv volume; 0 mutes, more unmutes', v1.volume === 30 && v1.mutedAt0 === true && v1.after.volume === 80 && v1.after.mute === false && v1.after.reply === 0.8, v1);

    const t0 = await m.ipc.get('time-pos');
    await rpc('seek', [10]);
    const t1 = await until(async () => { const t = await m.ipc.get('time-pos'); return t - t0 > 8 && t; }, 3000, 'seek').catch(() => null);
    check('seek moves playback', t1 !== null, { t0, t1 });

    const vis0 = await m.ipc.get('sub-visibility');
    await rpc('togglesubtitles');
    await rpc('subtitleoffset', [0.5]);
    await rpc('togglecroptofit');
    await sleep(300);
    const subs = { visibility: await m.ipc.get('sub-visibility'), delay: await m.ipc.get('sub-delay'), panscan: await m.ipc.get('panscan') };
    check('subtitles on/off, subtitle offset and crop reach mpv', subs.visibility !== vis0 && Math.abs(subs.delay - 0.5) < 0.01 && subs.panscan === 1, subs);
    const srt = h.DIR + '/media/pt-e2e-remote.en.srt';
    require('fs').writeFileSync(srt, '1\n00:00:00,000 --> 00:00:40,000\nRemote\n');
    await m.ipc.command(['sub-add', srt, 'auto', 'English', 'en']);
    await rpc('setsubtitle', ['no-subs']);
    check('setsubtitle no-subs turns them off', (await until(async () => (await m.ipc.get('sid')) === false, 3000, 'sid off').catch(() => false)));
    await rpc('setsubtitle', ['en']);
    const sid = await until(async () => { const s = await m.ipc.get('sid'); return s !== false && s; }, 3000, 'sid en').catch(() => false);
    const shown = (await rpc('getplaying')).selectedSubtitle;
    check('setsubtitle picks a language; getplaying reports it', sid !== false && shown === 'en', { sid, shown });
    check('getstreamurl gives the stream', (await rpc('getstreamurl')).streamUrl === p.streamUrl);

    await rpc('togglefullscreen');
    const fsOn = await until(() => js('win.isFullscreen'), 5000, 'fullscreen').catch(() => false);
    await sleep(500);
    await rpc('togglefullscreen');
    const fsOff = await until(async () => (await js('win.isFullscreen')) === false, 5000, 'window').catch(() => false);
    check('togglefullscreen toggles the app window', fsOn && fsOff);

    await m.ipc.command(['script-message', 'popcorn-close']).catch(() => {});
    await until(() => h.mpvProcs().length === 0, 10000, 'mpv closed');
    p = await rpc('getplaying');
    check('after closing, getplaying says nothing plays', p.playing === false);
    await js(`(() => { Settings.httpApiEnabled = false; App.vent.trigger('initHttpApi'); return true; })()`);

    ws.close();
    process.exit(h.summary('mpv remote'));
})().catch((e) => { console.error('ERROR', e.message); process.exit(2); });
