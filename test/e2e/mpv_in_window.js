'use strict';
// mpv inside the app window (Linux, X11/XWayland): drawn in the app's own X11 window with
// the app's mpv config (uosc controls), keys the app receives reach mpv, the control bar's
// messages (fullscreen, subtitle menu, Back) and Esc work. See README.md.

const h = require('./helpers');
const x11 = require(h.REPO + '/src/app/lib/mpv/x11');
const { check, until, sleep } = h;

async function childrenOf(win) {
    const x = await x11.X11.connect();
    try {
        const kids = (await x.queryTree(win)).children;
        return await Promise.all(kids.map(async (id) => ({ id, pid: await x.pidOf(id), geo: await x.getGeometry(id) })));
    } finally {
        x.close();
    }
}

const key = (k, mods = {}) => `document.body.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key: ${JSON.stringify(k)}, bubbles: true }, ${JSON.stringify(mods)})))`;

(async () => {
    const { ws, js } = await h.app();
    await until(() => js(`App.Device.Collection.selected && App.Device.Collection.selected.get('type') === 'mpv'`), 30000, 'mpv selected');
    await js(`(() => { window.__iw = { closes: 0, mousetrap: 0 };
        App.vent.on('player:close', () => { window.__iw.closes++; });
        Mousetrap.bind('ctrl+alt+shift+f12', () => { window.__iw.mousetrap++; }); return true; })()`);

    // 1. it plays inside the app window
    const appWin = await js(`require(process.cwd() + '/src/app/lib/mpv/x11').findAppWindow().then((w) => w && w.id)`);
    await h.play(js);
    let m = await h.attachMpv();
    const wid = Number((m.line.match(/--wid=(\d+)/) || [])[1]);
    check('mpv draws into the app window (--wid)', appWin && wid === appWin, { appWin, wid });
    check('mpv runs with the app\'s mpv config', /--config-dir=\S+\/src\/app\/mpv( |$)/.test(m.line) && /--force-window=no/.test(m.line));
    await until(async () => (await m.ipc.get('vo-configured').catch(() => false)) === true, 20000, 'video shown');
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 0.5, 20000, 'playing');
    const kids = await childrenOf(appWin);
    const own = kids.find((k) => k.pid === m.pid);
    check('mpv\'s video window is a child of the app window', Boolean(own), kids.map((k) => ({ pid: k.pid, size: k.geo.width + 'x' + k.geo.height })));
    const info = { vo: await m.ipc.get('current-vo'), hwdec: await m.ipc.get('hwdec-current').catch(() => 'n/a'), osc: await m.ipc.get('osc').catch(() => 'n/a') };
    const bindings = await m.ipc.get('input-bindings');
    check('uosc draws the controls (mpv OSC off)', info.osc === false && bindings.some((b) => /script-binding uosc\//.test(b.cmd)), info);
    check('the player\'s keys are bound', ['popcorn-close', 'popcorn-subtitles', 'popcorn-fullscreen', 'popcorn-escape'].every((msg) => bindings.some((b) => b.cmd.indexOf(msg) >= 0)));

    // 2. keys the app receives go to mpv; the app's own shortcuts don't fire meanwhile
    await m.ipc.set('pause', false);
    await js(key(' '));
    check('Space (sent to the app) pauses mpv', await until(() => m.ipc.get('pause'), 3000, 'paused').catch(() => false));
    await js(key(' '));
    await until(async () => (await m.ipc.get('pause')) === false, 3000, 'playing again');
    const t0 = await m.ipc.get('time-pos');
    await js(key('ArrowRight'));
    const t1 = await until(async () => { const t = await m.ipc.get('time-pos'); return t - t0 > 3 && t; }, 3000, 'seeked').catch(() => null);
    check('Right arrow seeks 5 s', t1 !== null, { t0, t1 });
    await js(key('F12', { ctrlKey: true, altKey: true, shiftKey: true }));
    await sleep(300);
    check('the app\'s shortcuts are not run while the video shows', (await js('window.__iw.mousetrap')) === 0);

    // 3. fullscreen is the app window's
    await m.ipc.command(['script-message', 'popcorn-fullscreen']);
    const fs1 = await until(() => js('win.isFullscreen'), 5000, 'fullscreen').catch(() => false);
    await sleep(800);
    await m.ipc.command(['script-message', 'popcorn-fullscreen']);
    const fs2 = await until(async () => (await js('win.isFullscreen')) === false, 5000, 'window again').catch(() => false);
    check('the fullscreen button toggles the app window', fs1 && fs2);

    // 4. the subtitle menu opens (uosc), Esc closes it and playback goes on
    await m.ipc.command(['script-message', 'popcorn-subtitles']);
    const menu = await until(async () => (await m.ipc.get('user-data/uosc/menu/type').catch(() => null)) === 'popcorn-subtitles', 5000, 'menu').catch(() => false);
    check('the subtitle menu opens', menu);
    await js(key('Escape'));
    await sleep(800);
    const after = { menu: await m.ipc.get('user-data/uosc/menu/type').catch(() => null), alive: h.mpvProcs().length };
    check('Esc closes the menu, not the player', after.alive === 1 && after.menu !== 'popcorn-subtitles', after);

    // 5. Back ends playback and returns to the app
    await m.ipc.command(['script-message', 'popcorn-close']).catch(() => {});
    await until(() => h.mpvProcs().length === 0, 10000, 'mpv closed');
    check('Back closes the player', (await until(() => js('window.__iw.closes'), 5000, 'player:close').catch(() => 0)) >= 1);

    // 6. Esc (not fullscreen) also goes back, as in the old player
    await sleep(1500);
    await h.play(js);
    m = await h.attachMpv();
    await until(async () => (await m.ipc.get('vo-configured').catch(() => false)) === true, 20000, 'video shown');
    await js(key('Escape'));
    const gone = await until(() => h.mpvProcs().length === 0, 10000, 'mpv closed').catch(() => false);
    check('Esc closes the player', gone);

    ws.close();
    process.exit(h.summary('mpv in window'));
})().catch((e) => { console.error('ERROR', e.message); process.exit(2); });
