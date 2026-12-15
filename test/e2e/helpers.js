'use strict';
// Shared by the e2e checks: the app's page over CDP, mpv processes and their control
// sockets, a check log. See README.md.

const path = require('path');
const REPO = path.resolve(__dirname, '..', '..');
const DIR = process.env.PT_E2E_DIR || '/tmp/pt-e2e';
const PORT = Number(process.env.PT_E2E_PORT || 9333);
const http = require('http');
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
function summary(label) {
    const failed = results.filter((r) => !r.ok);
    console.log(`${label}: ${results.length - failed.length}/${results.length} passed`);
    return failed.length ? 1 : 0;
}

function getJson(p) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 3000 }, (res) => {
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
    return { ws, ready, js, send };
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

// The newest test mpv whose control socket is there.
async function attachMpv() {
    const fs = require('fs');
    const line = await until(() => mpvProcs().reverse().find((l) => {
        const s = (l.match(/--input-ipc-server=(\S+)/) || [])[1];
        return s && fs.existsSync(s);
    }), 30000, 'mpv started');
    const socket = line.match(/--input-ipc-server=(\S+)/)[1];
    const ipc = new MpvIpc();
    await ipc.connect(socket);
    return { ipc, line, pid: Number(line.split(' ')[0]) };
}

// The app, ready: the first-run dialog accepted, settings loaded.
async function app() {
    const p = await page();
    const c = cdp(p.webSocketDebuggerUrl);
    await c.ready;
    await until(() => c.js(`(() => { const a = document.querySelector('.btn-accept'); if (a && a.offsetParent) a.click();
        return typeof App !== 'undefined' && App.settingsLoaded === true && !!document.querySelector('#header'); })()`), 90000, 'app ready');
    return c;
}

// Drop a video file on the app, then click it in the file selector, as a user would.
async function play(js, clip = CLIP) {
    await js(`(() => { const st = fs.statSync('${clip}');
        handleVideoFile({ path: '${clip}', name: '${path.basename(clip)}', size: st.size }); return true; })()`);
    await until(() => js(`(() => { const el = document.querySelector('.file-item a, .file-item span, .file-item div');
        if (el && el.offsetParent) { $(el).trigger('click'); return true; } return false; })()`), 15000, 'file selector');
}

module.exports = { REPO, DIR, PORT, CLIP, sleep, check, summary, results, getJson, page, cdp, until, mpvProcs, attachMpv, app, play };
