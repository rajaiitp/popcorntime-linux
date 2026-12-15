'use strict';

// A small X11 client: just enough of the protocol to find the app's own window, so mpv
// can draw inside it (--wid). Popcorn Time runs as an X11 client (XWayland on Wayland
// desktops). Plain Node, no dependencies. Protocol reference:
// https://www.x.org/releases/X11R7.7/doc/xproto/x11protocol.html

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pad = (n) => (4 - (n % 4)) % 4;
const ATOM = { STRING: 31, CARDINAL: 6, WM_NAME: 39 };
const MAP_STATE = ['unmapped', 'unviewable', 'viewable'];

// ':0', ':0.0', 'unix:1' -> {number, screen}; TCP displays are not supported.
function parseDisplay(display) {
    const m = /^(?:(unix)?)?:(\d+)(?:\.(\d+))?$/.exec(display || '');
    return m ? { number: Number(m[2]), screen: Number(m[3] || 0) } : null;
}

// Entries of an Xauthority file (family, address, number, name, data).
function readXauthority(file) {
    let buf;
    try {
        buf = fs.readFileSync(file);
    } catch (e) {
        return [];
    }
    const entries = [];
    let o = 0;
    const field = () => {
        const n = buf.readUInt16BE(o);
        o += 2;
        if (o + n > buf.length) {
            throw new RangeError('truncated');
        }
        const v = buf.subarray(o, o + n);
        o += n;
        return v;
    };
    try {
        while (o + 2 <= buf.length) {
            const family = buf.readUInt16BE(o);
            o += 2;
            const address = field().toString('latin1');
            const number = field().toString('latin1');
            const name = field().toString('latin1');
            const data = field();
            entries.push({ family, address, number, name, data });
        }
    } catch (e) {
        // a damaged file: use what was read
    }
    return entries;
}

// The MIT cookie for this machine's display NUMBER (family 256 = local, 65535 = any).
function pickAuth(entries, number, hostname = os.hostname()) {
    return entries.find((e) => e.name === 'MIT-MAGIC-COOKIE-1' &&
        (e.number === String(number) || e.number === '') &&
        (e.family === 0xffff || (e.family === 256 && e.address === hostname))) || null;
}

function setupRequest(auth) {
    const name = Buffer.from(auth ? auth.name : '', 'latin1');
    const data = auth ? auth.data : Buffer.alloc(0);
    const buf = Buffer.alloc(12 + name.length + pad(name.length) + data.length + pad(data.length));
    buf.write('l', 0, 'latin1'); // little-endian
    buf.writeUInt16LE(11, 2);
    buf.writeUInt16LE(0, 4);
    buf.writeUInt16LE(name.length, 6);
    buf.writeUInt16LE(data.length, 8);
    name.copy(buf, 12);
    data.copy(buf, 12 + name.length + pad(name.length));
    return buf;
}

class X11 {
    constructor(socket) {
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this.seq = 0;
        this.pending = new Map();
        this.errors = [];
        this.atoms = new Map();
        this.nextId = 0;
    }

    // Connect to DISPLAY (default $DISPLAY). Rejects when there is no usable X server.
    static connect(display = process.env.DISPLAY, opts = {}) {
        const d = parseDisplay(display);
        if (!d) {
            return Promise.reject(new Error('X11: no local display in DISPLAY=' + display));
        }
        const xauth = opts.xauthority || process.env.XAUTHORITY || path.join(os.homedir(), '.Xauthority');
        const auth = pickAuth(readXauthority(xauth), d.number);
        const paths = [path.join('/tmp/.X11-unix', 'X' + d.number), '\0/tmp/.X11-unix/X' + d.number];
        const timeout = opts.timeout || 3000;
        const tryPath = (i) => new Promise((resolve, reject) => {
            const socket = net.createConnection(paths[i]);
            const timer = setTimeout(() => { socket.destroy(); reject(new Error('X11: connect timed out')); }, timeout);
            socket.once('error', (err) => { clearTimeout(timer); reject(err); });
            socket.once('connect', () => {
                socket.removeAllListeners('error');
                const x = new X11(socket);
                x._setup(setupRequest(auth), timeout).then((v) => { clearTimeout(timer); resolve(v); }, (err) => {
                    clearTimeout(timer);
                    socket.destroy();
                    reject(err);
                });
            });
        });
        return tryPath(0).catch((err) => (process.platform === 'linux' ? tryPath(1) : Promise.reject(err)));
    }

