'use strict';
// Browser key events -> mpv key names (src/app/lib/mpv/keys.js), and that every key the
// in-window player's input.conf binds can be produced.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { mpvKey } = require('../src/app/lib/mpv/keys');

const k = (key, mods = {}) => mpvKey(Object.assign({ key }, mods));

assert.strictEqual(k(' '), 'SPACE');
assert.strictEqual(k('p'), 'p');
assert.strictEqual(k('F', { shiftKey: true }), 'F');
assert.strictEqual(k('!', { shiftKey: true }), '!');
assert.strictEqual(k('#', { shiftKey: true }), 'SHARP');
assert.strictEqual(k('n', { ctrlKey: true }), 'Ctrl+n');
assert.strictEqual(k('ArrowRight'), 'RIGHT');
assert.strictEqual(k('ArrowRight', { shiftKey: true }), 'Shift+RIGHT');
assert.strictEqual(k('ArrowLeft', { ctrlKey: true }), 'Ctrl+LEFT');
assert.strictEqual(k('Escape'), 'ESC');
assert.strictEqual(k('Backspace'), 'BS');
assert.strictEqual(k('MediaPlayPause'), 'PLAYPAUSE');
assert.strictEqual(k('F11'), 'F11');
assert.strictEqual(k('é'), 'é');
assert.strictEqual(k('x', { ctrlKey: true, altKey: true, metaKey: true }), 'Ctrl+Alt+Meta+x');
for (const none of ['Shift', 'Control', 'Alt', 'Meta', 'Dead', 'Unidentified', 'Process', '']) {
    assert.strictEqual(k(none), null, none);
}
assert.strictEqual(mpvKey(null), null);

// every binding in input.conf is a name mpvKey can produce
const conf = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'mpv', 'input.conf'), 'utf8');
const bound = conf.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/)[0]);
const mouse = /^(MBTN_|WHEEL_)/;
const fromBrowser = new Set();
const keys = ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Escape', 'Backspace', 'MediaPlayPause', 'MediaStop',
    'MediaTrackNext', 'MediaTrackPrevious'];
for (const mods of [{}, { shiftKey: true }, { ctrlKey: true }]) {
    keys.forEach((key) => fromBrowser.add(k(key, mods)));
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ !@#$%^&*'.split('').forEach((key) => fromBrowser.add(k(key, mods)));
}
const unreachable = bound.filter((b) => !mouse.test(b) && !fromBrowser.has(b));
assert.deepStrictEqual(unreachable, [], 'input.conf binds keys the app never sends: ' + unreachable.join(' '));
assert.ok(bound.length > 50, 'input.conf parsed: ' + bound.length);

console.log('mpv keys: ok (' + bound.length + ' bindings)');
