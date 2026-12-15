'use strict';
// The built-in (video.js) player on the shared playback session: plays H.264, saves the
// resume point, resumes, clears it past 80 %. See README.md.

const path = require('path');
const REPO = path.resolve(__dirname, '..', '..');
const DIR = process.env.PT_E2E_DIR || '/tmp/pt-e2e';
const PORT = Number(process.env.PT_E2E_PORT || 9333);
const http = require('http');
const fs = require('fs');
const { execSync } = require('child_process');
const WS = require(REPO + '/node_modules/ws');
const MpvIpc = require(REPO + '/src/app/lib/mpv/ipc');

const CLIP = DIR + '/media/pt-builtin-clip.mp4';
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
  handleVideoFile({ path: '${CLIP}', name: 'pt-builtin-clip.mp4', size: st.size }); return true; })()`;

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
    await until(() => js(`typeof App !== 'undefined' && App.settingsLoaded === true`), 60000, 'app ready');
    await js(`App.Device.Collection.setDevice('local'), Settings.chosenPlayer = 'local', true`);
    await play(js);
    const t = await until(() => js(`(() => { const v = document.querySelector('#video_player video, video#video_player_html5_api');
        return v && v.currentTime > 1 && { t: v.currentTime, d: v.duration, w: v.videoWidth }; })()`), 30000, 'built-in player playing');
    check('the built-in player plays H.264 with the shared session', t.w === 320 && Math.round(t.d) === 40, t);
    check('no mpv was started', mpvProcs().length === 0);
    await js(`(() => { const v = document.querySelector('#video_player video, video#video_player_html5_api'); v.currentTime = 20; return true; })()`);
    await sleep(1500);
    await js(`App.PlayerView.closePlayer(), true`);
    const resume = await until(() => js(`Settings.lastWatchedTitle === 'pt-builtin-clip.mp4' && ({ time: Settings.lastWatchedTime })`), 5000, 'resume saved');
    check('closing at 50 % saves the resume point (about 15-17 s)', resume.time > 13 && resume.time < 19, resume);
    await sleep(1000);
    await play(js);
    const t2 = await until(() => js(`(() => { const v = document.querySelector('#video_player video, video#video_player_html5_api');
        return v && v.currentTime > 0 && v.currentTime; })()`), 30000, 'replay');
    await sleep(1500);
    const t3 = await js(`document.querySelector('#video_player video, video#video_player_html5_api').currentTime`);
    check('playing it again resumes there', t3 > resume.time - 2, { at: t3, saved: resume.time });
    await js(`(() => { const v = document.querySelector('#video_player video, video#video_player_html5_api'); v.currentTime = 37; return true; })()`);
    await sleep(1000);
    await js(`App.PlayerView.closePlayer(), true`);
    await sleep(1000);
    check('closing past 80 % clears the resume point', (await js(`Settings.lastWatchedTime`)) === false);
    await js(`App.Device.Collection.setDevice('mpv'), Settings.chosenPlayer = 'mpv', true`);
    ws.close();
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('ERROR:', e.message);
    process.exit(2);
});