    _setup(request, timeout) {
        return new Promise((resolve, reject) => {
            let buf = Buffer.alloc(0);
            const onData = (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                if (buf.length < 8) {
                    return;
                }
                const total = 8 + buf.readUInt16LE(6) * 4;
                if (buf.length < total) {
                    return;
                }
                this.socket.removeListener('data', onData);
                const status = buf[0];
                if (status !== 1) {
                    const reason = status === 0 ? buf.toString('latin1', 8, 8 + buf[1]) : 'authentication required';
                    return reject(new Error('X11: connection refused: ' + reason));
                }
                this.ridBase = buf.readUInt32LE(12);
                this.ridMask = buf.readUInt32LE(16);
                const vendorLen = buf.readUInt16LE(24);
                const formats = buf[29];
                const screen = 40 + vendorLen + pad(vendorLen) + 8 * formats;
                this.root = buf.readUInt32LE(screen);
                this.socket.on('data', (c) => this._data(c));
                this.socket.on('error', (err) => this._fail(err));
                this.socket.on('close', () => this._fail(new Error('X11: connection closed')));
                this._data(buf.subarray(total));
                resolve(this);
            };
            this.socket.on('data', onData);
            this.socket.write(request);
        });
    }

    _data(chunk) {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        while (this.buffer.length >= 32) {
            const kind = this.buffer[0];
            let size = 32;
            if (kind === 1 || (kind & 0x7f) === 35) { // reply, or a generic event
                size += this.buffer.readUInt32LE(4) * 4;
            }
            if (this.buffer.length < size) {
                return;
            }
            const msg = this.buffer.subarray(0, size);
            this.buffer = this.buffer.subarray(size);
            const seq = msg.readUInt16LE(2);
            if (kind === 0) {
                const err = new Error('X11: error ' + msg[1] + ' (request ' + msg[10] + ', value ' + msg.readUInt32LE(4) + ')');
                err.code = msg[1];
                const p = this.pending.get(seq);
                if (p) {
                    this.pending.delete(seq);
                    clearTimeout(p.timer);
                    p.reject(err);
                } else {
                    this.errors.push(err);
                }
            } else if (kind === 1) {
                const p = this.pending.get(seq);
                if (p) {
                    this.pending.delete(seq);
                    clearTimeout(p.timer);
                    p.resolve(Buffer.from(msg));
                }
            }
            // events are ignored
        }
    }

