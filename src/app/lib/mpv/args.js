'use strict';

// What Popcorn Time asks of mpv: where to find it, its command line, and the settings it
// applies over IPC once running. Plain Node and side-effect free, so it is testable.

const path = require('path');
const os = require('os');

// mpv refuses to start on an unknown command-line option, so the command line uses only
// options mpv has had for years. Newer ones go through setProperties() over IPC, where an
// unknown property is just an error reply.

function socketPath(pid, platform = process.platform, tmpdir = os.tmpdir()) {
    if (platform === 'win32') {
        return '\\\\.\\pipe\\popcorn-time-mpv-' + pid;
    }
    return path.join(tmpdir, 'popcorn-time-mpv-' + pid + '.sock');
}

function volumePercent(volume) {
    const v = parseFloat(volume);
    if (!isFinite(v)) {
        return 100;
    }
    return Math.max(0, Math.min(130, Math.round(v * 100)));
}

// Subtitle look from the app's settings (settings.js: subtitle_*), as mpv options.
function subtitleStyle(settings) {
    const args = [];
    const props = {};
    if (settings.subtitle_font) {
        args.push('--sub-font=' + settings.subtitle_font);
    }
    const size = parseInt(settings.subtitle_size, 10);
    if (size > 0) {
        args.push('--sub-font-size=' + size); // both default to 38 (mpv scales to a 720 px window)
    }
    if (/^#[0-9a-f]{6}$/i.test(settings.subtitle_color || '')) {
        args.push('--sub-color=' + settings.subtitle_color.toUpperCase());
    }
    if (settings.subtitles_bold === true || settings.subtitles_bold === 'true') {
        args.push('--sub-bold=yes');
    }
    switch (settings.subtitle_decoration) {
        case 'None':
            args.push('--sub-border-size=0', '--sub-shadow-offset=0');
            break;
        case 'Opaque Background':
            props['sub-border-style'] = 'background-box'; // mpv 0.38+
            props['sub-back-color'] = '#FF000000';
            break;
        case 'See-through Background':
            props['sub-border-style'] = 'background-box';
            props['sub-back-color'] = '#80000000';
            break;
        default: // 'Outline', mpv's own look
            break;
    }
    return { args, props };
}

// Per-file options on the command line.
function fileArgs(opts) {
    const args = [];
    if (opts.title) {
        args.push('--force-media-title=' + opts.title);
    }
    if (opts.start > 0) {
        args.push('--start=' + Math.floor(opts.start));
    }
    for (const sub of opts.subFiles || []) {
        args.push('--sub-file=' + sub);
    }
    return args;
}

// The command line for one playback. opts:
//   socket, url, title, start (seconds), volume (0..1), fullscreen, subFiles [paths],
//   logFile, settings (for the subtitle style)
function buildArgs(opts) {
    const args = [
        '--input-ipc-server=' + opts.socket,
        '--idle=yes',              // stay open between episodes (the app quits it)
        '--force-window=immediate', // show the window while the stream buffers
        '--keep-open=no',
        '--no-terminal',
        '--ytdl=no',
        '--volume=' + volumePercent(opts.volume)
    ];
    if (opts.fullscreen) {
        args.push('--fs');
    }
    if (opts.logFile) {
        args.push('--log-file=' + opts.logFile);
    }
    args.push(...subtitleStyle(opts.settings || {}).args);
    if (opts.url) {
        args.push(...fileArgs(opts));
        args.push('--', opts.url);
    }
    return args;
}

// Darwin 24 = macOS 15, the oldest system the official mpv builds run on (the copy CI
// bundles). Startup also test-runs it (lib/device/mpv.js), so this only saves the try.
function bundledMpvRuns(platform = process.platform, release = os.release()) {
    if (platform !== 'darwin') {
        return true;
    }
    return parseInt(release, 10) >= 24;
}

// Where to look for mpv, best first: the copy bundled with the app, then system installs.
// appDir is the app's folder (process.cwd() in NW.js: on macOS .../Contents/Resources/app.nw,
// and CI puts mpv.app in .../Contents/Helpers, Apple's place for nested helper apps).
function candidates(platform = process.platform, env = process.env, appDir = process.cwd(), release = os.release()) {
    const list = [];
    if (platform === 'darwin') {
        if (bundledMpvRuns(platform, release)) {
            list.push({ path: path.resolve(appDir, '..', '..', 'Helpers', 'mpv.app', 'Contents', 'MacOS', 'mpv'), bundled: true });
        }
        // Finder-launched apps get a minimal PATH, so name Homebrew and MacPorts too
        for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin']) {
            list.push({ path: path.join(dir, 'mpv') });
        }
        for (const apps of ['/Applications', path.join(env.HOME || '', 'Applications')]) {
            list.push({ path: path.join(apps, 'mpv.app', 'Contents', 'MacOS', 'mpv') });
        }
    } else if (platform === 'win32') {
        list.push({ path: path.join(appDir, 'mpv', 'mpv.exe'), bundled: true });
    } else {
        list.push({ path: path.join(appDir, 'mpv', 'mpv'), bundled: true });
    }
    const exe = platform === 'win32' ? 'mpv.exe' : 'mpv';
    for (const dir of (env.PATH || '').split(platform === 'win32' ? ';' : ':')) {
        if (dir) {
            list.push({ path: path.join(dir, exe) });
        }
    }
    if (platform === 'linux') {
        list.push({ path: '/usr/bin/mpv' }, { path: '/usr/local/bin/mpv' }, { path: '/snap/bin/mpv' },
                  { path: path.join(env.HOME || '', '.nix-profile', 'bin', 'mpv') }, { path: '/run/current-system/sw/bin/mpv' });
    }
    const seen = new Set();
    return list.filter((c) => !seen.has(c.path) && seen.add(c.path));
}

function findMpv(isExecutable, platform, env, appDir, release) {
    return candidates(platform, env, appDir, release).find((c) => isExecutable(c.path)) || null;
}

module.exports = { socketPath, volumePercent, subtitleStyle, buildArgs, fileArgs,
                   bundledMpvRuns, candidates, findMpv };
