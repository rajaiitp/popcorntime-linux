'use strict';
// The X11 helper's pure parts (src/app/lib/mpv/x11.js); the live part is in test/e2e.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const x = require('../src/app/lib/mpv/x11');

assert.deepStrictEqual(x.parseDisplay(':0'), { number: 0, screen: 0 });
assert.deepStrictEqual(x.parseDisplay(':1.2'), { number: 1, screen: 2 });
assert.deepStrictEqual(x.parseDisplay('unix:3'), { number: 3, screen: 0 });
assert.strictEqual(x.parseDisplay('host:0'), null); // TCP: not supported
assert.strictEqual(x.parseDisplay(''), null);
assert.strictEqual(x.parseDisplay(undefined), null);

// an Xauthority file: a cookie for another host, one for this host's :1, one for any host
function entry(family, address, number, name, data) {
    const parts = [Buffer.alloc(2)];
    parts[0].writeUInt16BE(family);
    for (const v of [Buffer.from(address), Buffer.from(number), Buffer.from(name), data]) {
        const len = Buffer.alloc(2);
        len.writeUInt16BE(v.length);
        parts.push(len, v);
    }
    return Buffer.concat(parts);
}
const cookie = (n) => Buffer.alloc(16, n);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pt-x11-')), 'Xauthority');
fs.writeFileSync(file, Buffer.concat([
    entry(256, 'otherhost', '0', 'MIT-MAGIC-COOKIE-1', cookie(1)),
    entry(256, 'myhost', '1', 'MIT-MAGIC-COOKIE-1', cookie(2)),
    entry(0xffff, '', '0', 'MIT-MAGIC-COOKIE-1', cookie(3)),
    Buffer.from([0, 1, 0]) // a truncated last entry is ignored
]));
const entries = x.readXauthority(file);
assert.strictEqual(entries.length, 3);
assert.deepStrictEqual(x.pickAuth(entries, 1, 'myhost').data, cookie(2));
assert.deepStrictEqual(x.pickAuth(entries, 0, 'myhost').data, cookie(3));
assert.strictEqual(x.pickAuth(entries, 5, 'myhost'), null);
assert.deepStrictEqual(x.readXauthority(file + '.missing'), []);
fs.rmSync(path.dirname(file), { recursive: true });

// the connection setup request: little-endian, X11 11.0, padded auth name and data
const req = x.setupRequest({ name: 'MIT-MAGIC-COOKIE-1', data: cookie(7) });
assert.strictEqual(req.toString('latin1', 0, 1), 'l');
assert.strictEqual(req.readUInt16LE(2), 11);
assert.strictEqual(req.readUInt16LE(6), 18);
assert.strictEqual(req.readUInt16LE(8), 16);
assert.strictEqual(req.length, 12 + 20 + 16);
assert.strictEqual(x.setupRequest(null).length, 12);

// the process chain, from fake /proc stat lines (a name with spaces and parentheses)
const stats = { 40: '40 (exe) S 30 1', 30: '30 (my (odd) app) S 20 1', 20: '20 (bash) S 1 1' };
assert.deepStrictEqual(x.pidChain(40, (p) => stats[p]), [40, 30, 20]);
assert.deepStrictEqual(x.pidChain(99, () => { throw new Error('gone'); }), [99]);
assert.ok(x.pidChain().includes(process.pid));

console.log('mpv x11: ok');
