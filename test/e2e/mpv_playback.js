'use strict';
// mpv as the player, end to end: found and made the default on first run, plays HEVC
// 10-bit + E-AC3 (which Chromium can't), the app's controls drive it, Cancel, resume, end of
// file, the user closing mpv, a file dropped while playing. See README.md.

const path = require('path');
const REPO = path.resolve(__dirname, '..', '..');
const DIR = process.env.PT_E2E_DIR || '/tmp/pt-e2e';
const PORT = Number(process.env.PT_E2E_PORT || 9333);
const http = require('http');
const fs = require('fs');
const { execSync } = require('child_process');
const WS = require(REPO + '/node_modules/ws');
const MpvIpc = require(REPO + '/src/app/lib/mpv/ipc');

const CLIP = DIR + '/media/pt-e2e-clip.mkv';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
    results.push({ name, ok: Boolean(ok), detail });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : ''));
}

function getJson(path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: PORT, path, timeout: 3000 }, (res) => {
            let b = '';
            res.on('data', (c) => (b += c));
            res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
        }).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout')); });
    });
}

async function page() {
    for (let i = 0; i < 60; i++) {
        try {
            const p = (await getJson('/json/list')).find((t) => t.type === 'page' && /index\.html/.test(t.url));
            if (p) { return p; }
        } catch (e) { /* not up yet */ }
        await sleep(1000);
    }
    throw new Error('no app page');
}

function cdp(url) {
    const ws = new WS(url, { perMessageDeflate: false });
    let id = 0;
    const pending = new Map();
    ws.on('message', (d) => {
        const m = JSON.parse(d);
        if (m.id && pending.has(m.id)) {
            const { resolve, reject } = pending.get(m.id);
            pending.delete(m.id);
            m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
        }
    });
    const ready = new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
    const send = (method, params) => new Promise((resolve, reject) => {
        const i = ++id;
        pending.set(i, { resolve, reject });
        ws.send(JSON.stringify({ id: i, method, params: params || {} }));
    });
    const js = async (expr) => {
        const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) { throw new Error('page: ' + JSON.stringify(r.exceptionDetails).slice(0, 400)); }
        return r.result.value;
    };
    return { ws, ready, js };
}

async function until(fn, ms, what) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
        last = await fn();
        if (last) { return last; }
        await sleep(250);
    }
    throw new Error('timed out: ' + what + ' (last ' + JSON.stringify(last) + ')');
}

function mpvProcs() {
    try {
        return execSync(`pgrep -a -f "[i]nput-ipc-server=${DIR}/tmp/popcorn-time-mpv-"`).toString().trim().split('\n').filter(Boolean);
    } catch (e) { return []; }
}

async function attachMpv() {
    const line = await until(() => mpvProcs()[0], 30000, 'mpv started');
    const socket = line.match(/--input-ipc-server=(\S+)/)[1];
    const ipc = new MpvIpc();
    await ipc.connect(socket);
    return { ipc, line, pid: Number(line.split(' ')[0]) };
}

const PLAY = `(() => { const st = fs.statSync('${CLIP}');
  handleVideoFile({ path: '${CLIP}', name: 'pt-e2e-clip.mkv', size: st.size }); return true; })()`;

// drop the file, then click it in the file selector, as a user would
async function play(js) {
    await js(PLAY);
    await until(() => js(`(() => { const el = document.querySelector('.file-item a, .file-item span, .file-item div');
        if (el && el.offsetParent) { $(el).trigger('click'); return true; } return false; })()`), 15000, 'file selector');
}

