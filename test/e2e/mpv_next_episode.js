'use strict';
// The next episode in mpv: Ctrl+N, Cancel while it connects, the preload, the handoff at the
// end of an episode, using a fake show around the local clip. See README.md.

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


// a fake show around the local clip: episode 1 is the clip, episode 2 an unreachable magnet
const FAKE_SHOW = `(() => { App.vent.once('system:openFileSelector', (si) => {
    const tm = si.get('torrentModel');
    si.set({ tvdb_id: 999999, imdb_id: 'tt0000001', episode_id: 1 });
    const mag = (n) => 'magnet:?xt=urn:btih:' + String(n).repeat(40).slice(0, 40);
    tm.set({ auto_play: true, auto_id: 101, episodes: [101, 102], quality: '720p', tvdb_id: 999999,
      auto_play_data: [
        { id: 101, season: '1', episode: '1', title: 'E2E Show - S01E01', torrents: { '720p': { url: mag(1) } } },
        { id: 102, season: '1', episode: '2', title: 'E2E Show - S01E02', torrents: { '720p': { url: mag(2) } } }] });
  }); return true; })()`;

async function play(js) {
    await js(FAKE_SHOW);
    await js(PLAY);
    await until(() => js(`(() => { const el = document.querySelector('.file-item a');
        if (el && el.offsetParent) { $(el).trigger('click'); return true; } return false; })()`), 15000, 'file selector');
}

(async () => {
    const p = await page();
    const { ws, ready, js } = cdp(p.webSocketDebuggerUrl);
    await ready;
    await until(() => js(`typeof App !== 'undefined' && App.settingsLoaded === true && App.Device.Collection.selected.get('type') === 'mpv'`), 60000, 'app ready, mpv selected');
    await js(`(() => { window.__nx = { starts: [], notes: [] };
        App.vent.on('stream:start', (m, state) => window.__nx.starts.push({ title: m.get('title'), state: state || '', torrent: String(m.get('torrent')).slice(0, 30), device: m.get('device') && m.get('device').get && m.get('device').get('id') }));
        App.vent.on('notification:show', (n) => window.__nx.notes.push(n.get ? n.get('title') : String(n))); return true; })()`);

    // A. "play next now" (Ctrl+N in mpv sends script-message popcorn-next)
    await play(js);
    let m = await attachMpv();
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 9, 30000, 'episode 1 playing');
    const keys = await m.ipc.get('input-bindings').then((b) => b.filter((x) => /popcorn-/.test(x.cmd)).map((x) => x.key + ' -> ' + x.cmd)).catch((e) => e.message);
    check('Ctrl+N / Ctrl+X are bound in mpv', Array.isArray(keys) && ['Ctrl+n -> script-message popcorn-next', 'Ctrl+x -> script-message popcorn-no-next']
        .every((k) => keys.indexOf(k) >= 0), keys);
    await m.ipc.command(['script-message', 'popcorn-next']);
    const next = await until(() => js(`window.__nx.starts.find((s) => s.title === 'E2E Show - S01E02' && s.state === '')`), 5000, 'next episode started');
    check('Ctrl+N starts the next episode in the same player', next.device === 'local' && /^magnet:/.test(next.torrent), next);
    await sleep(1500);
    check('mpv stays open, idle, while the next episode connects', mpvProcs().length === 1 && (await m.ipc.get('idle-active')) === true);
    const res = await js(`({ title: Settings.lastWatchedTitle, time: Settings.lastWatchedTime })`);
    check('episode 1, left early, keeps its resume point', res.title === 'pt-e2e-clip.mkv' && res.time > 0, res);
    // B. Cancel while it connects closes the waiting mpv
    await until(() => js(`(() => { const b = document.querySelector('#cancel-button'); if (b && b.offsetParent) { $(b).click(); return true; } return false; })()`), 10000, 'cancel button');
    await until(() => mpvProcs().length === 0, 8000, 'waiting mpv closed');
    check('Cancel while the next episode connects closes mpv', true);
    await sleep(2000);

    // C. end of episode 1: the handoff happens by itself (auto-play), with the preload before it
    await play(js);
    m = await attachMpv();
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 1, 30000, 'episode 1 playing (C)');
    const before = await js(`window.__nx.starts.length`);
    await m.ipc.command(['seek', 80, 'absolute-percent']);
    await sleep(2500);
    const preload = await js(`window.__nx.starts.slice(${before}).find((s) => s.state === 'preload')`);
    check('the next episode is preloaded near the end', Boolean(preload), preload);
    await m.ipc.command(['seek', 97, 'absolute-percent']);
    await until(() => js(`window.__nx.starts.slice(${before}).some((s) => s.title === 'E2E Show - S01E02' && s.state === '')`), 10000, 'auto-play handoff');
    await sleep(1500);
    check('at the end the next episode starts, in the same mpv', mpvProcs().length === 1 && (await m.ipc.get('idle-active')) === true);
    check('the finished episode clears its resume point', (await js(`Settings.lastWatchedTime`)) === false);
    await until(() => js(`(() => { const b = document.querySelector('#cancel-button'); if (b && b.offsetParent) { $(b).click(); return true; } return false; })()`), 10000, 'cancel button (C)');
    await until(() => mpvProcs().length === 0, 8000, 'mpv closed (C)');
    const notes = await js(`window.__nx.notes`);
    check('no mpv error notifications', !notes.some((t) => /mpv/i.test(t)), notes);

    ws.close();
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('ERROR:', e.message);
    console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed before the error`);
    process.exit(2);
});
