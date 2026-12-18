'use strict';

// Repeatable offline end-to-end benchmark for tgv-monitor.
// Routes TGV + Telegram HTTPS calls to local fixture servers over real TLS
// sockets so axios, https.Agent connection pooling, JSON parsing, alerting,
// dashboard rendering, and atomic persistence all run end to end without
// touching the real network or the live subscriptions.json file.

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
process.env.TG_BOT_TOKEN = 'bench-fake-token';
process.env.TG_CHAT_ID = '100001';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const axios = require('axios');
const { DATA_FILE, DEFAULT_AREA_CATEGORY } = require('../src/config');

const SUB_COUNT = Number(process.env.BENCH_SUBS || 20);
const TGV_LATENCY_MS = Number(process.env.BENCH_TGV_MS || 150);
const TG_LATENCY_MS = Number(process.env.BENCH_TG_MS || 120);
const TAIL_LATENCY_MS = Number(process.env.BENCH_TAIL_MS || 1500);
const RUNS = Number(process.env.BENCH_RUNS || 5);

const SOLD_OUT_TEXT = "RM10 ticket with Maybank Mastercard debit card\nToday's Promotion Limit Reached";

function makeTempCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgv-bench-'));
  try {
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-subj', '/CN=127.0.0.1'
    ], { stdio: 'ignore' });
    return {
      dir,
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      dataFile: path.join(dir, 'subscriptions.json')
    };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

// Recorded-shape TGV ticket list (~12 ticket types, ~3KB JSON per response).
function buildTicketsPayload(promoOnSale) {
  const tickets = [
    {
      ticketTypeCode: '5785',
      description: 'Maybank Mastercard Single',
      descriptionAlt: 'PROMO:MBBMASTERRM10',
      longDescription: promoOnSale ? 'RM10 ticket with Maybank Mastercard debit card' : SOLD_OUT_TEXT,
      priceInCents: 1000,
      quantityAvailablePerOrder: 20
    },
    {
      ticketTypeCode: '5759',
      description: 'Maybank Visa Single',
      descriptionAlt: 'PROMO:MBBVISARM10',
      longDescription: SOLD_OUT_TEXT,
      priceInCents: 1000,
      quantityAvailablePerOrder: 20
    },
    {
      ticketTypeCode: '6336',
      description: 'Special Promo Ticket',
      descriptionAlt: 'PROMO:SPECIAL',
      longDescription: SOLD_OUT_TEXT,
      priceInCents: 1200,
      quantityAvailablePerOrder: 20
    }
  ];
  for (let i = 0; i < 9; i++) {
    tickets.push({
      ticketTypeCode: String(3900 + i),
      description: `Standard Ticket Type ${i + 1}`,
      descriptionAlt: `STD:${i + 1}`,
      longDescription: `Standard cinema admission tier ${i + 1} with normal seating privileges.`,
      priceInCents: 1800 + i * 200,
      quantityAvailablePerOrder: 20
    });
  }
  return { success: true, results: { tickets } };
}