(async () => {
    const p = await page();
    const { ws, ready, js } = cdp(p.webSocketDebuggerUrl);
    await ready;
    await until(() => js(`(() => { const a = document.querySelector('.btn-accept'); if (a && a.offsetParent) a.click();
        return typeof App !== 'undefined' && App.settingsLoaded === true && !!document.querySelector('#header'); })()`), 90000, 'app ready');

    // 1. found and made the default
    const dev = await until(() => js(`(() => { const d = App.Device.Collection.findWhere({ type: 'mpv' });
        return d && { path: d.get('path'), version: d.get('version'), bundled: d.get('bundled'),
                      selected: App.Device.Collection.selected.get('id'), chosen: Settings.chosenPlayer,
                      id: d.get('id'), name: d.get('name'), count: App.Device.Collection.where({ id: 'local' }).length }; })()`), 30000, 'mpv device');
    check('mpv found by the scan', dev.path === '/usr/bin/mpv', dev);
    check('mpv is the Popcorn Time player, selected', dev.id === 'local' && dev.name === 'Popcorn Time' && dev.count === 1 &&
        dev.selected === 'local' && dev.chosen === 'local', dev);

    await js(`(() => { window.__e2e = { statuses: 0, closes: 0, last: null, notes: [] };
        App.vent.on('notification:show', (n) => { window.__e2e.notes.push(n.get ? n.get('title') : String(n)); });
        App.vent.on('device:status', (s) => { window.__e2e.statuses++; window.__e2e.last = s; });
        App.vent.on('player:close', () => { window.__e2e.closes++; }); return true; })()`);

    // 2. play an HEVC 10-bit + E-AC3 file
    await play(js);
    let m = await attachMpv();
    check('mpv launched without a shell, idle, with its control socket', /--idle=yes/.test(m.line) && !/http:/.test(m.line), m.line.slice(0, 160));
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 1, 30000, 'playing');
    const loaded = { title: await m.ipc.get('media-title'), path: await m.ipc.get('path') };
    check('the app loads the stream with its title', loaded.title === 'pt-e2e-clip.mkv' && /^http:\/\/127\.0\.0\.1:\d+\//.test(loaded.path), loaded);
    check('mpv decodes HEVC 10-bit + E-AC3 from the app stream', (await m.ipc.get('video-format')) === 'hevc' && (await m.ipc.get('audio-codec-name')) === 'eac3');
    const st = await until(() => js(`window.__e2e.last && window.__e2e.last.currentTime > 1 && window.__e2e.last`), 10000, 'status');
    check('status reaches the app (Loading view)', st.playerState === 'PLAYING' && Math.round(st.media.duration) === 40, st);
    const panel = await js(`(() => ({ state: App.LoadingView ? 'x' : 'n/a', player: $('.player-name, #player-name, .state .player').first().text(),
        bar: $('#playingbar-contents').attr('style') || '' }))()`);
    check('Loading view shows the playing bar', /width/.test(panel.bar), panel);

    // 3. the app's controls drive mpv
    await js(`App.vent.trigger('device:pause'), true`);
    await until(async () => (await m.ipc.get('pause')) === true, 3000, 'paused');
    check('Pause in the app pauses mpv', true);
    await until(() => js(`window.__e2e.last.playerState === 'PAUSED'`), 3000, 'PAUSED status');
    check('mpv pause shows in the app', true);
    await js(`App.vent.trigger('device:unpause'), true`);
    await until(async () => (await m.ipc.get('pause')) === false, 3000, 'unpaused');
    await js(`App.vent.trigger('device:seekPercentage', 50), true`);
    await until(async () => Math.abs((await m.ipc.get('time-pos')) - 20) < 2, 5000, 'seek to 50 %');
    check('Seek in the app seeks mpv', true);
    // forward/back are ±30 s: from 20 s, back lands at 0; from 4 s, forward lands at 34
    await js(`App.vent.trigger('device:backward'), true`);
    await until(async () => (await m.ipc.get('time-pos')) < 5, 3000, 'backward');
    await js(`App.vent.trigger('device:seekPercentage', 10), true`);
    await until(async () => Math.abs((await m.ipc.get('time-pos')) - 4) < 1.5, 3000, 'seek to 10 %');
    await js(`App.vent.trigger('device:forward'), true`);
    await until(async () => Math.abs((await m.ipc.get('time-pos')) - 34) < 2, 3000, 'forward');
    check('Forward/back in the app seek mpv (±30 s)', true);
    await js(`App.vent.trigger('device:seekPercentage', 50), true`);
    await until(async () => Math.abs((await m.ipc.get('time-pos')) - 20) < 2, 5000, 'seek to 50 % again');
    await sleep(1500);

    // 4. Cancel in the app closes mpv and remembers the position
    const closesBefore = await js(`window.__e2e.closes`);
    await js(`$('#cancel-button').click(), true`);
    await until(() => mpvProcs().length === 0, 8000, 'mpv closed after Cancel');
    check('Cancel in the app closes mpv', true);
    const resume = await until(() => js(`Settings.lastWatchedTitle && ({ title: Settings.lastWatchedTitle, time: Settings.lastWatchedTime })`), 5000, 'resume saved');
    check('the position is saved for resume (about 20 - 5 s)', resume.title === 'pt-e2e-clip.mkv' && resume.time > 13 && resume.time < 20, resume);
    check('Cancel closes the stream view', (await js(`window.__e2e.closes`)) > closesBefore);
    await sleep(1500);

    // 5. playing it again resumes there
    await play(js);
    m = await attachMpv();
    const t0 = await until(async () => { const t = await m.ipc.get('time-pos').catch(() => null); return typeof t === 'number' && t > 0 && t; }, 30000, 'resumed');
    check('playing it again resumes at the saved position', Math.abs(t0 - resume.time) < 3, { resumedAt: t0, saved: resume.time });

    // 6. to the end: mpv quits, the app goes back, the title counts as watched
    const closes2 = await js(`window.__e2e.closes`);
    await m.ipc.command(['seek', 97, 'absolute-percent']);
    await until(() => mpvProcs().length === 0, 15000, 'mpv quit at the end');
    check('at the end mpv quits by itself', true);
    await until(() => js(`window.__e2e.closes > ${closes2}`), 5000, 'app back');
    check('the app leaves the stream view', true);
    check('a finished title clears the resume point', (await js(`Settings.lastWatchedTime`)) === false);
    await sleep(1500);

    // 7. the user closes mpv: the app stops the stream
    await play(js);
    m = await attachMpv();
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 1, 30000, 'playing again');
    const closes3 = await js(`window.__e2e.closes`);
    const streamer = await js(`(() => { const s = App.vent._events && App.vent._events['stream:stop']; return s ? s.length : -1; })()`);
    await m.ipc.command(['quit']).catch(() => {});
    await until(() => mpvProcs().length === 0, 8000, 'mpv gone');
    await until(() => js(`window.__e2e.closes > ${closes3}`), 5000, 'app back after the user closed mpv');
    check('closing mpv returns the app to browsing', true, { streamStopListeners: streamer });
    const ui = await js(`({ loading: !!document.querySelector('.loading'), watchDisabled: $('.button.disabled').length })`);
    check('no Loading view is left behind', ui.loading === false, ui);

    // 8. a file dropped on the window while mpv plays: that mpv closes quietly, the new one plays
    await sleep(1500);
    await play(js);
    m = await attachMpv();
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 1, 30000, 'playing (8)');
    const firstPid = m.pid;
    await play(js);
    await until(() => !mpvProcs().some((l) => Number(l.split(' ')[0]) === firstPid), 8000, 'old mpv closed');
    const m2 = await attachMpv();
    await until(async () => (await m2.ipc.get('time-pos').catch(() => 0)) > 1, 30000, 'new file playing');
    check('a file dropped while playing replaces the playback', m2.pid !== firstPid, { old: firstPid, now: m2.pid });
    await m2.ipc.command(['quit']).catch(() => {});
    await until(() => mpvProcs().length === 0, 8000, 'mpv gone (8)');
    const notes = await js(`window.__e2e.notes`);
    check('no mpv error notifications in the whole run', !notes.some((t) => /mpv/i.test(t)), notes);

    const log = fs.readFileSync(DIR + '/nw.log', 'utf8');
    const errors = log.split('\n').filter((l) => /mpv/i.test(l) && /error|exception|uncaught/i.test(l));
    check('no mpv errors in the app log', errors.length === 0, errors.slice(0, 5));

    ws.close();
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('E2E ERROR:', e.message);
    console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed before the error`);
    process.exit(2);
});
