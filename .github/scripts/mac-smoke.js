#!/usr/bin/env node
// Smoke test for a launched macOS build.
//
// The app must already be running with --remote-debugging-port=<port>.
// Connects over the Chrome DevTools Protocol, accepts the first-run
// disclaimer, waits for the movie catalog to render, and saves a screenshot
// of the app window. Exits non-zero only if the app window never loads;
// an empty catalog is reported as a warning (it depends on outside APIs).
//
// Usage: node .github/scripts/mac-smoke.js <port> <screenshot.png> [catalogTimeoutSec]

'use strict';

const fs = require('fs');
const http = require('http');
const WebSocket = require('ws');

const port = Number(process.argv[2] || 9222);
const shotPath = process.argv[3] || 'smoke.png';
const catalogTimeout = Number(process.argv[4] || 150) * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(path) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, timeout: 5000 }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject)
      .on('timeout', function () {
        this.destroy(new Error('timeout'));
      });
  });
}

async function findAppPage(deadline) {
  let last = [];
  while (Date.now() < deadline) {
    try {
      last = await getJson('/json/list');
      const page = last.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (page && page.webSocketDebuggerUrl) {
        return page;
      }
    } catch (e) {
      // app not listening yet
    }
    await sleep(2000);
  }
  throw new Error('app page never appeared; targets: ' + JSON.stringify(last));
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
  let id = 0;
  const pending = new Map();
  ws.on('message', (data) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  });
  const ready = new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const msgId = ++id;
      pending.set(msgId, { resolve, reject });
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  return { ws, ready, send };
}

const PROBE = `(() => {
  const accept = document.querySelector('.btn-accept');
  const visible = (el) => !!el && el.offsetParent !== null;
  let clicked = false;
  if (visible(accept)) { accept.click(); clicked = true; }
  const note = document.querySelector('.notification, .notification_alert, .error');
  return {
    title: document.title,
    readyState: document.readyState,
    hasMainWindow: !!document.querySelector('#main-window, .main-window-region, #header'),
    disclaimerClicked: clicked,
    items: document.querySelectorAll('.items .cover').length,
    notice: note ? note.innerText.trim().slice(0, 200) : '',
    platform: (typeof process !== 'undefined') ? process.platform + '/' + process.arch : 'n/a',
    nw: (typeof process !== 'undefined' && process.versions) ? process.versions.nw : 'n/a'
  };
})()`;

(async () => {
  const start = Date.now();
  const page = await findAppPage(start + 120000);
  console.log('app page:', page.url);

  const { ws, ready, send } = cdp(page.webSocketDebuggerUrl);
  await ready;

  let state = {};
  const catalogDeadline = Date.now() + catalogTimeout;
  while (Date.now() < catalogDeadline) {
    const res = await send('Runtime.evaluate', { expression: PROBE, returnByValue: true });
    state = res.result.value || {};
    console.log(`[${Math.round((Date.now() - start) / 1000)}s]`, JSON.stringify(state));
    if (state.items > 0) {
      break;
    }
    await sleep(5000);
  }

  // let posters paint before the screenshot
  await sleep(state.items > 0 ? 8000 : 1000);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
  console.log('screenshot:', shotPath);
  ws.close();

  const summary = [
    `| Check | Result |`,
    `|---|---|`,
    `| App window loaded | ${state.readyState === 'complete' ? 'yes' : 'no'} (${state.title || 'no title'}) |`,
    `| Runtime | NW.js ${state.nw} on ${state.platform} |`,
    `| Movie catalog cards | ${state.items || 0} |`,
    `| Notice shown | ${state.notice || '-'} |`
  ].join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
  }

  if (state.readyState !== 'complete') {
    console.error('::error::app window did not finish loading');
    process.exit(1);
  }
  if (!(state.items > 0)) {
    console.log('::warning::app launched, but the movie catalog stayed empty');
  }
})().catch((e) => {
  console.error('::error::' + e.message);
  process.exit(1);
});
