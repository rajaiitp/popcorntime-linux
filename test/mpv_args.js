'use strict';

const assert = require('assert');
const path = require('path');
const a = require('../src/app/lib/mpv/args');

// socket paths
assert.strictEqual(a.socketPath(42, 'linux', '/tmp'), '/tmp/popcorn-time-mpv-42.sock');
assert.strictEqual(a.socketPath(42, 'win32', 'C:\\Temp'), '\\\\.\\pipe\\popcorn-time-mpv-42');

// volume: the app stores 0..1 as a string
assert.strictEqual(a.volumePercent('1'), 100);
assert.strictEqual(a.volumePercent('0.35'), 35);
assert.strictEqual(a.volumePercent('nonsense'), 100);
assert.strictEqual(a.volumePercent(5), 130);

// subtitle look
let s = a.subtitleStyle({ subtitle_font: 'Arial', subtitle_size: '38px', subtitle_color: '#ffcc00',
                          subtitle_decoration: 'Outline', subtitles_bold: true });
assert.deepStrictEqual(s.args, ['--sub-font=Arial', '--sub-font-size=38', '--sub-color=#FFCC00', '--sub-bold=yes']);
assert.deepStrictEqual(s.props, {});
s = a.subtitleStyle({ subtitle_decoration: 'None' });
assert.deepStrictEqual(s.args, ['--sub-border-size=0', '--sub-shadow-offset=0']);
s = a.subtitleStyle({ subtitle_decoration: 'See-through Background', subtitle_color: 'red' });
assert.deepStrictEqual(s.args, []); // 'red' is not a #rrggbb colour: left to mpv
assert.deepStrictEqual(s.props, { 'sub-border-style': 'background-box', 'sub-back-color': '#80000000' });

// the command line: options first, then -- and the URL (a URL can't pass for an option)
const args = a.buildArgs({
    socket: '/tmp/s.sock', url: 'http://127.0.0.1:8888/0', title: 'Show - S01E02 "Pilot", part 1',
    start: 61.7, volume: '0.5', fullscreen: true, subFiles: ['/tmp/a b.srt'], logFile: '/tmp/mpv.log',
    settings: { subtitle_size: '40px' }
});
assert.strictEqual(args[0], '--input-ipc-server=/tmp/s.sock');
for (const want of ['--idle=yes', '--force-window=immediate', '--no-terminal', '--ytdl=yes', '--volume=50', '--fs',
                    '--log-file=/tmp/mpv.log', '--sub-font-size=40', '--force-media-title=Show - S01E02 "Pilot", part 1',
                    '--start=61', '--sub-file=/tmp/a b.srt']) {
    assert.ok(args.includes(want), 'missing ' + want + ' in ' + JSON.stringify(args));
}
assert.deepStrictEqual(args.slice(-2), ['--', 'http://127.0.0.1:8888/0']);
assert.ok(!a.buildArgs({ socket: 's', url: 'u', start: 0 }).some((x) => x.startsWith('--start')));
assert.ok(!a.buildArgs({ socket: 's', url: 'u' }).includes('--fs'));
// every option is one mpv has had for years (newer ones go over IPC)
const known = /^--(input-ipc-server|idle|force-window|keep-open|no-terminal|ytdl|ytdl-format|volume|fs|log-file|sub-font|sub-font-size|sub-color|sub-bold|sub-border-size|sub-shadow-offset|force-media-title|start|sub-file)(=|$)/;
for (const x of args.slice(0, -2)) {
    assert.ok(known.test(x), 'unexpected option ' + x);
}

// macOS: the bundled mpv needs macOS 15 (Darwin 24)
assert.strictEqual(a.bundledMpvRuns('darwin', '24.1.0'), true);
assert.strictEqual(a.bundledMpvRuns('darwin', '23.6.0'), false);
assert.strictEqual(a.bundledMpvRuns('linux', '6.1.0'), true);

// where mpv is looked for, best first
const mac = a.candidates('darwin', { PATH: '/usr/bin:/opt/homebrew/bin', HOME: '/Users/r' }, '/A/Popcorn-Time.app/Contents/Resources/app.nw')
    .map((c) => c.path);
assert.ok(mac.includes('/opt/homebrew/bin/mpv'));
// the bundled copy comes first on macOS 15+, and is skipped before
const appNw = '/A/Popcorn-Time.app/Contents/Resources/app.nw';
assert.deepStrictEqual(a.candidates('darwin', { PATH: '' }, appNw, '24.0.0')[0],
    { path: '/A/Popcorn-Time.app/Contents/Helpers/mpv.app/Contents/MacOS/mpv', bundled: true });
