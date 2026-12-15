'use strict';

// A client for mpv's JSON IPC (--input-ipc-server): newline-delimited JSON over a Unix
// socket (Linux, macOS) or a named pipe (Windows). Plain Node, so it is testable outside
// NW.js. See https://mpv.io/manual/stable/#json-ipc

const net = require('net');
const fs = require('fs');
const EventEmitter = require('events');

class MpvIpc extends EventEmitter {
    constructor() {
        super();
        this.socket = null;
        this.buffer = '';
        this.nextId = 1;
        this.pending = new Map();
        this.observed = new Map(); // observe id -> property name
        this.closed = false;
    }

    // Connect to the socket mpv creates, retrying while mpv starts up.
    connect(socketPath, timeoutMs = 10000) {
        const deadline = Date.now() + timeoutMs;
        return new Promise((resolve, reject) => {
            let attempt;
            const retry = (err) => {
                if (this.closed) {
                    return reject(new Error('mpv IPC: closed while connecting'));
                }
                if (Date.now() > deadline) {
                    return reject(new Error('mpv IPC: could not connect to ' + socketPath + ' (' + err.message + ')'));
                }
                setTimeout(attempt, 100);
            };
            attempt = () => {
                const isPipe = process.platform === 'win32';
                if (!isPipe && !fs.existsSync(socketPath)) {
                    return retry(new Error('socket not there yet'));
                }
                const socket = net.createConnection(socketPath);
                socket.once('connect', () => {
                    socket.removeAllListeners('error');
                    this._attach(socket);
                    resolve(this);
                });
                socket.once('error', (err) => {
                    socket.destroy();
                    retry(err);
                });
            };
            attempt();
        });
    }

    _attach(socket) {
        this.socket = socket;
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
            this.buffer += chunk;
            let nl;
            while ((nl = this.buffer.indexOf('\n')) >= 0) {
                const line = this.buffer.slice(0, nl).trim();
                this.buffer = this.buffer.slice(nl + 1);
                if (line) {
                    this._message(line);
                }
            }
        });
        socket.on('error', (err) => this.emit('error', err));
        socket.on('close', () => {
            this.closed = true;
            for (const { reject, timer } of this.pending.values()) {
                clearTimeout(timer);
                reject(new Error('mpv IPC: connection closed'));
            }
            this.pending.clear();
            this.emit('close');
        });
    }

    _message(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch (e) {
            return; // mpv only sends JSON; ignore anything else
        }
        if (msg.request_id !== undefined && this.pending.has(msg.request_id)) {
            const { resolve, reject, timer } = this.pending.get(msg.request_id);
            this.pending.delete(msg.request_id);
            clearTimeout(timer);
            if (msg.error === 'success') {
                resolve(msg.data);
            } else {
                reject(new Error('mpv: ' + msg.error));
            }
            return;
        }
        if (msg.event) {
            if (msg.event === 'property-change' && this.observed.has(msg.id)) {
                this.emit('property', msg.name, msg.data);
            }
            this.emit('event', msg);
            this.emit(msg.event, msg);
        }
    }

    // Send a command (an array, as in mpv's input.conf) and get its result.
    command(args, timeoutMs = 5000) {
        if (!this.socket || this.closed) {
            return Promise.reject(new Error('mpv IPC: not connected'));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('mpv IPC: no answer to ' + args[0]));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.socket.write(JSON.stringify({ command: args, request_id: id }) + '\n');
        });
    }

    get(name) {
        return this.command(['get_property', name]);
    }

    set(name, value) {
        return this.command(['set_property', name, value]);
    }

    observe(name) {
        const id = this.nextId++;
        this.observed.set(id, name);
        return this.command(['observe_property', id, name]);
    }

    close() {
        this.closed = true;
        if (this.socket) {
            this.socket.destroy();
        }
    }
}

module.exports = MpvIpc;
