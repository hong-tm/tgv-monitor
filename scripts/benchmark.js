'use strict';

// Deterministic offline benchmark for tgv-monitor.
// Exercises the real src/probe.js, src/tgv-api.js, src/views.js, src/store.js,
// src/payload.js, src/input-classifier.js, and src/util.js code paths over
// local mock HTTPS servers using real TLS, real zlib compression, and axios's
// real HTTP/TLS transport (no network mocks that bypass axios or TLS).
//
// Safety invariants:
// - Never contacts api.tgv.com.my or api.telegram.org (fail-closed interceptor).
// - Never loads real credentials or mutates the repo's subscriptions.json
//   (overrides DATA_FILE into an ephemeral os.tmpdir() directory before store load).

const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const https = require('https');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

// --- CLI parsing ------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    latencyMs: 15,
    idleMs: 5500,
    iterations: 5,
    warmup: 2,
    storeIterations: 50,
    parseOps: 10000,
    formatOps: 2000,
    json: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--latency-ms') {
      opts.latencyMs = Number(argv[++i]);
    } else if (arg === '--idle-ms') {
      opts.idleMs = Number(argv[++i]);
    } else if (arg === '--iterations') {
      opts.iterations = Number(argv[++i]);
    } else if (arg === '--warmup') {
      opts.warmup = Number(argv[++i]);
    } else if (arg === '--store-iterations') {
      opts.storeIterations = Number(argv[++i]);
    } else if (arg === '--parse-ops') {
      opts.parseOps = Number(argv[++i]);
    } else if (arg === '--format-ops') {
      opts.formatOps = Number(argv[++i]);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  for (const [name, val, min] of [
    ['--latency-ms', opts.latencyMs, 0],
    ['--idle-ms', opts.idleMs, 0],
    ['--iterations', opts.iterations, 1],
    ['--warmup', opts.warmup, 0],
    ['--store-iterations', opts.storeIterations, 1],
    ['--parse-ops', opts.parseOps, 1],
    ['--format-ops', opts.formatOps, 1]
  ]) {
    if (!Number.isFinite(val) || val < min) {
      throw new Error(`Invalid value for ${name}: ${val}`);
    }
  }

  return opts;
}

function printHelp() {
  console.log([
    'Usage: node scripts/benchmark.js [options]',
    '',
    'Options:',
    '  --latency-ms <n>        Simulated upstream RTT per request in ms (default: 15)',
    '  --idle-ms <n>           Idle gap in ms for post-idle keep-alive probe (default: 5500; 0 skips)',
    '  --iterations <n>        Measured iterations for network scenarios (default: 5)',
    '  --warmup <n>            Warmup iterations before measurement (default: 2)',
    '  --store-iterations <n>  Measured iterations for store persistence (default: 50)',
    '  --parse-ops <n>         Operations per iteration for hot-path parsing (default: 10000)',
    '  --format-ops <n>        Operations per iteration for KL date/HTML formatting (default: 2000)',
    '  --json                  Output structured JSON instead of Markdown tables',
    '  -h, --help              Show this help'
  ].join('\n'));
}

// --- Ephemeral TLS certificate ----------------------------------------------

function generateEphemeralCert(tmpDir) {
  const keyPath = path.join(tmpDir, 'bench-key.pem');
  const certPath = path.join(tmpDir, 'bench-cert.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509',
      '-newkey', 'ec',
      '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', '1',
      '-nodes',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'
    ],
    { stdio: 'pipe' }
  );
  return {
    key: fs.readFileSync(keyPath, 'utf8'),
    cert: fs.readFileSync(certPath, 'utf8')
  };
}

// --- Realistic TGV & Telegram fixtures --------------------------------------