assert.ok(!a.candidates('darwin', { PATH: '' }, appNw, '23.6.0').some((c) => c.bundled));
assert.ok(mac.includes('/Users/r/Applications/mpv.app/Contents/MacOS/mpv'));
assert.strictEqual(mac.filter((p) => p === '/opt/homebrew/bin/mpv').length, 1, 'duplicates removed');
const lin = a.candidates('linux', { PATH: '/home/r/bin:/usr/bin', HOME: '/home/r' }, '/opt/pt');
assert.deepStrictEqual(lin[0], { path: path.join('/opt/pt', 'mpv', 'mpv'), bundled: true });
assert.ok(lin.some((c) => c.path === '/home/r/bin/mpv'));
assert.strictEqual(a.findMpv((p) => p === '/usr/bin/mpv', 'linux', { PATH: '/usr/bin' }, '/opt/pt').path, '/usr/bin/mpv');
assert.strictEqual(a.findMpv(() => false, 'linux', { PATH: '' }, '/opt/pt'), null);

// inside the app window: its X11 window, the app's config, no mpv fullscreen, no window while idle
const inWin = a.buildArgs({ socket: 's', wid: 0x800004, configDir: '/opt/pt/src/app/mpv', fullscreen: true, extra: ['--ao=null'] });
assert.ok(inWin.includes('--wid=' + 0x800004));
assert.ok(inWin.includes('--config-dir=/opt/pt/src/app/mpv'));
assert.ok(inWin.includes('--force-window=no') && !inWin.includes('--force-window=immediate'));
assert.ok(!inWin.includes('--fs'));
assert.strictEqual(inWin[inWin.length - 1], '--ao=null');
assert.ok(a.buildArgs({ socket: 's' }).includes('--force-window=immediate'));
assert.ok(a.buildArgs({ socket: 's', lifelineFd: 3 }).includes('--input-ipc-client=fd://3'));
// trailers: yt-dlp on (mpv tries a URL itself first), up to 1080p, its path when found
const yt = a.buildArgs({ socket: 's', ytdlPath: '/opt/homebrew/bin/yt-dlp' });
assert.ok(yt.includes('--ytdl=yes') && yt.includes('--ytdl-format=' + a.YTDL_FORMAT));
assert.ok(yt.includes('--script-opts-append=ytdl_hook-ytdl_path=/opt/homebrew/bin/yt-dlp'));
assert.ok(!a.buildArgs({ socket: 's' }).some((x) => x.indexOf('ytdl_path') >= 0));
assert.strictEqual(a.findYtdl((p) => p === '/opt/homebrew/bin/yt-dlp', 'darwin', { PATH: '/usr/bin:/bin' }), '/opt/homebrew/bin/yt-dlp');
assert.strictEqual(a.findYtdl((p) => p === '/home/r/bin/yt-dlp', 'linux', { PATH: '/home/r/bin:/usr/bin', HOME: '/home/r' }), '/home/r/bin/yt-dlp');
assert.strictEqual(a.findYtdl(() => false, 'linux', { PATH: '/usr/bin' }), null);
assert.strictEqual(a.findYtdl(() => true, 'win32', {}), null);
assert.ok(!a.buildArgs({ socket: 's' }).some((x) => x.startsWith('--input-ipc-client')));
assert.deepStrictEqual(a.extraOptions({ POPCORN_MPV_OPTIONS: ' --ao=null  --opengl-swapinterval=0 junk -x ' }),
    ['--ao=null', '--opengl-swapinterval=0']);
assert.deepStrictEqual(a.extraOptions({}), []);
const env = a.embedEnv({ WAYLAND_DISPLAY: 'wayland-1', DISPLAY: ':0', HOME: '/h' });
assert.deepStrictEqual(env, { DISPLAY: ':0', HOME: '/h' });

// versions: the lifeline option needs mpv 0.34
assert.deepStrictEqual(a.parseVersion('mpv v0.41.0 Copyright © 2000-2025'), [0, 41]);
assert.deepStrictEqual(a.parseVersion('mpv 0.32.0 Copyright'), [0, 32]);
assert.deepStrictEqual(a.parseVersion('mpv v0.38.0-617-gdeadbeef'), [0, 38]);
assert.strictEqual(a.parseVersion('weird'), null);
assert.ok(a.atLeast('mpv v0.34.0', 0, 34) && a.atLeast('mpv v1.0.0', 0, 34) && a.atLeast(undefined, 0, 34));
assert.ok(!a.atLeast('mpv 0.33.1', 0, 34));

console.log('mpv args: ok');
