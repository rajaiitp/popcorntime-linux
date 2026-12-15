'use strict';

// What Popcorn Time asks of mpv: where to find it, its command line, and the settings it
// applies over IPC once running. Plain Node and side-effect free, so it is testable.

const path = require('path');
const os = require('os');

// mpv refuses to start on an unknown command-line option, so the command line uses only
// options mpv has had for years. Newer ones go through setProperties() over IPC, where an
// unknown property is just an error reply.

// trailers: up to 1080p
const YTDL_FORMAT = 'bestvideo[height<=?1080]+bestaudio/best';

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
//   logFile, settings (for the subtitle style),
//   wid + configDir: draw inside that X11 window with the app's mpv config (src/app/mpv),
//   lifelineFd: an inherited pipe the app holds; mpv quits when it closes (the app died),
//   extra: options appended last (POPCORN_MPV_OPTIONS, see extraOptions)
function buildArgs(opts) {
    const args = [
        '--input-ipc-server=' + opts.socket,
        '--idle=yes',              // stay open between episodes (the app quits it)
        // own window: show it at once, while the stream buffers. Inside the app: only
        // while there is video, so the app shows through between episodes
        opts.wid ? '--force-window=no' : '--force-window=immediate',
        '--keep-open=no',
        '--no-terminal',
        // trailers are YouTube pages: mpv opens a URL itself first and asks yt-dlp only when
        // that fails, so the app's own streams never wait for yt-dlp
        '--ytdl=yes',
        '--ytdl-format=' + YTDL_FORMAT,
        '--volume=' + volumePercent(opts.volume)
    ];
    if (opts.wid) {
        // the app owns the window (and its fullscreen); mpv's config is the app's
        args.push('--wid=' + opts.wid, '--config-dir=' + opts.configDir);
    } else if (opts.fullscreen) {
        args.push('--fs');
    }
    if (opts.ytdlPath) {
        args.push('--script-opts-append=ytdl_hook-ytdl_path=' + opts.ytdlPath);
    }
    if (opts.lifelineFd) {
        args.push('--input-ipc-client=fd://' + opts.lifelineFd); // mpv 0.34+
    }
    if (opts.logFile) {
        args.push('--log-file=' + opts.logFile);
    }
    args.push(...subtitleStyle(opts.settings || {}).args);
    args.push(...(opts.extra || []));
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

// yt-dlp, which mpv needs for YouTube trailers: on PATH, or where Homebrew, MacPorts
// and pip put it (a Finder-launched app on macOS has a minimal PATH). null: mpv's own search.
function findYtdl(isExecutable, platform = process.platform, env = process.env) {
    if (platform === 'win32') {
        return null;
    }
    const dirs = (env.PATH || '').split(':').filter(Boolean)
        .concat(['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', path.join(env.HOME || '', '.local', 'bin'), '/usr/bin']);
    for (const dir of dirs) {
        if (path.isAbsolute(dir) && isExecutable(path.join(dir, 'yt-dlp'))) {
            return path.join(dir, 'yt-dlp');
        }
    }
    return null;
}

// mpv's version from its --version line ('mpv v0.41.0 ...', 'mpv 0.32.0', git builds):
// [major, minor], or null when it can't be read.
function parseVersion(line) {
    const m = /^mpv v?(\d+)\.(\d+)/.exec(String(line || ''));
    return m ? [Number(m[1]), Number(m[2])] : null;
}

// Whether that mpv is at least MAJOR.MINOR (an unreadable version counts as new).
function atLeast(line, major, minor) {
    const v = parseVersion(line);
    return !v || v[0] > major || (v[0] === major && v[1] >= minor);
}

// Extra mpv options from POPCORN_MPV_OPTIONS, space-separated ("--hwdec=no --ao=null"):
// for testing, or a setup the app's mpv config doesn't suit. Only --options are taken.
function extraOptions(env = process.env) {
    return String(env.POPCORN_MPV_OPTIONS || '').split(/\s+/).filter((o) => /^--[a-z0-9]/.test(o));
}

// The environment for an mpv drawing inside the app's X11 window: without WAYLAND_DISPLAY,
// so mpv talks X11 (XWayland) like the app instead of opening a Wayland window.
function embedEnv(env = process.env) {
    const out = Object.assign({}, env);
    delete out.WAYLAND_DISPLAY;
    return out;
}

module.exports = { socketPath, volumePercent, subtitleStyle, buildArgs, fileArgs,
                   bundledMpvRuns, candidates, findMpv, findYtdl, extraOptions, embedEnv, YTDL_FORMAT,
                   parseVersion, atLeast };
