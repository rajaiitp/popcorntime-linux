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
for (const want of ['--idle=yes', '--force-window=immediate', '--no-terminal', '--ytdl=no', '--volume=50', '--fs',
                    '--log-file=/tmp/mpv.log', '--sub-font-size=40', '--force-media-title=Show - S01E02 "Pilot", part 1',
                    '--start=61', '--sub-file=/tmp/a b.srt']) {
    assert.ok(args.includes(want), 'missing ' + want + ' in ' + JSON.stringify(args));
}
assert.deepStrictEqual(args.slice(-2), ['--', 'http://127.0.0.1:8888/0']);
assert.ok(!a.buildArgs({ socket: 's', url: 'u', start: 0 }).some((x) => x.startsWith('--start')));
assert.ok(!a.buildArgs({ socket: 's', url: 'u' }).includes('--fs'));
// every option is one mpv has had for years (newer ones go over IPC)
const known = /^--(input-ipc-server|idle|force-window|keep-open|no-terminal|ytdl|volume|fs|log-file|sub-font|sub-font-size|sub-color|sub-bold|sub-border-size|sub-shadow-offset|force-media-title|start|sub-file)(=|$)/;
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

console.log('mpv args: ok');
