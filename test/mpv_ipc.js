'use strict';

// Drives a real mpv the way the app does (lib/mpv/args.js + lib/mpv/ipc.js), headless:
// resume start, title, volume, subtitles, the subtitle look set over IPC, keybind, pause,
// seek, end of file, then the next file loaded into the same mpv. Skipped without mpv.
// MPV=/path/to/mpv picks the binary (CI uses it for the macOS bundle).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const MpvIpc = require('../src/app/lib/mpv/ipc');
const a = require('../src/app/lib/mpv/args');

const mpv = process.env.MPV || 'mpv';
const version = spawnSync(mpv, ['--no-config', '--version']);
if (version.status !== 0) {
    if (process.env.MPV) {
        console.error('mpv ipc: ' + mpv + ' does not run');
        process.exit(1);
    }
    console.log('mpv ipc: skipped (no mpv)');
    process.exit(0);
}
const versionLine = version.stdout.toString().split('\n')[0];
const [, major, minor] = (versionLine.match(/mpv v?(\d+)\.(\d+)/) || [0, 0, 0]).map(Number);
// keybind and sub-border-style came in mpv 0.38; the app does without them before
const modern = major > 0 || minor >= 38;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-mpv-test-'));
const srt = (name, text) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '1\n00:00:00,000 --> 00:00:05,000\n' + text + '\n');
    return file;
};
const sub1 = srt('one.srt', 'Hello');
const sub2 = srt('two.srt', 'Bonjour');

// A seekable clip in the formats Chromium can't play (HEVC 10-bit + E-AC3) when ffmpeg can
// make one; else mpv's own test source, which can't seek (those checks are skipped).
function makeClip(secs) {
    const file = path.join(dir, 'clip' + secs + '.mkv');
    const src = ['-f', 'lavfi', '-i', 'testsrc2=duration=' + secs + ':size=320x240:rate=25',
                 '-f', 'lavfi', '-i', 'sine=duration=' + secs];
    for (const codecs of [['-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-x265-params', 'log-level=error', '-c:a', 'eac3'],
                          ['-c:v', 'mpeg4', '-c:a', 'aac']]) {
        // a keyframe every second, as in real releases, so seeks land where asked
        if (spawnSync('ffmpeg', ['-v', 'error', '-y', ...src, '-g', '25', ...codecs, file]).status === 0) {
            return { url: file, seekable: true, codecs: codecs[1] + '+' + codecs[codecs.length - 1] };
        }
    }
    return { url: 'av://lavfi:testsrc2=duration=' + secs + ':size=320x240:rate=25', seekable: false, codecs: 'lavfi' };
}
const first = makeClip(4);
const second = makeClip(2);

let running = null;

function waitFor(ipc, event, pred, ms) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for ' + event)), ms || 10000);
        const on = (msg) => {
            if (!pred || pred(msg)) {
                clearTimeout(timer);
                ipc.removeListener(event, on);
                resolve(msg);
            }
        };
        ipc.on(event, on);
    });
}

(async function () {
    const socket = a.socketPath('test-' + process.pid);
    const args = a.buildArgs({
        socket, url: first.url, title: 'First, "quoted" title', start: first.seekable ? 1 : 0, volume: '0.5', subFiles: [sub1],
        settings: { subtitle_decoration: 'Opaque Background' }
    });
    // headless: no window, no sound (before '--')
    args.splice(args.indexOf('--'), 0, '--vo=null', '--ao=null', '--force-window=no');
    const proc = spawn(mpv, args, { stdio: 'ignore' });
    running = proc;
    const exited = new Promise((resolve) => proc.on('exit', resolve));

    const ipc = new MpvIpc();
    const loaded = waitFor(ipc, 'file-loaded');
    await ipc.connect(socket);
    await ipc.observe('time-pos');
    await loaded;

    assert.strictEqual(await ipc.get('media-title'), 'First, "quoted" title');
    assert.strictEqual(await ipc.get('volume'), 50);
    if (first.seekable) {
        assert.ok(await ipc.get('time-pos') >= 0.9, 'started at the resume point');
        const fmt = await ipc.get('video-format');
        if (first.codecs.startsWith('libx265')) {
            assert.strictEqual(fmt, 'hevc');
            assert.strictEqual(await ipc.get('audio-codec-name'), 'eac3');
        }
    }
    await assert.rejects(ipc.get('no-such-property'), /mpv: property not found/);

    // subtitles: the default one selected, another added without switching
    let tracks = (await ipc.get('track-list')).filter((t) => t.type === 'sub');
    assert.strictEqual(tracks.length, 1);
    assert.strictEqual(tracks[0].selected, true);
    await ipc.command(['sub-add', sub2, 'auto', 'Français', 'fr']);
    tracks = (await ipc.get('track-list')).filter((t) => t.type === 'sub');
    assert.strictEqual(tracks.length, 2);
    assert.strictEqual(tracks.find((t) => t.lang === 'fr').selected, false);

    // the look the command line can't carry on old mpv
    if (modern) {
        for (const [k, v] of Object.entries(a.subtitleStyle({ subtitle_decoration: 'Opaque Background' }).props)) {
            await ipc.set(k, v);
        }
        assert.strictEqual(await ipc.get('sub-border-style'), 'background-box');
        // keys that talk back to the app
        await ipc.command(['keybind', 'Ctrl+n', 'script-message popcorn-next']);
    }
    const msg = waitFor(ipc, 'client-message');
    await ipc.command(['script-message', 'popcorn-next']);
    assert.deepStrictEqual((await msg).args, ['popcorn-next']);

    // pause, seek
    await ipc.set('pause', true);
    assert.strictEqual(await ipc.get('pause'), true);
    await ipc.set('pause', false);
    if (first.seekable) {
        const restarted = waitFor(ipc, 'playback-restart');
        await ipc.command(['seek', 60, 'absolute-percent']);
        await restarted;
        assert.ok(await ipc.get('time-pos') >= 2, 'seeked');
    }

    // end of file: mpv stays (idle) and takes the next file
    const end = await waitFor(ipc, 'end-file', (e) => e.reason !== 'stop');
    assert.strictEqual(end.reason, 'eof');
    await ipc.set('force-media-title', 'Second');
    await ipc.set('start', 'none');
    const loaded2 = waitFor(ipc, 'file-loaded');
    await ipc.command(['loadfile', second.url, 'replace']);
    await loaded2;
    assert.strictEqual(await ipc.get('media-title'), 'Second');
    assert.ok(await ipc.get('time-pos') < 1, 'the old resume point is gone');

    await ipc.command(['quit']).catch(() => {});
    assert.strictEqual(await exited, 0);
    ipc.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('mpv ipc: ok (' + versionLine + ', clip ' + first.codecs + (modern ? '' : ', pre-0.38 checks only') + ')');
})().catch((e) => {
    console.error(e);
    if (running && running.exitCode === null) {
        running.kill(); // an idle mpv would otherwise stay forever
    }
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(1);
});