function buildTicketList() {
  const limitText =
    "Valid for eligible MovieClub and bank card promotions on selected halls and sessions. " +
    "Daily quota resets at 00:00 MYT. Today's Promotion Limit Reached. Terms and conditions apply.";
  const standardText =
    'Standard admission ticket valid for the selected cinema hall, seat category, and showtime. ' +
    'Non-refundable and non-exchangeable once payment is confirmed.';

  const defs = [
    ['5785', 'PROMO - MovieClub RM10 Weekday', 'PROMO MOVIECLUB', 1000, '0000000009', limitText],
    ['5759', 'PROMO - Maybank Cards RM12 Special', 'PROMO MAYBANK', 1200, '0000000009', limitText],
    ['6336', 'PROMO - GrabPay RM10 Flash Deal', 'GRABPAY SPECIAL', 1000, '0000000009', limitText],
    ['5812', 'PROMO - CIMB Visa Signature Deal', 'PROMO CIMB', 1300, '0000000009', limitText],
    ['5820', 'PROMO - Public Bank Weekend Offer', 'PROMO PBB', 1400, '0000000009', limitText],
    ['5901', 'PROMO - IMAX MovieClub Launch', 'PROMO IMAX', 2200, '0000000027', limitText],
    ['1001', 'Standard Adult (Deluxe)', 'STANDARD ADULT', 2400, '0000000009', standardText],
    ['1002', 'MovieClub Member Adult', 'MOVIECLUB ADULT', 2100, '0000000009', standardText],
    ['1003', 'Student Concession (Valid ID)', 'STUDENT', 1600, '0000000009', standardText],
    ['1004', 'Senior Citizen (55 & Above)', 'SENIOR', 1400, '0000000009', standardText],
    ['1005', 'Child (Under 12 Years Old)', 'CHILD', 1300, '0000000009', standardText],
    ['1006', 'Twin Seat Deluxe Pair', 'TWIN DELUXE', 4600, '0000000009', standardText],
    ['1007', 'Family Friendly Hall Adult', 'FAMILY ADULT', 2200, '0000000009', standardText],
    ['1008', 'Classic Combo + Adult Ticket', 'COMBO ADULT', 3600, '0000000009', standardText],
    ['2001', 'IMAX 2D Adult Standard', 'IMAX ADULT', 3400, '0000000027', standardText],
    ['2002', 'IMAX 2D MovieClub Member', 'IMAX MOVIECLUB', 3100, '0000000027', standardText],
    ['3001', 'Beanie Twin Pod (2 Pax)', 'BEANIE TWIN', 5800, '0000000005', standardText],
    ['3002', 'Beanie MovieClub Pod (2 Pax)', 'BEANIE MOVIECLUB', 5200, '0000000005', standardText]
  ];

  return defs.map(([code, description, descriptionAlt, priceInCents, areaCategoryCode, longDescription], idx) => ({
    ticketTypeCode: code,
    description,
    descriptionAlt,
    longDescription,
    priceInCents,
    quantityAvailablePerOrder: 20,
    areaCategoryCode,
    isPackageTicket: code === '1008',
    hopk: `HO0000${code}`,
    priceGroupCode: '0001',
    displaySequence: idx + 1,
    taxInCents: Math.round(priceInCents * 0.06),
    loyaltyPointsRequired: 0,
    isThirdPartyMemberTicket: false
  }));
}

function buildMovieCatalogue(todayDate) {
  const titles = [
    ['Neon Horizon', 'neon-horizon'],
    ['The Last Archivist', 'the-last-archivist'],
    ['Midnight Express KL', 'midnight-express-kl'],
    ['Crimson Tide Returns', 'crimson-tide-returns'],
    ['Starlight Symphony', 'starlight-symphony'],
    ['Shadow Protocol', 'shadow-protocol'],
    ['Velvet Storm', 'velvet-storm'],
    ['Echoes of Penang', 'echoes-of-penang'],
    ['Quantum Drift', 'quantum-drift'],
    ['Spider-Man: Brand New Day', 'spider-man-brand-new-day'],
    ['Solaris Awakened', 'solaris-awakened'],
    ['Iron Lotus', 'iron-lotus'],
    ['Oceanic Voyagers', 'oceanic-voyagers'],
    ['Paper Lanterns', 'paper-lanterns'],
    ['Glass Citadel', 'glass-citadel'],
    ['Dune: Messiah', 'dune-messiah'],
    ['Avatar: Fire and Ash', 'avatar-fire-and-ash'],
    ['The Odyssey', 'the-odyssey']
  ];

  const futureDate = '2026-12-30';
  const showTimes = ['11:15:00', '13:45:00', '16:20:00', '18:50:00', '21:10:00', '23:30:00'];

  const movies = titles.map(([name, itemkey], i) => {
    const id = `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    const advanceOnly = i >= 15;
    const playDate = advanceOnly ? futureDate : todayDate;

    const sessions = showTimes.map((t, sIdx) => ({
      sessionid: 160000 + i * 10 + sIdx + 1,
      screenname: sIdx >= 4 ? 'IMAX Hall 1' : `Deluxe Hall ${(sIdx % 4) + 1}`,
      showtimemy: `${playDate}T${t}`,
      showtimeutc: `${playDate}T${t}Z`,
      seatsavailable: 96 - sIdx * 7,
      allowticketsales: true,
      attributes: [
        { code: 'ATMOS', description: 'Dolby Atmos Sound Experience' },
        { code: 'ENG', description: 'English Audio with Malay & Chinese Subtitles' }
      ],
      areacategories: [
        { code: '0000000009', description: 'Deluxe', seatsavailable: 72 },
        { code: '0000000027', description: 'IMAX', seatsavailable: 24 }
      ]
    }));

    const movieRecord = {
      recid: id,
      name,
      itemkey,
      rating: 'P12',
      duration: 132 + (i % 5) * 9,
      synopsis:
        `${name} follows an ensemble cast across Kuala Lumpur and beyond in a high-stakes cinematic ` +
        'journey filmed in large format for IMAX and Deluxe auditoriums across TGV Cinemas Malaysia.',
      posterurl: `https://cdn.tgv.com.my/media/posters/${itemkey}-poster-large.jpg`,
      trailerurl: `https://cdn.tgv.com.my/media/trailers/${itemkey}.mp4`,
      genres: ['Action', 'Adventure', 'Sci-Fi'],
      cast: ['Lead Actor A', 'Lead Actor B', 'Supporting Cast C', 'Supporting Cast D'],
      director: 'Director Name'
    };

    const fullSessionPayload = {
      success: true,
      error: null,
      results: {
        movies: [movieRecord],
        businessday: {
          businessdate: playDate,
          cinemas: [
            {
              cinemaid: 'VIV',
              cinemaname: 'TGV Pavilion Bukit Jalil',
              movies: [
                {
                  movieid: id,
                  experiences: [
                    { experiencecode: 'DELUXE', experiencename: 'Deluxe', sessions: sessions.slice(0, 4) },
                    { experiencecode: 'IMAX', experiencename: 'IMAX with Laser', sessions: sessions.slice(4) }
                  ]
                }
              ]
            }
          ]
        }
      }
    };

    return { id, name, itemkey, advanceOnly, playDate, fullSessionPayload };
  });

  return { movies, futureDate };
}

