'use strict';

// Local HTTP fakes for the offline replay: a TGV boxoffice server that answers
// from the recorded fixtures, and a Telegram Bot API server that records what
// the bot sends. Both bind 127.0.0.1 on an ephemeral port.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures', 'recorded');

function loadFixtures() {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, `${name}.json`), 'utf8'));
  return {
    cinemamovies: read('cinemamovies'),
    withSessions: read('moviesession_get.with-sessions'),
    empty: read('moviesession_get.empty'),
    sellable: read('gettickets.sellable'),
    dead: read('gettickets.dead-session'),
    nearest: read('getnearestsessiondate')
  };
}

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        const reply = handler(req.url, body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); })
      });
    });
  });
}

// `state.tickets` is the gettickets response served for the recorded sellable
// session; tests swap it between cycles to simulate quota changing.
async function startFakeTgv(fx) {
  const state = { tickets: fx.sellable.response, requests: [] };
  const server = await serve((url, body) => {
    const endpoint = url.split('/').pop();
    state.requests.push({ endpoint, body });
    switch (endpoint) {
      case 'moviesession_getcinemamovies': return fx.cinemamovies.response;
      case 'moviesession_get':
        return body.movieid === fx.withSessions.request.movieid ? fx.withSessions.response : fx.empty.response;
      case 'moviesession_getnearestsessiondate': return fx.nearest.response;
      case 'moviesession_gettickets':
        return body.sessionid === fx.sellable.request.sessionid ? state.tickets : fx.dead.response;
      default: return { success: false, error: { code: 'FAKE-404', message: endpoint }, results: null };
    }
  });
  return { ...server, state };
}

async function startFakeTelegram() {
  const calls = [];
  const server = await serve((url, body) => {
    const m = url.match(/^\/bot([^/]*)\/(\w+)$/);
    calls.push({ token: m && m[1], method: m && m[2], body });
    return { ok: true, result: { message_id: calls.length } };
  });
  return { ...server, calls };
}

module.exports = { loadFixtures, startFakeTgv, startFakeTelegram };