    _fail(err) {
        for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(err);
        }
        this.pending.clear();
    }

    // Send a request; with REPLY, resolve with the reply buffer.
    _send(buf, reply) {
        this.seq = (this.seq + 1) & 0xffff;
        const seq = this.seq;
        this.socket.write(buf);
        if (!reply) {
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(seq);
                reject(new Error('X11: no reply to request ' + buf[0]));
            }, 3000);
            this.pending.set(seq, { resolve, reject, timer });
        });
    }

    _simple(opcode, id, reply) {
        const buf = Buffer.alloc(8);
        buf[0] = opcode;
        buf.writeUInt16LE(2, 2);
        buf.writeUInt32LE(id, 4);
        return this._send(buf, reply);
    }

    // Wait until the server has handled everything sent; reject with an error any of
    // those requests caused.
    sync() {
        const buf = Buffer.alloc(4);
        buf[0] = 43; // GetInputFocus
        buf.writeUInt16LE(1, 2);
        return this._send(buf, true).then(() => {
            if (this.errors.length) {
                const err = this.errors[0];
                this.errors = [];
                throw err;
            }
        });
    }

    internAtom(name) {
        if (this.atoms.has(name)) {
            return Promise.resolve(this.atoms.get(name));
        }
        const n = Buffer.from(name, 'latin1');
        const buf = Buffer.alloc(8 + n.length + pad(n.length));
        buf[0] = 16;
        buf.writeUInt16LE(buf.length / 4, 2);
        buf.writeUInt16LE(n.length, 4);
        n.copy(buf, 8);
        return this._send(buf, true).then((r) => {
            const atom = r.readUInt32LE(8);
            this.atoms.set(name, atom);
            return atom;
        });
    }

    queryTree(win) {
        return this._simple(15, win, true).then((r) => {
            const n = r.readUInt16LE(16);
            const children = [];
            for (let i = 0; i < n; i++) {
                children.push(r.readUInt32LE(32 + 4 * i));
            }
            return { root: r.readUInt32LE(8), parent: r.readUInt32LE(12), children };
        });
    }

    // {format, type, value: Buffer}, or null when the window has no such property.
    getProperty(win, prop, type = 0) {
        const buf = Buffer.alloc(24);
        buf[0] = 20;
        buf.writeUInt16LE(6, 2);
        buf.writeUInt32LE(win, 4);
        buf.writeUInt32LE(prop, 8);
        buf.writeUInt32LE(type, 12);
        buf.writeUInt32LE(0, 16);
        buf.writeUInt32LE(0x4000, 20); // up to 64 KB
        return this._send(buf, true).then((r) => {
            const format = r[1];
            if (format === 0) {
                return null;
            }
            const len = r.readUInt32LE(16) * (format / 8);
            return { format, type: r.readUInt32LE(8), value: r.subarray(32, 32 + len) };
        });
    }

    getAttributes(win) {
        return this._simple(3, win, true).then((r) => ({ mapState: MAP_STATE[r[26]] || 'unknown', overrideRedirect: r[27] === 1 }));
    }

    getGeometry(win) {
        return this._simple(14, win, true).then((r) => ({
            x: r.readInt16LE(12), y: r.readInt16LE(14), width: r.readUInt16LE(16), height: r.readUInt16LE(18)
        }));
    }

    async pidOf(win) {
        const p = await this.getProperty(win, await this.internAtom('_NET_WM_PID'), ATOM.CARDINAL);
        return p && p.format === 32 && p.value.length >= 4 ? p.value.readUInt32LE(0) : null;
    }

    async titleOf(win) {
        const p = await this.getProperty(win, await this.internAtom('_NET_WM_NAME'));
        if (p && p.value.length) {
            return p.value.toString('utf8');
        }
        const q = await this.getProperty(win, ATOM.WM_NAME);
        return q ? q.value.toString('latin1') : '';
    }

    // Top-level windows owned by any of PIDS (looking one level down for window managers
    // that reparent), biggest visible first: [{id, pid, title, mapState, width, height}].
    async findWindows(pids, { mappedOnly = true } = {}) {
        const want = new Set(pids.map(Number));
        const found = [];
        const consider = async (win, depth) => {
            let pid = null;
            try {
                pid = await this.pidOf(win);
            } catch (e) {
                return; // the window went away
            }
            if (pid !== null && want.has(pid)) {
                const attrs = await this.getAttributes(win);
                if (!mappedOnly || attrs.mapState === 'viewable') {
                    const geo = await this.getGeometry(win);
                    found.push({ id: win, pid, title: await this.titleOf(win), mapState: attrs.mapState, width: geo.width, height: geo.height });
                }
            } else if (pid === null && depth === 0) {
                const { children } = await this.queryTree(win).catch(() => ({ children: [] }));
                for (const c of children) {
                    await consider(c, 1);
                }
            }
        };
        for (const win of (await this.queryTree(this.root)).children) {
            await consider(win, 0);
        }
        const rank = (w) => (w.mapState === 'viewable' ? 1e9 : 0) + w.width * w.height;
        return found.sort((a, b) => rank(b) - rank(a));
    }

    // --- used by the tests: make a window to look for ---

    createWindow(parent, x, y, width, height) {
        const id = this.ridBase | (++this.nextId & this.ridMask);
        const buf = Buffer.alloc(32);
        buf[0] = 1; // CreateWindow, depth CopyFromParent
        buf.writeUInt16LE(8, 2);
        buf.writeUInt32LE(id, 4);
        buf.writeUInt32LE(parent, 8);
        buf.writeInt16LE(x, 12);
        buf.writeInt16LE(y, 14);
        buf.writeUInt16LE(width, 16);
        buf.writeUInt16LE(height, 18);
        buf.writeUInt16LE(0, 20); // border
        buf.writeUInt16LE(1, 22); // InputOutput
        buf.writeUInt32LE(0, 24); // visual CopyFromParent
        buf.writeUInt32LE(0, 28); // no attributes
        return this._send(buf, false).then(() => id);
    }

    changeProperty(win, prop, type, format, data) {
        const units = data.length / (format / 8);
        const buf = Buffer.alloc(24 + data.length + pad(data.length));
        buf[0] = 18;
        buf[1] = 0; // Replace
        buf.writeUInt16LE(buf.length / 4, 2);
        buf.writeUInt32LE(win, 4);
        buf.writeUInt32LE(prop, 8);
        buf.writeUInt32LE(type, 12);
        buf[16] = format;
        buf.writeUInt32LE(units, 20);
        data.copy(buf, 24);
        return this._send(buf, false);
    }

    destroyWindow(win) {
        return this._simple(4, win, false);
    }

    close() {
        this.socket.end();
        this.socket.destroy();
    }
}

// PID and its ancestors up to init (Linux /proc): the window of a Chromium/NW.js app
// belongs to its browser process, while app code runs in a renderer below it.
function pidChain(pid = process.pid, readStat = (p) => fs.readFileSync('/proc/' + p + '/stat', 'utf8')) {
    const chain = [];
    let p = Number(pid);
    while (p > 1 && chain.length < 16) {
        chain.push(p);
        let stat;
        try {
            stat = readStat(p);
        } catch (e) {
            break;
        }
        // "pid (comm) state ppid ...": comm may contain spaces and parentheses
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        if (isNaN(ppid) || ppid <= 0 || ppid === p) {
            break;
        }
        p = ppid;
    }
    return chain;
}

// The visible window of the nearest process in PIDS (this process, then its parent...;
// the biggest if it has several), or null. Nearest first, so the window of a terminal
// that launched the app never wins over the app's own.
async function findAppWindow(pids = pidChain(), display = process.env.DISPLAY) {
    const x = await X11.connect(display);
    try {
        const wins = await x.findWindows(pids);
        const order = (w) => pids.indexOf(w.pid);
        wins.sort((a, b) => order(a) - order(b) || b.width * b.height - a.width * a.height);
        return wins[0] || null;
    } finally {
        x.close();
    }
}

module.exports = { X11, ATOM, parseDisplay, readXauthority, pickAuth, setupRequest, pidChain, findAppWindow };
