'use strict';

// Browser key events -> mpv key names (https://mpv.io/manual/master/#key-names), so the
// app can pass the keys it receives to mpv's `keypress` command while mpv plays inside
// its window. Same naming as mpv's own input: a printable key is the character it
// types (Shift is already in it: Shift+1 is "!"), named keys keep Shift.

const NAMED = {
    ArrowRight: 'RIGHT', ArrowLeft: 'LEFT', ArrowUp: 'UP', ArrowDown: 'DOWN',
    Enter: 'ENTER', Escape: 'ESC', Backspace: 'BS', Tab: 'TAB', Delete: 'DEL', Insert: 'INS',
    Home: 'HOME', End: 'END', PageUp: 'PGUP', PageDown: 'PGDWN', ContextMenu: 'MENU',
    MediaPlayPause: 'PLAYPAUSE', MediaPlay: 'PLAY', MediaPause: 'PAUSE', MediaStop: 'STOP',
    MediaTrackNext: 'NEXT', MediaTrackPrevious: 'PREV', MediaFastForward: 'FORWARD', MediaRewind: 'REWIND',
    AudioVolumeUp: 'VOLUME_UP', AudioVolumeDown: 'VOLUME_DOWN', AudioVolumeMute: 'MUTE'
};
// characters with a name of their own in mpv (input.conf syntax uses them)
const CHARS = { ' ': 'SPACE', '#': 'SHARP' };

// KeyboardEvent-like {key, ctrlKey, altKey, shiftKey, metaKey} -> 'Ctrl+RIGHT', 'p', '!'...,
// or null for keys mpv has no name for (modifiers alone, dead keys, IME).
function mpvKey(e) {
    if (!e || typeof e.key !== 'string' || !e.key) {
        return null;
    }
    let name;
    let printable = false;
    if (NAMED[e.key]) {
        name = NAMED[e.key];
    } else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)) {
        name = e.key;
    } else if ([...e.key].length === 1) {
        name = CHARS[e.key] || e.key;
        printable = true;
    } else {
        return null; // Shift, Control, Dead, Unidentified, Process...
    }
    let mods = '';
    if (e.ctrlKey) {
        mods += 'Ctrl+';
    }
    if (e.altKey) {
        mods += 'Alt+';
    }
    if (e.metaKey) {
        mods += 'Meta+';
    }
    if (e.shiftKey && !printable) {
        mods += 'Shift+';
    }
    return mods + name;
}

module.exports = { mpvKey };
