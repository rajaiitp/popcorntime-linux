'use strict';
// If Popcorn Time dies while mpv plays (crash, kill -9), mpv quits too instead of playing
// on by itself: it holds the app's end of a pipe (--input-ipc-client). Kills the test
// instance, so run.sh runs it last. See README.md.

const h = require('./helpers');
const { check, until } = h;

(async () => {
    const { ws, js } = await h.app();
    await h.play(js);
    const m = await h.attachMpv();
    await until(async () => (await m.ipc.get('time-pos').catch(() => 0)) > 0.5, 30000, 'playing');
    check('mpv has the lifeline pipe', /--input-ipc-client=fd:\/\/3/.test(m.line));
    const owner = await js('process.pid'); // the process that started mpv
    ws.close();
    process.kill(owner, 'SIGKILL');
    const gone = await until(() => h.mpvProcs().length === 0, 5000, 'mpv quit').catch(() => false);
    check('mpv quits when the app is killed', gone, h.mpvProcs());
    process.exit(h.summary('app killed'));
})().catch((e) => { console.error('ERROR', e.message); process.exit(2); });