function precompressJson(obj) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  return {
    rawBytes: raw.length,
    identity: raw,
    gzip: zlib.gzipSync(raw, { level: 6 }),
    br: zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
    }),
    deflate: zlib.deflateSync(raw, { level: 6 })
  };
}

// Honors gzip, br, and deflate; prefers gzip when offered to match live
// api.tgv.com.my (which serves gzip to axios's default Accept-Encoding).
function negotiateEncoding(acceptEncodingHeader) {
  const header = String(acceptEncodingHeader || '').toLowerCase();
  if (!header) return 'identity';
  const entries = new Map();
  for (const part of header.split(',')) {
    const [rawEnc, ...params] = part.trim().split(';');
    const enc = rawEnc.trim();
    if (!enc) continue;
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q\s*=\s*([0-9.]+)$/);
      if (m) q = Number(m[1]);
    }
    entries.set(enc, q);
  }
  for (const candidate of ['gzip', 'br', 'deflate']) {
    const q = entries.get(candidate);
    if (q !== undefined && q > 0) return candidate;
  }
  return 'identity';
}

// --- Local HTTPS mock server with raw socket byte & connection accounting ---

function createInstrumentedHttpsServer({ key, cert, latencyMs, handler }) {
  let totalConnections = 0;
  let totalRequests = 0;
  let closedBytesRead = 0;
  let closedBytesWritten = 0;
  const activeSockets = new Set();
  const negotiatedEncodings = new Set();

  const server = https.createServer({ key, cert }, (req, res) => {
    totalRequests += 1;
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let parsedBody = {};
      if (bodyStr) {
        try {
          parsedBody = JSON.parse(bodyStr);
        } catch (e) {
          parsedBody = {};
        }
      }

      const precompressed = handler(req.url, parsedBody);
      const enc = negotiateEncoding(req.headers['accept-encoding']);
      negotiatedEncodings.add(enc);
      const payload = precompressed[enc];

      const send = () => {
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(payload.length)
        };
        if (enc !== 'identity') headers['content-encoding'] = enc;
        res.writeHead(200, headers);
        res.end(payload);
      };

      if (latencyMs > 0) {
        setTimeout(send, latencyMs);
      } else {
        send();
      }
    });
  });

  // Keep server-side idle sockets open past Node globalAgent's 5s timeout so
  // the post-idle benchmark isolates client-side keep-alive behavior.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;

  server.on('connection', (socket) => {
    totalConnections += 1;
    activeSockets.add(socket);
    socket.on('close', () => {
      if (activeSockets.delete(socket)) {
        closedBytesRead += socket.bytesRead;
        closedBytesWritten += socket.bytesWritten;
      }
    });
  });

  function snapshot() {
    let bytesRead = closedBytesRead;
    let bytesWritten = closedBytesWritten;
    for (const sock of activeSockets) {
      bytesRead += sock.bytesRead;
      bytesWritten += sock.bytesWritten;
    }
    return {
      connections: totalConnections,
      requests: totalRequests,
      outboundBytes: bytesRead,   // client -> server
      inboundBytes: bytesWritten  // server -> client
    };
  }

  async function waitIdleSocketsClosed(timeoutMs = 200) {
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
    const deadline = Date.now() + timeoutMs;
    while (activeSockets.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2));
    }
  }

  return {
    server,
    snapshot,
    waitIdleSocketsClosed,
    getEncodings: () => [...negotiatedEncodings]
  };
}