function buildSubscriptions(count) {
  const subs = [];
  for (let i = 0; i < count; i++) {
    subs.push({
      sessionId: String(160000 + i),
      cinemaId: i % 4 === 0 ? 'MVK' : 'VIV',
      movieTitle: `Benchmark Movie ${(i % 5) + 1}`,
      showTime: `${String(10 + (i % 12)).padStart(2, '0')}:30`,
      areaCategory: DEFAULT_AREA_CATEGORY,
      targetCodes: ['5785', '5759', '6336'],
      targetDetails: {
        5785: { name: 'Maybank Mastercard Single', price: 10 },
        5759: { name: 'Maybank Visa Single', price: 10 },
        6336: { name: 'Special Promo Ticket', price: 12 }
      },
      alerted: false,
      alertedCodes: [],
      failCount: 0
    });
  }
  return subs;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); }
    });
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function main() {
  const tmp = makeTempCert();

  // Redirect DATA_FILE writes/renames to tmp.dataFile so real atomic disk I/O runs
  // without touching the repo's live subscriptions.json.
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  const mapPath = (p) => {
    if (typeof p === 'string' && p.startsWith(DATA_FILE)) {
      return tmp.dataFile + p.slice(DATA_FILE.length);
    }
    return p;
  };
  fs.writeFileSync = function (file, ...rest) {
    return origWrite.call(this, mapPath(file), ...rest);
  };
  fs.renameSync = function (from, to, ...rest) {
    return origRename.call(this, mapPath(from), mapPath(to), ...rest);
  };

  // Silence expected [Probe] strike log noise during benchmark runs.
  const origConsoleError = console.error;
  console.error = () => {};

  const origPost = axios.post.bind(axios);
  let tgvServer = null;
  let tgServer = null;
  let results;

  try {
    const stats = {
    tgvRequests: 0,
    tgRequests: 0,
    tgvConnections: 0,
    tgConnections: 0,
    tgvInFlight: 0,
    tgvMaxInFlight: 0,
    alertSessions: new Set(['160002', '160009', '160017']),
    deadSessions: new Set(['160015']),
    slowSession: null,
    roundStartMs: 0,
    firstAlertMs: null
  };

  const resetStats = () => {
    stats.tgvRequests = 0;
    stats.tgRequests = 0;
    stats.tgvConnections = 0;
    stats.tgConnections = 0;
    stats.tgvInFlight = 0;
    stats.tgvMaxInFlight = 0;
    stats.firstAlertMs = null;
  };

  // Catalogue fixture: 17 movies, 4 advance-selling (no sessions today).
  const CATALOGUE_IDS = Array.from({ length: 17 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
  const ADVANCE_SET = new Set(CATALOGUE_IDS.slice(13));
  const ADVANCE_DATE = '2026-12-25';

  tgvServer = https.createServer({ key: tmp.key, cert: tmp.cert }, async (req, res) => {
    const body = await readJsonBody(req);
    stats.tgvRequests++;
    stats.tgvInFlight++;
    if (stats.tgvInFlight > stats.tgvMaxInFlight) stats.tgvMaxInFlight = stats.tgvInFlight;

    const sessionId = String(body.sessionid || '');
    const delay = (stats.slowSession && sessionId === stats.slowSession) ? TAIL_LATENCY_MS : TGV_LATENCY_MS;

    let responseBody;
    if (req.url.endsWith('/moviesession_gettickets')) {
      if (stats.deadSessions.has(sessionId)) {
        responseBody = { success: false, error: { code: 'EX-V', message: 'Error Getting Tickets' }, results: false };
      } else {
        responseBody = buildTicketsPayload(stats.alertSessions.has(sessionId));
      }
    } else if (req.url.endsWith('/moviesession_getcinemamovies')) {
      responseBody = { success: true, results: { movieidlist: CATALOGUE_IDS } };
    } else if (req.url.endsWith('/moviesession_getnearestsessiondate')) {
      responseBody = { success: true, results: { sessionfound: true, showtimemy: `${ADVANCE_DATE}T18:30:00` } };
    } else if (req.url.endsWith('/moviesession_get')) {
      const idx = CATALOGUE_IDS.indexOf(body.movieid);
      const isAdvance = ADVANCE_SET.has(body.movieid);
      if (isAdvance && body.businessdate !== ADVANCE_DATE) {
        responseBody = { success: true, results: { movies: null } };
      } else {
        const name = idx === 16 ? 'Spider-Man: Brand New Day' : `Cinema Feature ${idx + 1}`;
        const itemkey = idx === 16 ? 'spider-man-brand-new-day' : `cinema-feature-${idx + 1}`;
        responseBody = {
          success: true,
          results: {
            movies: [{ recid: body.movieid, name, itemkey }],
            businessday: {
              cinemas: [{
                movies: [{
                  experiences: [{
                    sessions: [
                      { sessionid: 170001 + idx, screenname: 'Hall 1', showtimemy: `${body.businessdate}T14:30:00` },
                      { sessionid: 170101 + idx, screenname: 'IMAX', showtimemy: `${body.businessdate}T20:15:00` }
                    ]
                  }]
                }]
              }]
            }
          }
        };
      }
    } else {
      responseBody = { success: true, results: {} };
    }

    setTimeout(() => {
      stats.tgvInFlight--;
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
      res.end(JSON.stringify(responseBody));
    }, delay);
  });
  tgvServer.keepAliveTimeout = 60000;
  tgvServer.on('secureConnection', () => { stats.tgvConnections++; });

  tgServer = https.createServer({ key: tmp.key, cert: tmp.cert }, async (req, res) => {
    const body = await readJsonBody(req);
    stats.tgRequests++;
    setTimeout(() => {
      if (stats.firstAlertMs === null && String(body.text || '').includes('放票通知')) {
        stats.firstAlertMs = performance.now() - stats.roundStartMs;
      }
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
      res.end(JSON.stringify({ ok: true, result: { message_id: stats.tgRequests } }));
    }, TG_LATENCY_MS);
  });
  tgServer.keepAliveTimeout = 60000;
  tgServer.on('secureConnection', () => { stats.tgConnections++; });

  await Promise.all([
    new Promise((r) => tgvServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => tgServer.listen(0, '127.0.0.1', r))
  ]);

  const tgvBase = `https://127.0.0.1:${tgvServer.address().port}`;
  const tgBase = `https://127.0.0.1:${tgServer.address().port}`;

  // Rewrite host only; keep real axios transport, headers, timeout, and httpsAgent.
  axios.post = (url, data, config) => {
    if (url.startsWith('https://api.tgv.com.my')) {
      return origPost(url.replace('https://api.tgv.com.my', tgvBase), data, config);
    }
    if (url.startsWith('https://api.telegram.org')) {
      return origPost(url.replace('https://api.telegram.org', tgBase), data, config);
    }
    throw new Error(`Unexpected outbound URL in offline benchmark: ${url}`);
  };

  const store = require('../src/store');
  const { runProbeCycle } = require('../src/probe');
  const { sendRealtimeDashboard } = require('../src/views');
  const { fetchMovieByItemKey, fetchMovieSessions, movieMetaCache } = require('../src/tgv-api');

  results = {};

  // --- Scenario 1: Full monitoring round (runProbeCycle) ---
  {
    stats.slowSession = null;
    // Warmup run
    store.setSubscriptions(buildSubscriptions(SUB_COUNT));
    await runProbeCycle();

    const times = [];
    let lastMeta = null;
    for (let r = 0; r < RUNS; r++) {
      resetStats();
      store.setSubscriptions(buildSubscriptions(SUB_COUNT));
      stats.roundStartMs = performance.now();
      await runProbeCycle();
      times.push(performance.now() - stats.roundStartMs);
      lastMeta = {
        tgvRequests: stats.tgvRequests,
        tgRequests: stats.tgRequests,
        tgvNewTls: stats.tgvConnections,
        tgNewTls: stats.tgConnections,
        peakConcurrency: stats.tgvMaxInFlight,
        firstAlertMs: Number((stats.firstAlertMs || 0).toFixed(1))
      };
    }
    results.probe_round = {
      subs: SUB_COUNT,
      medianMs: Number(median(times).toFixed(1)),
      minMs: Number(Math.min(...times).toFixed(1)),
      maxMs: Number(Math.max(...times).toFixed(1)),
      ...lastMeta
    };
  }

  // --- Scenario 2: Monitoring round with 1 slow tail session ---
  {
    stats.slowSession = '160018';
    const times = [];
    const firstAlerts = [];
    for (let r = 0; r < 3; r++) {
      resetStats();
      store.setSubscriptions(buildSubscriptions(SUB_COUNT));
      stats.roundStartMs = performance.now();
      await runProbeCycle();
      times.push(performance.now() - stats.roundStartMs);
      firstAlerts.push(stats.firstAlertMs || 0);
    }
    stats.slowSession = null;
    results.probe_tail_latency = {
      subs: SUB_COUNT,
      tailMs: TAIL_LATENCY_MS,
      medianMs: Number(median(times).toFixed(1)),
      firstAlertMedianMs: Number(median(firstAlerts).toFixed(1)),
      tgvRequests: stats.tgvRequests,
      peakConcurrency: stats.tgvMaxInFlight
    };
  }

  // --- Scenario 3: Dashboard scrape round (sendRealtimeDashboard) ---
  {
    const times = [];
    let lastMeta = null;
    for (let r = 0; r < RUNS; r++) {
      resetStats();
      store.setSubscriptions(buildSubscriptions(SUB_COUNT));
      const t0 = performance.now();
      await sendRealtimeDashboard();
      times.push(performance.now() - t0);
      lastMeta = {
        tgvRequests: stats.tgvRequests,
        tgRequests: stats.tgRequests,
        tgvNewTls: stats.tgvConnections,
        peakConcurrency: stats.tgvMaxInFlight
      };
    }
    results.dashboard_round = {
      subs: SUB_COUNT,
      medianMs: Number(median(times).toFixed(1)),
      minMs: Number(Math.min(...times).toFixed(1)),
      maxMs: Number(Math.max(...times).toFixed(1)),
      ...lastMeta
    };
  }

  // --- Scenario 4: Catalogue lookup + session listing (cold + warm) ---
  {
    movieMetaCache.clear();
    resetStats();
    const tCold = performance.now();
    const coldHit = await fetchMovieByItemKey('spider-man-brand-new-day', 'VIV');
    await fetchMovieSessions(coldHit.movieId, 'VIV', coldHit.nearestDate);
    const coldMs = performance.now() - tCold;
    const coldReqs = stats.tgvRequests;

    resetStats();
    const tWarm = performance.now();
    const warmHit = await fetchMovieByItemKey('spider-man-brand-new-day', 'VIV');
    await fetchMovieSessions(warmHit.movieId, 'VIV', warmHit.nearestDate);
    const warmMs = performance.now() - tWarm;
    const warmReqs = stats.tgvRequests;

    results.catalogue_lookup = {
      movies: CATALOGUE_IDS.length,
      advanceSelling: ADVANCE_SET.size,
      coldMs: Number(coldMs.toFixed(1)),
      coldRequests: coldReqs,
      warmMs: Number(warmMs.toFixed(1)),
      warmRequests: warmReqs
    };
  }

  } finally {
    axios.post = origPost;
    console.error = origConsoleError;
    fs.writeFileSync = origWrite;
    fs.renameSync = origRename;

    const closers = [];
    for (const srv of [tgvServer, tgServer]) {
      if (srv && srv.listening) {
        srv.closeAllConnections();
        closers.push(new Promise((r) => srv.close(r)));
      }
    }
    await Promise.all(closers);
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }

  console.log(JSON.stringify({
    config: { subs: SUB_COUNT, tgvLatencyMs: TGV_LATENCY_MS, tgLatencyMs: TG_LATENCY_MS, tailLatencyMs: TAIL_LATENCY_MS, runs: RUNS },
    results
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