// --- Statistics & formatting helpers ----------------------------------------

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function percentile(values, q) {
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function round(val, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function fmtInt(n) {
  return Math.round(n).toLocaleString('en-US');
}

function fmtNum(n, digits = 2) {
  return round(n, digits).toFixed(digits);
}

function resolveFullUrl(baseURL, url) {
  if (!baseURL || /^https?:\/\//i.test(url || '')) return String(url || '');
  if (!url) return baseURL;
  return `${baseURL.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
}

function makeSubscriptions(count, areaCategory) {
  const subs = [];
  for (let i = 0; i < count; i++) {
    subs.push({
      sessionId: String(160001 + i),
      cinemaId: 'VIV',
      movieTitle: `Benchmark Movie ${i + 1}`,
      showTime: `${String(11 + (i % 12)).padStart(2, '0')}:${i % 2 === 0 ? '15' : '45'}`,
      areaCategory,
      targetCodes: ['5785', '5759', '6336'],
      targetDetails: {
        5785: { name: 'PROMO - MovieClub RM10 Weekday', price: 10 },
        5759: { name: 'PROMO - Maybank Cards RM12 Special', price: 12 },
        6336: { name: 'PROMO - GrabPay RM10 Flash Deal', price: 10 }
      },
      alerted: false,
      alertedCodes: [],
      failCount: 0
    });
  }
  return subs;
}

// --- Main benchmark runner --------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgv-monitor-bench-'));
  const cleanupTmp = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (e) {
      // ignore best-effort cleanup
    }
  };

  let tgvMock = null;
  let tgMock = null;
  const trackedAgents = new Set([https.globalAgent]);

  try {
    // Isolate credentials and DATA_FILE before loading any src/ module.
    process.env.TG_BOT_TOKEN = 'benchmark-offline-token';
    process.env.TG_CHAT_ID = '999999999';
    process.env.TGV_ENV_FILE = path.join(tmpDir, 'nonexistent-env');

    const { key, cert } = generateEphemeralCert(tmpDir);
    const hasDefaultCaSetter = typeof tls.setDefaultCACertificates === 'function';
    if (hasDefaultCaSetter) {
      tls.setDefaultCACertificates([cert]);
    } else if (https.globalAgent.options) {
      https.globalAgent.options.ca = cert;
    }

    // Require config and override DATA_FILE BEFORE src/store.js loads.
    const config = require('../src/config');
    const tmpDataFile = path.join(tmpDir, 'subscriptions.json');
    config.DATA_FILE = tmpDataFile;

    // Build fixtures using today's real KL business date.
    const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' });
    const ticketsFixture = precompressJson({
      success: true,
      error: null,
      results: { tickets: buildTicketList() }
    });
    const { movies, futureDate } = buildMovieCatalogue(todayDate);
    const cinemaMoviesFixture = precompressJson({
      success: true,
      error: null,
      results: { movieidlist: movies.map((m) => m.id) }
    });
    const emptyMovieFixture = precompressJson({
      success: true,
      error: null,
      results: { movies: null }
    });
    const nearestDateFixture = precompressJson({
      success: true,
      error: null,
      results: { sessionfound: true, showtimemy: `${futureDate}T16:00:00` }
    });
    const movieSessionFixtures = new Map(
      movies.map((m) => [m.id, { movie: m, payload: precompressJson(m.fullSessionPayload) }])
    );
    const tgOkFixture = precompressJson({
      ok: true,
      result: { message_id: 1001, chat: { id: 999999999 }, date: 1798197000 }
    });

    tgvMock = createInstrumentedHttpsServer({
      key,
      cert,
      latencyMs: opts.latencyMs,
      handler: (reqUrl, body) => {
        if (reqUrl.endsWith('/moviesession_gettickets')) return ticketsFixture;
        if (reqUrl.endsWith('/moviesession_getcinemamovies')) return cinemaMoviesFixture;
        if (reqUrl.endsWith('/moviesession_getnearestsessiondate')) return nearestDateFixture;
        if (reqUrl.endsWith('/moviesession_get')) {
          const entry = movieSessionFixtures.get(body.movieid);
          if (!entry) return emptyMovieFixture;
          if (entry.movie.advanceOnly && body.businessdate !== entry.movie.playDate) {
            return emptyMovieFixture;
          }
          return entry.payload;
        }
        throw new Error(`Unexpected TGV mock route: ${reqUrl}`);
      }
    });

    tgMock = createInstrumentedHttpsServer({
      key,
      cert,
      latencyMs: opts.latencyMs,
      handler: () => tgOkFixture
    });

    await Promise.all([
      new Promise((resolve) => tgvMock.server.listen(0, '127.0.0.1', resolve)),
      new Promise((resolve) => tgMock.server.listen(0, '127.0.0.1', resolve))
    ]);

    const tgvPort = tgvMock.server.address().port;
    const tgPort = tgMock.server.address().port;

    // Route api.tgv.com.my and api.telegram.org to the local HTTPS servers while
    // preserving config.headers, config.httpsAgent, config.timeout, and axios's
    // real HTTP/TLS + decompression stack. Fail closed on any other host.
    const axios = require('axios');
    const routeRequest = (reqConfig) => {
      const full = resolveFullUrl(reqConfig.baseURL, reqConfig.url);
      const u = new URL(full);
      if (u.hostname === 'api.tgv.com.my') {
        u.protocol = 'https:';
        u.hostname = '127.0.0.1';
        u.port = String(tgvPort);
      } else if (u.hostname === 'api.telegram.org') {
        u.protocol = 'https:';
        u.hostname = '127.0.0.1';
        u.port = String(tgPort);
      } else if (u.hostname !== '127.0.0.1') {
        throw new Error(`Benchmark blocked outbound request to unexpected host: ${u.hostname}`);
      }
      reqConfig.baseURL = undefined;
      reqConfig.url = u.toString();
      if (reqConfig.httpsAgent) {
        trackedAgents.add(reqConfig.httpsAgent);
        if (!hasDefaultCaSetter && reqConfig.httpsAgent.options && !reqConfig.httpsAgent.options.ca) {
          reqConfig.httpsAgent.options.ca = cert;
        }
      }
      return reqConfig;
    };

    axios.interceptors.request.use(routeRequest);
    const origCreate = axios.create.bind(axios);
    axios.create = function wrappedCreate(instanceConfig) {
      const inst = origCreate(instanceConfig);
      inst.interceptors.request.use(routeRequest);
      return inst;
    };

    // Require real application modules AFTER DATA_FILE and axios routing are in place.
    const store = require('../src/store');
    const tgvApi = require('../src/tgv-api');
    const { runProbeCycle } = require('../src/probe');
    const { sendRealtimeDashboard } = require('../src/views');
    const { parseCallback } = require('../src/payload');
    const { classifyInput } = require('../src/input-classifier');
    const { escapeHtml } = require('../src/util');

    async function resetConnections() {
      for (const agent of trackedAgents) {
        if (typeof agent.destroy === 'function') agent.destroy();
      }
      await Promise.all([
        tgvMock.waitIdleSocketsClosed(),
        tgMock.waitIdleSocketsClosed()
      ]);
    }

    function combinedNetSnapshot() {
      const tgv = tgvMock.snapshot();
      const tg = tgMock.snapshot();
      return {
        tgv,
        tg,
        connections: tgv.connections + tg.connections,
        requests: tgv.requests + tg.requests,
        outboundBytes: tgv.outboundBytes + tg.outboundBytes,
        inboundBytes: tgv.inboundBytes + tg.inboundBytes
      };
    }

    function diffNet(a, b) {
      return {
        connections: b.connections - a.connections,
        requests: b.requests - a.requests,
        outboundBytes: b.outboundBytes - a.outboundBytes,
        inboundBytes: b.inboundBytes - a.inboundBytes,
        tgvRequests: b.tgv.requests - a.tgv.requests,
        tgRequests: b.tg.requests - a.tg.requests,
        tgvConnections: b.tgv.connections - a.tgv.connections,
        tgConnections: b.tg.connections - a.tg.connections
      };
    }

    async function measureNetworkScenario({ name, label, count, setupIter, runIter, verify }) {
      for (let w = 0; w < opts.warmup; w++) {
        await resetConnections();
        if (setupIter) await setupIter();
        const res = await runIter();
        if (verify) verify(res, null);
      }

      const wallSamples = [];
      const cpuSamples = [];
      const heapDeltaSamples = [];
      const outboundSamples = [];
      const inboundSamples = [];
      const connSamples = [];
      const reqSamples = [];
      let peakRssBytes = 0;

      for (let i = 0; i < opts.iterations; i++) {
        await resetConnections();
        if (setupIter) await setupIter();

        const netBefore = combinedNetSnapshot();
        const memBefore = process.memoryUsage();
        const cpuBefore = process.cpuUsage();
        const t0 = process.hrtime.bigint();

        const res = await runIter();

        const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
        const cpuDiff = process.cpuUsage(cpuBefore);
        const memAfter = process.memoryUsage();
        const netAfter = combinedNetSnapshot();
        const net = diffNet(netBefore, netAfter);

        if (verify) verify(res, net);

        wallSamples.push(wallMs);
        cpuSamples.push((cpuDiff.user + cpuDiff.system) / 1000);
        heapDeltaSamples.push((memAfter.heapUsed - memBefore.heapUsed) / 1024);
        outboundSamples.push(net.outboundBytes);
        inboundSamples.push(net.inboundBytes);
        connSamples.push(net.connections);
        reqSamples.push(net.requests);
        peakRssBytes = Math.max(peakRssBytes, memBefore.rss, memAfter.rss);
      }

      return {
        name,
        label,
        count,
        requestsPerIter: round(mean(reqSamples), 2),
        connectionsPerIter: round(mean(connSamples), 2),
        wallMeanMs: round(mean(wallSamples), 2),
        wallP50Ms: round(percentile(wallSamples, 0.5), 2),
        wallP95Ms: round(percentile(wallSamples, 0.95), 2),
        outboundBytesPerIter: Math.round(mean(outboundSamples)),
        inboundBytesPerIter: Math.round(mean(inboundSamples)),
        cpuMeanMs: round(mean(cpuSamples), 2),
        heapDeltaMeanKb: round(mean(heapDeltaSamples), 1),
        peakRssMb: round(peakRssBytes / (1024 * 1024), 1)
      };
    }

    // --- 1. Probe cycle scenarios (1, 5, 15, 30 subscriptions) ----------------
    const networkResults = [];

    for (const subCount of [1, 5, 15, 30]) {
      const result = await measureNetworkScenario({
        name: `probe_cycle_${subCount}`,
        label: `Probe cycle (${subCount} sub${subCount === 1 ? '' : 's'})`,
        count: subCount,
        setupIter: () => {
          store.setSubscriptions(makeSubscriptions(subCount, config.DEFAULT_AREA_CATEGORY));
        },
        runIter: () => runProbeCycle(),
        verify: (_res, net) => {
          if (net && net.tgvRequests !== subCount) {
            throw new Error(`Expected ${subCount} TGV requests in probe cycle, got ${net.tgvRequests}`);
          }
        }
      });
      networkResults.push(result);
    }

    // --- 2. Post-idle keep-alive probe (>5s gap) ----------------------------
    // Node's https.globalAgent drops idle sockets at 5s; a dedicated keep-alive
    // https.Agent reuses the socket across idle gaps without a new TLS handshake.
    if (opts.idleMs > 0) {
      await resetConnections();
      store.setSubscriptions(makeSubscriptions(1, config.DEFAULT_AREA_CATEGORY));
      await runProbeCycle(); // establish initial connection and leave it idle

      await new Promise((r) => setTimeout(r, opts.idleMs));

      const netBefore = combinedNetSnapshot();
      const memBefore = process.memoryUsage();
      const cpuBefore = process.cpuUsage();
      const t0 = process.hrtime.bigint();

      await runProbeCycle();

      const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
      const cpuDiff = process.cpuUsage(cpuBefore);
      const memAfter = process.memoryUsage();
      const netAfter = combinedNetSnapshot();
      const net = diffNet(netBefore, netAfter);

      if (net.tgvRequests !== 1) {
        throw new Error(`Expected 1 TGV request in post-idle probe, got ${net.tgvRequests}`);
      }

      networkResults.push({
        name: 'probe_post_idle',
        label: `Probe post-idle (1 sub, ${(opts.idleMs / 1000).toFixed(1)}s gap)`,
        count: 1,
        requestsPerIter: net.requests,
        connectionsPerIter: net.connections,
        wallMeanMs: round(wallMs, 2),
        wallP50Ms: round(wallMs, 2),
        wallP95Ms: round(wallMs, 2),
        outboundBytesPerIter: net.outboundBytes,
        inboundBytesPerIter: net.inboundBytes,
        cpuMeanMs: round((cpuDiff.user + cpuDiff.system) / 1000, 2),
        heapDeltaMeanKb: round((memAfter.heapUsed - memBefore.heapUsed) / 1024, 1),
        peakRssMb: round(Math.max(memBefore.rss, memAfter.rss) / (1024 * 1024), 1)
      });
    }

    // --- 3. Dashboard refresh scenario (15 subscriptions) -------------------
    networkResults.push(
      await measureNetworkScenario({
        name: 'dashboard_refresh_15',
        label: 'Dashboard refresh (15 subs)',
        count: 15,
        setupIter: () => {
          store.setSubscriptions(makeSubscriptions(15, config.DEFAULT_AREA_CATEGORY));
        },
        runIter: () => sendRealtimeDashboard(null),
        verify: (_res, net) => {
          if (net) {
            if (net.tgvRequests !== 15) {
              throw new Error(`Expected 15 TGV requests in dashboard, got ${net.tgvRequests}`);
            }
            if (net.tgRequests < 1) {
              throw new Error(`Expected >= 1 Telegram request in dashboard, got ${net.tgRequests}`);
            }
          }
        }
      })
    );

    // --- 4. Movie catalogue lookup (cold vs warm, 18 movies) ----------------
    const expectedMovieId = movies[9].id;
    networkResults.push(
      await measureNetworkScenario({
        name: 'catalogue_lookup_cold',
        label: 'Catalogue lookup (cold, 18 movies)',
        count: movies.length,
        setupIter: () => {
          tgvApi.movieMetaCache.clear();
        },
        runIter: () => tgvApi.fetchMovieByItemKey('spider-man-brand-new-day', 'VIV'),
        verify: (res, net) => {
          if (!res || res.movieId !== expectedMovieId) {
            throw new Error(`Cold catalogue lookup failed: ${JSON.stringify(res)}`);
          }
          if (net && (net.tgvRequests < 2 || net.tgvRequests > movies.length + 1)) {
            throw new Error(`Unexpected cold catalogue request count: ${net.tgvRequests}`);
          }
        }
      })
    );

    // Prime metadata cache once for warm lookup benchmark.
    tgvApi.movieMetaCache.clear();
    const warmPrime = await tgvApi.fetchMovieByItemKey('spider-man-brand-new-day', 'VIV');
    if (!warmPrime || warmPrime.movieId !== expectedMovieId) {
      throw new Error('Failed to prime warm catalogue cache');
    }

    networkResults.push(
      await measureNetworkScenario({
        name: 'catalogue_lookup_warm',
        label: 'Catalogue lookup (warm, 18 movies)',
        count: movies.length,
        runIter: () => tgvApi.fetchMovieByItemKey('spider-man-brand-new-day', 'VIV'),
        verify: (res, net) => {
          if (!res || res.movieId !== expectedMovieId) {
            throw new Error(`Warm catalogue lookup failed: ${JSON.stringify(res)}`);
          }
          if (net && net.tgvRequests > 1) {
            throw new Error(`Expected <= 1 warm catalogue request, got ${net.tgvRequests}`);
          }
        }
      })
    );

    // --- 5. Store persistence (15 & 30 subscriptions, tmpdir) ---------------
    const localResults = [];

    for (const subCount of [15, 30]) {
      store.setSubscriptions(makeSubscriptions(subCount, config.DEFAULT_AREA_CATEGORY));
      for (let w = 0; w < 5; w++) {
        if (!store.persistSubscriptions()) throw new Error('Warmup persistSubscriptions failed');
      }

      const wallSamples = [];
      const cpuSamples = [];
      const heapDeltaSamples = [];
      let peakRssBytes = 0;
      let diskBytes = 0;

      for (let i = 0; i < opts.storeIterations; i++) {
        const memBefore = process.memoryUsage();
        const cpuBefore = process.cpuUsage();
        const t0 = process.hrtime.bigint();

        const ok = store.persistSubscriptions();

        const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
        const cpuDiff = process.cpuUsage(cpuBefore);
        const memAfter = process.memoryUsage();

        if (!ok) throw new Error('persistSubscriptions returned false');
        diskBytes = fs.statSync(tmpDataFile).size;

        wallSamples.push(wallMs);
        cpuSamples.push((cpuDiff.user + cpuDiff.system) / 1000);
        heapDeltaSamples.push((memAfter.heapUsed - memBefore.heapUsed) / 1024);
        peakRssBytes = Math.max(peakRssBytes, memBefore.rss, memAfter.rss);
      }

      localResults.push({
        name: `store_persist_${subCount}`,
        label: `Store persist (${subCount} subs, tmpdir)`,
        unit: `${subCount} subs`,
        wallMeanMs: round(mean(wallSamples), 3),
        wallP50Ms: round(percentile(wallSamples, 0.5), 3),
        wallP95Ms: round(percentile(wallSamples, 0.95), 3),
        detail: `${fmtInt(diskBytes)} B/save`,
        bytesWritten: diskBytes,
        cpuMeanMs: round(mean(cpuSamples), 3),
        heapDeltaMeanKb: round(mean(heapDeltaSamples), 1),
        peakRssMb: round(peakRssBytes / (1024 * 1024), 1)
      });
    }

    // --- 6. Hot-path parsing (classifyInput + parseCallback + escapeHtml) ---
    const classifyInputs = [
      'https://www.tgv.com.my/select-seats/spider-man-brand-new-day/2026-12-25/VIV/160001?utm=tg#top',
      'https://www.tgv.com.my/movies/details/dune-messiah',
      '/uuid 10000000-0000-4000-8000-000000000010',
      '160001',
      'spider-man-brand-new-day',
      'Spider-Man Brand New Day'
    ];
    const callbackInputs = [
      'pick|VIV|160001|20:30',
      'sub|VIV|160001|5785',
      'suball|VIV|160001',
      'del|160001',
      'showall|VIV|10000000-0000-4000-8000-000000000010|2026-12-25',
      'refresh_dashboard',
      'pick_VIV_160001_Spider_Man_20:30'
    ];
    const htmlInputs = [
      'Spider-Man: Brand New Day <IMAX> & Deluxe',
      'PROMO - MovieClub RM10 <Weekday & Weekend>',
      'Dune: Messiah (2026)',
      'Standard Adult Deluxe Hall 1'
    ];

    function runParseBatch(ops) {
      let sink = 0;
      for (let i = 0; i < ops; i++) {
        const c = classifyInput(classifyInputs[i % classifyInputs.length]);
        const p = parseCallback(callbackInputs[i % callbackInputs.length]);
        const h = escapeHtml(htmlInputs[i % htmlInputs.length]);
        sink += c.kind.length + (p ? p.action.length : 0) + h.length;
      }
      return sink;
    }

    for (let w = 0; w < Math.max(1, opts.warmup); w++) {
      if (runParseBatch(opts.parseOps) <= 0) throw new Error('Parse batch sanity failed');
    }

    {
      const wallSamples = [];
      const cpuSamples = [];
      const heapDeltaSamples = [];
      let peakRssBytes = 0;

      for (let i = 0; i < opts.iterations; i++) {
        const memBefore = process.memoryUsage();
        const cpuBefore = process.cpuUsage();
        const t0 = process.hrtime.bigint();

        const sink = runParseBatch(opts.parseOps);

        const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
        const cpuDiff = process.cpuUsage(cpuBefore);
        const memAfter = process.memoryUsage();

        if (sink <= 0) throw new Error('Parse batch returned unexpected sink');
        wallSamples.push(wallMs);
        cpuSamples.push((cpuDiff.user + cpuDiff.system) / 1000);
        heapDeltaSamples.push((memAfter.heapUsed - memBefore.heapUsed) / 1024);
        peakRssBytes = Math.max(peakRssBytes, memBefore.rss, memAfter.rss);
      }

      const meanWall = mean(wallSamples);
      const opsPerSec = Math.round((opts.parseOps * 1000) / meanWall);
      localResults.push({
        name: 'hotpath_parse',
        label: 'Hot-path parse (classify+cb+html)',
        unit: `${fmtInt(opts.parseOps)} ops`,
        wallMeanMs: round(meanWall, 3),
        wallP50Ms: round(percentile(wallSamples, 0.5), 3),
        wallP95Ms: round(percentile(wallSamples, 0.95), 3),
        detail: `${fmtInt(opsPerSec)} ops/s`,
        opsPerSec,
        cpuMeanMs: round(mean(cpuSamples), 3),
        heapDeltaMeanKb: round(mean(heapDeltaSamples), 1),
        peakRssMb: round(peakRssBytes / (1024 * 1024), 1)
      });
    }

    // --- 7. Hot-path formatting (KL date + escapeHtml) ----------------------
    function runFormatBatch(ops) {
      let sink = 0;
      for (let i = 0; i < ops; i++) {
        const d = tgvApi.getTodayBusinessDate();
        const h = escapeHtml(htmlInputs[i % htmlInputs.length]);
        sink += d.length + h.length;
      }
      return sink;
    }

    for (let w = 0; w < Math.max(1, opts.warmup); w++) {
      if (runFormatBatch(opts.formatOps) <= 0) throw new Error('Format batch sanity failed');
    }

    {
      const wallSamples = [];
      const cpuSamples = [];
      const heapDeltaSamples = [];
      let peakRssBytes = 0;

      for (let i = 0; i < opts.iterations; i++) {
        const memBefore = process.memoryUsage();
        const cpuBefore = process.cpuUsage();
        const t0 = process.hrtime.bigint();

        const sink = runFormatBatch(opts.formatOps);

        const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
        const cpuDiff = process.cpuUsage(cpuBefore);
        const memAfter = process.memoryUsage();

        if (sink <= 0) throw new Error('Format batch returned unexpected sink');
        wallSamples.push(wallMs);
        cpuSamples.push((cpuDiff.user + cpuDiff.system) / 1000);
        heapDeltaSamples.push((memAfter.heapUsed - memBefore.heapUsed) / 1024);
        peakRssBytes = Math.max(peakRssBytes, memBefore.rss, memAfter.rss);
      }

      const meanWall = mean(wallSamples);
      const opsPerSec = Math.round((opts.formatOps * 1000) / meanWall);
      localResults.push({
        name: 'hotpath_format',
        label: 'Hot-path format (KL date+html)',
        unit: `${fmtInt(opts.formatOps)} ops`,
        wallMeanMs: round(meanWall, 3),
        wallP50Ms: round(percentile(wallSamples, 0.5), 3),
        wallP95Ms: round(percentile(wallSamples, 0.95), 3),
        detail: `${fmtInt(opsPerSec)} ops/s`,
        opsPerSec,
        cpuMeanMs: round(mean(cpuSamples), 3),
        heapDeltaMeanKb: round(mean(heapDeltaSamples), 1),
        peakRssMb: round(peakRssBytes / (1024 * 1024), 1)
      });
    }

    // --- Assemble and emit report -------------------------------------------
    const axiosPkg = require('axios/package.json');
    const report = {
      meta: {
        nodeVersion: process.version,
        axiosVersion: axiosPkg.version,
        platform: `${process.platform}-${process.arch}`,
        latencyMs: opts.latencyMs,
        idleMs: opts.idleMs,
        iterations: opts.iterations,
        warmup: opts.warmup,
        storeIterations: opts.storeIterations,
        parseOps: opts.parseOps,
        formatOps: opts.formatOps,
        tgvEncodings: tgvMock.getEncodings(),
        tgEncodings: tgMock.getEncodings(),
        fixtures: {
          ticketsCount: 18,
          ticketsRawBytes: ticketsFixture.rawBytes,
          ticketsGzipBytes: ticketsFixture.gzip.length,
          ticketsBrBytes: ticketsFixture.br.length,
          catalogueMovies: movies.length,
          movieSessionsRawBytes: movieSessionFixtures.get(movies[0].id).payload.rawBytes
        }
      },
      network: networkResults,
      local: localResults
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const m = report.meta;
      console.log(`### Offline Benchmark Report (Node ${m.nodeVersion}, axios ${m.axiosVersion})`);
      console.log(
        `- Simulated upstream RTT: **${m.latencyMs} ms/req** | Iterations: **${m.iterations}** (warmup ${m.warmup}) | ` +
        `Negotiated encoding: **${m.tgvEncodings.join(', ')}** | ` +
        `Ticket fixture: ${fmtInt(m.fixtures.ticketsRawBytes)} B raw -> ${fmtInt(m.fixtures.ticketsGzipBytes)} B gzip / ${fmtInt(m.fixtures.ticketsBrBytes)} B br`
      );
      console.log('- Socket pool reset before each measured iteration (except post-idle probe) to simulate the 60s probe interval while measuring within-cycle keep-alive reuse.');
      console.log('');
      console.log('#### Network Scenarios (Real HTTPS + TLS + zlib + axios)');
      console.log('');
      console.log('| Scenario | Reqs | Conns | Wall Mean (ms) | Wall p95 (ms) | Outbound (B) | Inbound (B) | CPU (ms) | Heap Δ (KB) | Peak RSS (MB) |');
      console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
      for (const r of report.network) {
        console.log(
          `| ${r.label} | ${fmtInt(r.requestsPerIter)} | ${fmtNum(r.connectionsPerIter, 1)} | ` +
          `${fmtNum(r.wallMeanMs)} | ${fmtNum(r.wallP95Ms)} | ${fmtInt(r.outboundBytesPerIter)} | ` +
          `${fmtInt(r.inboundBytesPerIter)} | ${fmtNum(r.cpuMeanMs)} | ${fmtNum(r.heapDeltaMeanKb, 1)} | ${fmtNum(r.peakRssMb, 1)} |`
        );
      }
      console.log('');
      console.log('#### Local Store & Hot-Path Micro-Benchmarks');
      console.log('');
      console.log('| Scenario | Scale | Wall Mean (ms) | Wall p95 (ms) | Size / Throughput | CPU (ms) | Heap Δ (KB) | Peak RSS (MB) |');
      console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
      for (const r of report.local) {
        console.log(
          `| ${r.label} | ${r.unit} | ${fmtNum(r.wallMeanMs, 3)} | ${fmtNum(r.wallP95Ms, 3)} | ` +
          `${r.detail} | ${fmtNum(r.cpuMeanMs, 3)} | ${fmtNum(r.heapDeltaMeanKb, 1)} | ${fmtNum(r.peakRssMb, 1)} |`
        );
      }
    }
  } finally {
    for (const agent of trackedAgents) {
      if (typeof agent.destroy === 'function') agent.destroy();
    }
    if (tgvMock) tgvMock.server.close();
    if (tgMock) tgMock.server.close();
    cleanupTmp();
  }
}

main().catch((err) => {
  console.error('[Benchmark Error]', err);
  process.exit(1);
});
