'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const axios = require('axios');
const monitor = require('../monitor.js');

const SRC_DIR = path.join(__dirname, '..', 'src');
const DATA_FILE = path.join(__dirname, '..', 'subscriptions.json');

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// A fresh clone has no subscriptions.json (runtime state, gitignored);
// create an empty one first (loadSubscriptions semantics) so the sha256 check can run.
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '[]');

test('escapeHtml escapes & < > only, coerces non-strings, nullish -> empty', () => {
  const { escapeHtml } = monitor;
  assert.equal(escapeHtml('<b>&x</b>'), '&lt;b&gt;&amp;x&lt;/b&gt;');
  assert.equal(escapeHtml('a & b < c > d'), 'a &amp; b &lt; c &gt; d');
  assert.equal(escapeHtml(`O'Brien "quoted"`), `O'Brien "quoted"`);
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('parseCallback parses every new | payload form', () => {
  const { parseCallback } = monitor;
  const cases = [
    ['pick|VIV|12345678|20:30', { action: 'pick', args: ['VIV', '12345678', '20:30'] }],
    ['sub|VIV|12345678|5785', { action: 'sub', args: ['VIV', '12345678', '5785'] }],
    ['suball|VIV|12345678', { action: 'suball', args: ['VIV', '12345678'] }],
    ['del|12345678', { action: 'del', args: ['12345678'] }],
    ['quicksub|VIV|12345678', { action: 'quicksub', args: ['VIV', '12345678'] }],
    [
      'showall|VIV|12345678-1234-1234-1234-123456789abc|2026-09-17',
      { action: 'showall', args: ['VIV', '12345678-1234-1234-1234-123456789abc', '2026-09-17'] }
    ],
    ['refresh_dashboard', { action: 'refresh_dashboard', args: [] }]
  ];
  for (const [payload, expected] of cases) {
    assert.deepEqual(parseCallback(payload), expected, payload);
  }
});

test('parseCallback still routes legacy underscore payloads without misrouting', () => {
  const { parseCallback } = monitor;

  const pick = parseCallback('pick_VIV_157699_Spider_Man_20:30');
  assert.equal(pick.action, 'pick');
  assert.equal(pick.args[0], 'VIV');
  assert.equal(pick.args[1], '157699'); // session id survives the underscore in the title
  assert.equal(pick.args[2], '20:30');
  assert.equal(pick.args[3], 'Spider_Man');

  assert.deepEqual(parseCallback('sub_VIV_157699_5785'), { action: 'sub', args: ['VIV', '157699', '5785'] });
  assert.deepEqual(parseCallback('suball_VIV_157699'), { action: 'suball', args: ['VIV', '157699'] });
  assert.deepEqual(parseCallback('del_157699'), { action: 'del', args: ['157699'] });

  const quick = parseCallback('quicksub_VIV_157699_Spider_Man');
  assert.equal(quick.action, 'quicksub');
  assert.equal(quick.args[1], '157699');

  assert.deepEqual(
    parseCallback('showall_VIV_12345678-1234-1234-1234-123456789abc_2026-09-17'),
    { action: 'showall', args: ['VIV', '12345678-1234-1234-1234-123456789abc', '2026-09-17'] }
  );
});

test('parseCallback returns null for unparseable input', () => {
  const { parseCallback } = monitor;
  for (const bad of ['garbage', 'foo_bar_baz', '', null, undefined, 42, {}]) {
    assert.equal(parseCallback(bad), null, JSON.stringify(bad));
  }
});

test('every callback_data template stays within the 64-byte Telegram limit', () => {
  const src = fs.readdirSync(SRC_DIR)
    .filter((f) => f.endsWith('.js'))
    .map((f) => fs.readFileSync(path.join(SRC_DIR, f), 'utf8'))
    .join('\n');
  const templates = [...src.matchAll(/callback_data:\s*`([^`]+)`/g)].map((m) => m[1]);
  const plain = [...src.matchAll(/callback_data:\s*'([^']+)'/g)].map((m) => m[1]);

  const worstValue = (expr) => {
    if (expr.includes('movieId')) return '12345678-1234-1234-1234-123456789abc'; // 36 chars
    if (expr.includes('targetDate')) return '2026-09-17';
    if (expr.includes('time')) return '20:30';
    if (expr.includes('code')) return '5785';
    if (expr.includes('sessionId')) return '99999999';
    if (expr.includes('cinemaId')) return 'VIV';
    throw new Error(`unknown interpolation in callback_data template: ${expr}`);
  };

  const rendered = templates.map((tpl) => tpl.replace(/\$\{([^}]*)\}/g, (_, expr) => worstValue(expr)));

  // Every action the router knows must be represented by a real template in the source.
  for (const prefix of ['pick|', 'sub|', 'suball|', 'del|', 'quicksub|', 'showall|']) {
    assert.ok(rendered.some((p) => p.startsWith(prefix)), `missing callback_data template for ${prefix}`);
  }

  for (const payload of [...rendered, ...plain]) {
    const bytes = Buffer.byteLength(payload);
    assert.ok(bytes <= 64, `callback_data ${JSON.stringify(payload)} is ${bytes} bytes (> 64)`);
  }

  const worstCase = 'showall|VIV|12345678-1234-1234-1234-123456789abc|2026-09-17';
  assert.equal(Buffer.byteLength(worstCase), 59);
  assert.ok(Buffer.byteLength(worstCase) <= 64);
});

test('runProbeCycle is not reentrant and does not rewrite subscriptions.json', async (t) => {
  const before = sha256(DATA_FILE);

  const slowTickets = () =>
    new Promise((resolve) => {
      setTimeout(
        () =>
          resolve({
            data: {
              results: {
                tickets: [
                  {
                    ticketTypeCode: '5785',
                    quantityAvailablePerOrder: 0,
                    description: 'Promo A & B <limited>',
                    longDescription: 'nothing triggered'
                  }
                ]
              }
            }
          }),
        60
      );
    });

  const post = t.mock.method(axios, 'post', slowTickets);

  monitor.setSubscriptions([
    {
      sessionId: '90000001',
      cinemaId: 'VIV',
      movieTitle: 'Test & <Movie>',
      showTime: '20:30',
      areaCategory: '0000000009',
      targetCodes: ['5785'],
      targetDetails: { 5785: { name: 'Promo A & B', price: 1 } },
      alerted: false,
      failCount: 0
    }
  ]);

  const first = monitor.runProbeCycle();
  const second = monitor.runProbeCycle();
  await Promise.all([first, second]);

  assert.equal(post.mock.callCount(), 1, 'a second concurrent cycle must short-circuit');
  assert.equal(sha256(DATA_FILE), before, 'subscriptions.json must not be rewritten');

  monitor.setSubscriptions([]);
});

test('callTgApi pins IPv4 and gives the long-poll timeout slack', async (t) => {
  const { callTgApi } = require('../src/telegram.js');
  const captured = [];
  t.mock.method(axios, 'post', async (url, data, cfg) => {
    captured.push(cfg);
    return { data: { ok: true, result: [] } };
  });

  await callTgApi('getMe', {});
  await callTgApi('getUpdates', { offset: -1, timeout: 30 }, 45000);

  assert.equal(captured.length, 2);
  assert.equal(captured[0].httpsAgent.options.family, 4, 'must pin IPv4 (host has no IPv6 route)');
  assert.equal(captured[0].timeout, 35000, 'default timeout stays 35s');
  assert.equal(captured[1].timeout, 45000, 'long-poll needs slack beyond the 30s server hold');
});

test('TGV API calls pass shared IPv4 keep-alive httpsAgent with bounded sockets', async (t) => {
  const {
    TGV_HTTPS_AGENT,
    fetchMovieByItemKey,
    fetchMovieSessions,
    fetchTickets,
    movieMetaCache
  } = require('../src/tgv-api.js');

  movieMetaCache.clear();
  t.after(() => movieMetaCache.clear());

  const captured = [];
  t.mock.method(axios, 'post', async (url, payload, cfg) => {
    captured.push({ url, cfg });
    if (url.endsWith('moviesession_getcinemamovies')) {
      return { data: { results: { movieidlist: ['m-future'] } } };
    }
    if (url.endsWith('moviesession_getnearestsessiondate')) {
      return { data: { results: { sessionfound: true, showtimemy: '2026-12-30T16:00:00' } } };
    }
    if (url.endsWith('moviesession_get')) {
      if (payload.businessdate === '2026-12-30') {
        return { data: { results: { movies: [{ recid: 'm-future', name: 'Future', itemkey: 'future' }] } } };
      }
      return { data: { results: { movies: null } } };
    }
    if (url.endsWith('moviesession_gettickets')) {
      return { data: { success: true, results: { tickets: [] } } };
    }
    return { data: {} };
  });

  await fetchMovieByItemKey('future', 'VIV');
  await fetchMovieSessions('m-future', 'VIV', '2026-12-30');
  await fetchTickets('VIV', '160001');

  // Covers all 5 axios.post call sites: getcinemamovies, fetchMovieMeta (today + nearest),
  // getnearestsessiondate, fetchMovieSessions, and fetchTickets.
  assert.equal(captured.length, 6);
  assert.equal(TGV_HTTPS_AGENT.options.family, 4, 'must pin IPv4');
  assert.equal(TGV_HTTPS_AGENT.keepAlive, true, 'must keep sockets alive across probe intervals');
  assert.equal(TGV_HTTPS_AGENT.keepAliveMsecs, 15000);
  assert.equal(TGV_HTTPS_AGENT.maxSockets, 6, 'must bound concurrent TGV sockets');
  assert.equal(TGV_HTTPS_AGENT.maxFreeSockets, 6);

  for (const { url, cfg } of captured) {
    assert.strictEqual(cfg.httpsAgent, TGV_HTTPS_AGENT, `missing shared TGV_HTTPS_AGENT on ${url}`);
    assert.equal(cfg.timeout, 8000, `timeout changed on ${url}`);
  }
});

test('runProbeCycle keeps the alert pending when sendMessage fails, then delivers it once', async (t) => {
  const writes = [];
  t.mock.method(fs, 'writeFileSync', (file, data) => writes.push({ file, data }));
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});

  let telegramUp = false;
  const sent = [];
  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) {
      if (!telegramUp) throw Object.assign(new Error('Request failed with status code 502'), { response: { data: { ok: false } } });
      sent.push(data);
      return { data: { ok: true, result: { message_id: 1 } } };
    }
    return {
      data: {
        results: {
          tickets: [{ ticketTypeCode: '5785', quantityAvailablePerOrder: 2, description: 'Promo', priceInCents: 600, longDescription: '' }]
        }
      }
    };
  });

  const sub = {
    sessionId: '90000002',
    cinemaId: 'VIV',
    movieTitle: 'M',
    showTime: '20:30',
    areaCategory: '0000000009',
    targetCodes: ['5785'],
    targetDetails: {},
    alerted: false,
    failCount: 0
  };
  monitor.setSubscriptions([sub]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();
  assert.equal(sub.alerted, false, 'a failed send must not mark the alert as delivered');
  assert.equal(writes.length, 0, 'nothing changed, nothing to persist');

  telegramUp = true;
  await monitor.runProbeCycle();
  await monitor.runProbeCycle();
  assert.equal(sent.length, 1, 'the alert is delivered exactly once after Telegram recovers');
  assert.equal(sub.alerted, true);
  assert.equal(writes.length, 1, 'alerted flag persisted once');
});

test('runProbeCycle survives the subscriptions array being replaced mid-cycle (/del)', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(console, 'error', () => {});
  let calls = 0;
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) return { data: { ok: true, result: {} } };
    calls++;
    if (calls === 1) monitor.setSubscriptions([]); // /del lands while the first fetch is in flight
    return { data: { results: { tickets: [] } } };
  });
  const mk = (id) => ({ sessionId: id, cinemaId: 'VIV', movieTitle: 'M', showTime: '', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, failCount: 0 });
  monitor.setSubscriptions([mk('90000003'), mk('90000004')]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle(); // used to reject with a TypeError (unhandled under setInterval)
  assert.equal(calls, 1, 'the removed entry is not probed');
  assert.deepEqual(monitor.getSubscriptions(), []);
});

test('runProbeCycle removes a 15x-failed session only once the removal notice is delivered', async (t) => {
  const writes = [];
  t.mock.method(fs, 'writeFileSync', (file, data) => writes.push(data));
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  let telegramUp = false;
  const sent = [];
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) {
      if (!telegramUp) throw new Error('Request failed with status code 502');
      sent.push(1);
      return { data: { ok: true, result: {} } };
    }
    // TGV's dead-session answer; only this counts as a strike (a network error pauses)
    return { data: { success: false, error: { code: 'EX-V', message: 'Invalid session' } } };
  });
  const mk = () => ({ sessionId: '90000005', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, failCount: 0 });
  monitor.setSubscriptions([mk()]);
  t.after(() => monitor.setSubscriptions([]));

  for (let i = 0; i < 15; i++) await monitor.runProbeCycle();
  assert.equal(monitor.getSubscriptions().length, 1, 'an undelivered removal notice must keep the session for retry');
  assert.equal(monitor.getSubscriptions()[0].failCount, 15);
  assert.equal(writes.length, 0, 'nothing changed, nothing to persist');

  telegramUp = true;
  await monitor.runProbeCycle();
  assert.equal(monitor.getSubscriptions().length, 0, 'once the notice lands, the session is removed');
  assert.equal(sent.length, 1, 'exactly one removal notice across all cycles');
  assert.equal(writes.length, 1, 'the removal is persisted');
});

test('runProbeCycle removal splices the right entry when /del lands during the removal notice', async (t) => {
  const writes = [];
  t.mock.method(fs, 'writeFileSync', (file, data) => writes.push(data));
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  let delLanded = false;
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) {
      // the removal notice is in flight; /del of A replaces the array now
      if (!delLanded) { delLanded = true; monitor.setSubscriptions(monitor.getSubscriptions().filter(s => s.sessionId !== 'A')); }
      return { data: { ok: true, result: {} } };
    }
    return { data: { success: false, error: { code: 'EX-V', message: 'Invalid session' } } };
  });
  const mk = (id, fc) => ({ sessionId: id, cinemaId: 'VIV', movieTitle: id, showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, failCount: fc });
  monitor.setSubscriptions([mk('A', 0), mk('CAND', 15), mk('Z', 0)]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();
  const names = monitor.getSubscriptions().map(s => s.sessionId);
  assert.ok(!names.includes('CAND'), 'the dead candidate is removed');
  assert.ok(names.includes('Z'), 'the healthy Z must survive a stale-index splice');
});

test('runProbeCycle: a TGV outage pauses strikes instead of removing the subscription', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  const sent = [];
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) { sent.push(1); return { data: { ok: true, result: {} } }; }
    throw Object.assign(new Error('getaddrinfo EAI_AGAIN api.tgv.com.my'), { code: 'EAI_AGAIN' });
  });
  monitor.setSubscriptions([{ sessionId: '90000011', cinemaId: 'VIV', movieTitle: 'M', showTime: '', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 3 }]);
  t.after(() => monitor.setSubscriptions([]));

  for (let i = 0; i < 20; i++) await monitor.runProbeCycle();
  assert.equal(monitor.getSubscriptions().length, 1, 'an outage must not remove the subscription');
  assert.equal(monitor.getSubscriptions()[0].failCount, 3, 'an outage neither adds nor clears strikes');
  assert.equal(sent.length, 0, 'no removal notice during an outage');
});

test('runProbeCycle: an empty ticket list re-arms a delivered code, so its reopening alerts again', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  const alerts = [];
  let tickets = [];
  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) { alerts.push(data.text); return { data: { ok: true, result: {} } }; }
    return { data: { success: true, results: { tickets } } };
  });
  monitor.setSubscriptions([{ sessionId: '90000012', cinemaId: 'VIV', movieTitle: 'M', showTime: '', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: ['5785'], alerted: true, failCount: 0 }]);
  t.after(() => monitor.setSubscriptions([]));

  tickets = [];
  await monitor.runProbeCycle();
  tickets = [{ ticketTypeCode: '5785', description: 'Promo', priceInCents: 600, quantityAvailablePerOrder: 20, longDescription: '' }];
  await monitor.runProbeCycle();
  assert.equal(alerts.length, 1, 'the reopened code alerts');
  assert.ok(alerts[0].includes('(RM6)'), 'the alert shows the price');
  assert.ok(!alerts[0].includes('剩余'), 'the per-order cap is not labelled as remaining stock');
});

test('runProbeCycle: /del mid-cycle does not make another subscription get probed twice', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  const probed = [];
  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) return { data: { ok: true, result: {} } };
    if (probed.length === 0) monitor.setSubscriptions(monitor.getSubscriptions().filter(s => s.sessionId !== 'A'));
    probed.push(data.sessionid);
    return { data: { success: true, results: { tickets: [] } } };
  });
  const mk = (id) => ({ sessionId: id, cinemaId: 'VIV', movieTitle: id, showTime: '', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 0 });
  monitor.setSubscriptions([mk('A'), mk('B'), mk('C')]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();
  assert.deepEqual([...probed].sort(), ['B', 'C'], 'each remaining subscription is probed exactly once');
});

test('adding an unavailable code does not re-announce the old code, and a newly opened code still alerts', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  // A (5785) available, B (5759) closed -> then B opens
  let bOpen = false;
  const sent = [];
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) { sent.push(1); return { data: { ok: true, result: {} } }; }
    return { data: { results: { tickets: [
      { ticketTypeCode: '5785', quantityAvailablePerOrder: 2, description: 'A', priceInCents: 600, longDescription: '' },
      bOpen ? { ticketTypeCode: '5759', quantityAvailablePerOrder: 3, description: 'B', priceInCents: 700, longDescription: '' } : { ticketTypeCode: '5759', quantityAvailablePerOrder: 0, description: 'B', priceInCents: 700, longDescription: "Today's Promotion Limit Reached" }
    ] } } };
  });
  const mk = () => ({ sessionId: '90000006', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, failCount: 0 });
  monitor.setSubscriptions([mk()]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();
  assert.equal(sent.length, 1, 'A alerts once');
  assert.equal(monitor.getSubscriptions()[0].alerted, true);

  // user adds unavailable code B; the delivered A must NOT be re-announced
  const sub = monitor.getSubscriptions()[0];
  sub.targetCodes.push('5759');

  await monitor.runProbeCycle();
  assert.equal(sent.length, 1, 'an added unavailable code must not re-announce the already-delivered A');
  assert.deepEqual(sub.alertedCodes, ['5785']);

  bOpen = true;
  await monitor.runProbeCycle();
  assert.equal(sent.length, 2, 'B opening must alert even while A is still available');
  assert.ok(sub.alertedCodes.includes('5759'), 'B is now marked delivered');
});

test('legacy upgrade marks only currently-available codes delivered; an unavailable code still alerts later', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  let bOpen = false;
  const sent = [];
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) { sent.push(1); return { data: { ok: true, result: {} } }; }
    return { data: { results: { tickets: [
      { ticketTypeCode: '5785', quantityAvailablePerOrder: 2, description: 'A', priceInCents: 600, longDescription: '' },
      bOpen ? { ticketTypeCode: '5759', quantityAvailablePerOrder: 3, description: 'B', priceInCents: 700, longDescription: '' } : { ticketTypeCode: '5759', quantityAvailablePerOrder: 0, description: 'B', priceInCents: 700, longDescription: "Today's Promotion Limit Reached" }
    ] } } };
  });
  // legacy on-disk shape: A delivered (alerted true), B never opened yet
  monitor.setSubscriptions([{ sessionId: '90000008', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785', '5759'], targetDetails: {}, alerted: true, failCount: 0 }]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();
  assert.equal(sent.length, 0, 'A stays delivered, no re-announcement after upgrade');
  assert.deepEqual(monitor.getSubscriptions()[0].alertedCodes, ['5785'], 'only the currently-available code is migrated as delivered');

  bOpen = true;
  await monitor.runProbeCycle();
  assert.equal(sent.length, 1, 'B opening must still alert');
});

// --- 2026-11-06 fixes -----------------------------------------------------------

const { movieMetaCache, fetchMovieByItemKey } = require('../src/tgv-api.js');

test('runProbeCycle auto-removes an expired session answering EX-V (was: empty list, failCount never grew)', async (t) => {
  const writes = [];
  t.mock.method(fs, 'writeFileSync', (file, data) => writes.push(data));
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) return { data: { ok: true, result: {} } };
    return { data: { success: false, error: { code: 'EX-V', message: 'Error Getting Tickets' }, results: false } };
  });
  const mk = () => ({ sessionId: '90000010', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, failCount: 0 });
  monitor.setSubscriptions([mk()]);
  t.after(() => monitor.setSubscriptions([]));

  for (let i = 0; i < 15; i++) await monitor.runProbeCycle();

  assert.equal(monitor.getSubscriptions().length, 0, '15 EX-V strikes must remove the dead session');
  assert.equal(writes.length, 1, 'the removal is persisted once');
});

test('a sold-out delivered code re-arms and alerts again when it reopens (sibling still on sale)', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  let aOpen = true;
  const sent = [];
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) { sent.push(1); return { data: { ok: true, result: {} } }; }
    return { data: { results: { tickets: [
      aOpen ? { ticketTypeCode: '5785', quantityAvailablePerOrder: 2, description: 'A', priceInCents: 600, longDescription: '' } : { ticketTypeCode: '5785', quantityAvailablePerOrder: 0, description: 'A', priceInCents: 600, longDescription: "Today's Promotion Limit Reached" },
      { ticketTypeCode: '5759', quantityAvailablePerOrder: 3, description: 'B', priceInCents: 700, longDescription: '' }
    ] } } };
  });
  const mk = () => ({ sessionId: '90000011', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785', '5759'], targetDetails: {}, alerted: false, failCount: 0 });
  monitor.setSubscriptions([mk()]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();
  assert.equal(sent.length, 1, 'A+B alert once together');

  aOpen = false;
  await monitor.runProbeCycle();
  assert.equal(sent.length, 1, 'A sold out while B is still on sale: no new announcement yet');

  aOpen = true;
  await monitor.runProbeCycle();
  assert.equal(sent.length, 2, 'A reopening must alert again even though B stayed on sale');
  const sub = monitor.getSubscriptions()[0];
  assert.deepEqual(sub.alertedCodes.sort(), ['5759', '5785']);
});

test('runProbeCycle survives a failing save (was: unhandled rejection under setInterval)', async (t) => {
  const errs = [];
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('EISDIR: illegal operation on a directory'); });
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', (m) => errs.push(m));
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) return { data: { ok: true, result: {} } };
    return { data: { results: { tickets: [{ ticketTypeCode: '5785', quantityAvailablePerOrder: 2, description: 'A', priceInCents: 600, longDescription: '' }] } } };
  });
  const sub = { sessionId: '90000012', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, failCount: 0 };
  monitor.setSubscriptions([sub]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle(); // must resolve, not reject

  assert.equal(sub.alerted, true, 'the alert was sent and marked delivered');
  assert.ok(errs.some((m) => String(m).includes('保存订阅状态失败')), 'the save failure is logged loudly');
});

// --- movie lookup over the boxoffice catalogue -----------------------------------

function mockCatalogue(t, { ids, metas, nearest, metaOnDate }) {
  movieMetaCache.clear();
  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.endsWith('moviesession_getcinemamovies')) return { data: { results: { movieidlist: ids } } };
    if (url.endsWith('moviesession_getnearestsessiondate')) return { data: { results: nearest(payload.movieid) } };
    if (url.endsWith('moviesession_get')) {
      const meta = (payload.businessdate && metaOnDate?.[payload.businessdate]?.[payload.movieid]) || metas[payload.movieid];
      return { data: meta === null ? { results: { movies: null } } : { results: { movies: [meta] } } };
    }
    return { data: {} };
  });
}

test('fetchMovieByItemKey matches an exact itemkey through the cinema catalogue', async (t) => {
  mockCatalogue(t, {
    ids: ['m1', 'm2'],
    metas: { m1: { recid: 'm1', name: 'Clayface', itemkey: 'clayface' }, m2: null }
  });
  assert.deepEqual(await fetchMovieByItemKey('Clayface'), { movieId: 'm1', name: 'Clayface' });
});

test('fetchMovieByItemKey matches a typed name with dashes read as spaces', async (t) => {
  mockCatalogue(t, {
    ids: ['m1'],
    metas: { m1: { recid: 'm1', name: 'Spider Man Brand New Day', itemkey: 'spider-man-brand-new-day' } }
  });
  assert.deepEqual(await fetchMovieByItemKey('spider man'), { movieId: 'm1', name: 'Spider Man Brand New Day' });
});

test('fetchMovieByItemKey falls back to the nearest session date for advance-selling movies', async (t) => {
  mockCatalogue(t, {
    ids: ['m1'],
    metas: { m1: null },
    nearest: () => ({ sessionfound: true, showtimemy: '2026-11-20T16:00:00' }),
    metaOnDate: { '2026-11-20': { m1: { recid: 'm1', name: 'Future Movie', itemkey: 'future-movie' } } }
  });
  assert.deepEqual(await fetchMovieByItemKey('future-movie'), { movieId: 'm1', name: 'Future Movie', nearestDate: '2026-11-20' });
});

test('fetchMovieByItemKey returns null when nothing matches', async (t) => {
  mockCatalogue(t, { ids: ['m1'], metas: { m1: { recid: 'm1', name: 'Clayface', itemkey: 'clayface' } } });
  assert.equal(await fetchMovieByItemKey('nope'), null);
});

test('movie metadata cache never leaks one cinema miss into another cinema', async (t) => {
  const seen = [];
  movieMetaCache.clear();
  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.endsWith('moviesession_getcinemamovies')) return { data: { results: { movieidlist: ['m1'] } } };
    if (url.endsWith('moviesession_get')) {
      seen.push(payload);
      const hasSessions = payload.cinemaid === 'VIV2';
      return { data: hasSessions ? { results: { movies: [{ recid: 'm1', name: 'X', itemkey: 'x' }] } } : { results: { movies: null } } };
    }
    return { data: {} };
  });

  assert.equal(await fetchMovieByItemKey('x', 'VIV1'), null, 'no sessions at VIV1 -> miss (cached null)');
  assert.deepEqual(await fetchMovieByItemKey('x', 'VIV2'), { movieId: 'm1', name: 'X' }, "VIV2 must not see the cached null from VIV1");
  assert.ok(seen.every((p) => typeof p.businessdate === 'string'));
});

// --- Greptile round on PR #5 ----------------------------------------------------

test('an exact itemkey on an advance-selling movie beats a name match on a showing movie', async (t) => {
  movieMetaCache.clear();
  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.endsWith('moviesession_getcinemamovies')) return { data: { results: { movieidlist: ['today', 'future'] } } };
    if (url.endsWith('moviesession_getnearestsessiondate')) return { data: { results: { sessionfound: true, showtimemy: '2026-11-20T16:00:00' } } };
    if (url.endsWith('moviesession_get')) {
      if (payload.movieid === 'today') {
        return { data: { results: { movies: [{ recid: 'today', name: 'Future Movie Saga', itemkey: 'future-movie-saga' }] } } };
      }
      return payload.businessdate === '2026-11-20'
        ? { data: { results: { movies: [{ recid: 'future', name: 'Future Movie', itemkey: 'future-movie' }] } } }
        : { data: { results: { movies: null } } };
    }
    return { data: {} };
  });

  // 'future-movie' as words ("future movie") substring-matches today's
  // "Future Movie Saga", but the future movie's exact itemkey must win.
  assert.deepEqual(await fetchMovieByItemKey('future-movie'), { movieId: 'future', name: 'Future Movie', nearestDate: '2026-11-20' });
});

test('the seat-link branch resolves the movie through the link cinema', async (t) => {
  movieMetaCache.clear();
  const catalogueCalls = [];
  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.includes('api.telegram.org')) return { data: { ok: true, result: { message_id: 1 } } };
    if (url.endsWith('moviesession_getcinemamovies')) {
      catalogueCalls.push(payload.cinemaid);
      return { data: { results: { movieidlist: payload.cinemaid === 'OTHER' ? ['m1'] : [] } } };
    }
    if (url.endsWith('moviesession_get')) return { data: { results: { movies: [{ recid: 'm1', name: 'Only There', itemkey: 'only-there' }] } } };
    return { data: {} };
  });
  const handlers = require('../src/handlers.js');

  await handlers.handleSmartInput('https://www.tgv.com.my/select-seats/only-there/2026-11-06/OTHER/159681');

  assert.deepEqual(catalogueCalls, ['OTHER'], 'the seat-link lookup must use the cinema from the URL');
});

test('a plain search for an advance-selling movie lists that future date, not today', async (t) => {
  movieMetaCache.clear();
  const sessionCalls = [];
  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.includes('api.telegram.org')) return { data: { ok: true, result: { message_id: 1 } } };
    if (url.endsWith('moviesession_getcinemamovies')) return { data: { results: { movieidlist: ['m1'] } } };
    if (url.endsWith('moviesession_get')) {
      sessionCalls.push(payload.businessdate);
      return payload.businessdate === '2026-11-20'
        ? { data: { results: { movies: [{ recid: 'm1', name: 'Future Movie', itemkey: 'future-movie' }], businessday: { cinemas: [{ movies: [{ experiences: [{ sessions: [{ sessionid: 999, screenname: 'H1', showtimemy: '2026-11-20T20:30:00' }] }] }] }] } } } }
        : { data: { results: { movies: null } } };
    }
    if (url.endsWith('moviesession_getnearestsessiondate')) return { data: { results: { sessionfound: true, showtimemy: '2026-11-20T16:00:00' } } };
    return { data: {} };
  });
  const handlers = require('../src/handlers.js');

  await handlers.handleSmartInput('future movie');

  assert.ok(sessionCalls.includes('2026-11-20'), 'the session listing must query the nearest date: ' + sessionCalls.join(','));
});

test('a failed save is retried on a later cycle with no new state change', async (t) => {
  const writes = [];
  let failFirst = true;
  t.mock.method(fs, 'writeFileSync', (file, data) => {
    if (failFirst) throw new Error('EISDIR');
    writes.push(data);
  });
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  let aOpen = false;
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) return { data: { ok: true, result: {} } };
    return { data: { results: { tickets: [
      aOpen ? { ticketTypeCode: '5785', quantityAvailablePerOrder: 2, description: 'A', priceInCents: 600, longDescription: '' } : { ticketTypeCode: '5785', quantityAvailablePerOrder: 0, description: 'A', priceInCents: 600, longDescription: "Today's Promotion Limit Reached" }
    ] } } };
  });
  const sub = { sessionId: '90000013', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 0 };
  monitor.setSubscriptions([sub]);
  t.after(() => monitor.setSubscriptions([]));

  aOpen = true;
  await monitor.runProbeCycle(); // alert delivered, save fails
  assert.equal(writes.length, 0);

  // State stays identical this cycle (aOpen still true, already delivered):
  // only the pending flag may force the save.
  failFirst = false;
  await monitor.runProbeCycle();
  assert.equal(writes.length, 1, 'the pending save retries on the next cycle');
  await monitor.runProbeCycle(); // flag cleared: no further writes
  assert.equal(writes.length, 1);
});

// --- dashboard bounded concurrency & Map lookup ---------------------------------

const { sendRealtimeDashboard } = require('../src/views.js');

test('sendRealtimeDashboard bounds concurrent ticket fetches to at most 6 in flight', async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  let tgvCalls = 0;
  const sent = [];

  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.includes('api.telegram.org')) {
      sent.push({ method: url.split('/').pop(), payload });
      return { data: { ok: true, result: { message_id: 1 } } };
    }
    tgvCalls++;
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await new Promise((r) => setTimeout(r, 15));
    inFlight--;
    return {
      data: {
        results: {
          tickets: [
            { ticketTypeCode: '5785', description: 'Promo', priceInCents: 1000, quantityAvailablePerOrder: 20, longDescription: '' }
          ]
        }
      }
    };
  });

  const subs = Array.from({ length: 15 }, (_, i) => ({
    sessionId: String(910000 + i),
    cinemaId: 'VIV',
    movieTitle: `Movie ${i}`,
    showTime: '20:30',
    areaCategory: '0000000009',
    targetCodes: ['5785'],
    targetDetails: {},
    alerted: false,
    alertedCodes: [],
    failCount: 0
  }));
  monitor.setSubscriptions(subs);
  t.after(() => monitor.setSubscriptions([]));

  await sendRealtimeDashboard();

  assert.equal(tgvCalls, 15, 'every subscription must be fetched once');
  assert.equal(inFlight, 0, 'all fetches must settle before dashboard returns');
  assert.equal(maxInFlight, 6, 'concurrent fetches must use and respect the 6-worker cap');
  const fullText = sent.map((m) => m.payload.text).join('\n');
  for (let i = 0; i < 15; i++) {
    assert.ok(fullText.includes(`9100${String(i).padStart(2, '0')}`), `missing session ${i}`);
  }
});

test('sendRealtimeDashboard preserves subscription order when fetches resolve out of order', async (t) => {
  const resolveOrder = [];
  const sent = [];
  // Earlier sessions finish slower so the pool completes out of subscription order.
  const delays = { 920000: 60, 920001: 45, 920002: 30, 920003: 15, 920004: 5, 920005: 0, 920006: 20, 920007: 5 };

  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.includes('api.telegram.org')) {
      sent.push({ method: url.split('/').pop(), payload });
      return { data: { ok: true, result: { message_id: 1 } } };
    }
    const sid = String(payload.sessionid);
    await new Promise((r) => setTimeout(r, delays[sid] ?? 0));
    resolveOrder.push(sid);
    return {
      data: {
        results: {
          tickets: [
            { ticketTypeCode: '5785', description: `Ticket ${sid}`, priceInCents: 1000, quantityAvailablePerOrder: 20, longDescription: '' }
          ]
        }
      }
    };
  });

  const subs = Array.from({ length: 8 }, (_, i) => ({
    sessionId: String(920000 + i),
    cinemaId: 'VIV',
    movieTitle: `OrderMovie-${i}`,
    showTime: `1${i}:00`,
    areaCategory: '0000000009',
    targetCodes: ['5785'],
    targetDetails: {},
    alerted: false,
    alertedCodes: [],
    failCount: 0
  }));
  monitor.setSubscriptions(subs);
  t.after(() => monitor.setSubscriptions([]));

  await sendRealtimeDashboard();

  assert.notDeepEqual(
    resolveOrder,
    subs.map((s) => s.sessionId),
    'test setup must resolve out of order to verify ordering preservation'
  );
  const fullText = sent.map((m) => m.payload.text).join('\n');
  let prevPos = -1;
  for (let i = 0; i < subs.length; i++) {
    const pos = fullText.indexOf(`《OrderMovie-${i}》`);
    assert.ok(pos > prevPos, `OrderMovie-${i} must appear after OrderMovie-${i - 1}`);
    prevPos = pos;
  }
});

test('sendRealtimeDashboard handles mixed success/error subs and preserves first-match lookup on duplicate codes', async (t) => {
  const sent = [];

  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.includes('api.telegram.org')) {
      sent.push({ method: url.split('/').pop(), payload });
      return { data: { ok: true, result: { message_id: 77 } } };
    }
    const sid = String(payload.sessionid);
    if (sid === '930001') {
      return {
        data: {
          results: {
            tickets: [
              { ticketTypeCode: '5785', description: 'First & <Best>', priceInCents: 600, quantityAvailablePerOrder: 2, longDescription: '' },
              { ticketTypeCode: '5785', description: 'Duplicate Ignored', priceInCents: 9900, quantityAvailablePerOrder: 0, longDescription: "Today's Promotion Limit Reached" }
            ]
          }
        }
      };
    }
    if (sid === '930002') {
      throw new Error('upstream <503>');
    }
    return {
      data: {
        results: {
          tickets: [
            { ticketTypeCode: '5759', description: 'Sold Out Promo', priceInCents: 1200, quantityAvailablePerOrder: 20, longDescription: "Today's Promotion Limit Reached" }
          ]
        }
      }
    };
  });

  monitor.setSubscriptions([
    { sessionId: '930001', cinemaId: 'VIV', movieTitle: 'Sub A', showTime: '18:00', areaCategory: '0000000009', targetCodes: ['5785', '9999'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 0 },
    { sessionId: '930002', cinemaId: 'VIV', movieTitle: 'Sub B', showTime: '19:00', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 0 },
    { sessionId: '930003', cinemaId: 'VIV', movieTitle: 'Sub C', showTime: '20:00', areaCategory: '0000000009', targetCodes: ['5759'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 0 }
  ]);
  t.after(() => monitor.setSubscriptions([]));

  await sendRealtimeDashboard(77);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'editMessageText');
  assert.equal(sent[0].payload.message_id, 77);
  assert.equal(sent[0].payload.reply_markup.inline_keyboard[0][0].callback_data, 'refresh_dashboard');

  const text = sent[0].payload.text;
  assert.ok(text.includes('<b>First &amp; &lt;Best&gt;</b> (RM6): 🟢 <b>有票可抢</b>\n'), 'first matching ticket wins and is HTML-escaped');
  assert.ok(!text.includes('Duplicate Ignored'), 'later duplicate ticket code must not overwrite the first match');
  assert.ok(text.includes('<code>9999</code>: <i>未在售/已下架</i>\n'), 'missing code renders unavailable notice');
  assert.ok(text.includes('<i>请求失败: upstream &lt;503&gt;</i>\n'), 'failing sub renders escaped error block');
  assert.ok(text.includes('<b>Sold Out Promo</b> (RM12): 🔴 额度已尽\n'), 'subsequent healthy sub still renders accurately');

  const posA = text.indexOf('《Sub A》');
  const posB = text.indexOf('《Sub B》');
  const posC = text.indexOf('《Sub C》');
  assert.ok(posA >= 0 && posA < posB && posB < posC, 'rendered blocks must stay in subscription order');
});

// --- catalogue cache, bounded fan-out, and sessions snapshot reuse --------------

const { fetchMovieSessions, getTodayBusinessDate } = require('../src/tgv-api.js');

test('warm fetchMovieByItemKey hits namespaced cache with zero network calls and clears via movieMetaCache.clear()', async (t) => {
  movieMetaCache.clear();
  t.after(() => movieMetaCache.clear());

  let networkCalls = 0;
  t.mock.method(axios, 'post', async (url, payload) => {
    networkCalls++;
    if (url.endsWith('moviesession_getcinemamovies')) {
      return { data: { results: { movieidlist: ['m-today', 'm-future'] } } };
    }
    if (url.endsWith('moviesession_getnearestsessiondate')) {
      return { data: { results: { sessionfound: true, showtimemy: '2026-12-30T16:00:00' } } };
    }
    if (url.endsWith('moviesession_get')) {
      if (payload.movieid === 'm-today') {
        return { data: { results: { movies: [{ recid: 'm-today', name: 'Today Film', itemkey: 'today-film' }] } } };
      }
      if (payload.businessdate === '2026-12-30') {
        return { data: { results: { movies: [{ recid: 'm-future', name: 'Future Film', itemkey: 'future-film' }] } } };
      }
      return { data: { results: { movies: null } } };
    }
    return { data: {} };
  });

  // Cold lookup for advance-selling movie populates ids, today meta, nearestDate, and future meta.
  assert.deepEqual(
    await fetchMovieByItemKey('future-film', 'VIV'),
    { movieId: 'm-future', name: 'Future Film', nearestDate: '2026-12-30' }
  );
  assert.equal(networkCalls, 5); // 1 ids + 2 today metas + 1 nearest + 1 future meta

  // Warm lookups for both showing and advance-selling movies make zero network calls.
  networkCalls = 0;
  assert.deepEqual(await fetchMovieByItemKey('today-film', 'VIV'), { movieId: 'm-today', name: 'Today Film' });
  assert.deepEqual(
    await fetchMovieByItemKey('future-film', 'VIV'),
    { movieId: 'm-future', name: 'Future Film', nearestDate: '2026-12-30' }
  );
  assert.equal(networkCalls, 0, 'warm catalogue lookups must make zero network calls');

  // Clearing movieMetaCache wipes ids, meta, nearest, and sessions caches together.
  movieMetaCache.clear();
  assert.equal(movieMetaCache.size, 0);
  await fetchMovieByItemKey('future-film', 'VIV');
  assert.equal(networkCalls, 5, 'after movieMetaCache.clear(), ids + meta + nearest must re-fetch');
});

test('empty or failed fetchMovieIds and fetchNearestDate responses are never cached', async (t) => {
  movieMetaCache.clear();
  t.after(() => movieMetaCache.clear());

  let idsAttempt = 0;
  let nearestAttempt = 0;
  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.endsWith('moviesession_getcinemamovies')) {
      idsAttempt++;
      if (idsAttempt === 1) throw new Error('network error');
      if (idsAttempt === 2) return { data: { results: { movieidlist: [] } } };
      return { data: { results: { movieidlist: ['m-future'] } } };
    }
    if (url.endsWith('moviesession_getnearestsessiondate')) {
      nearestAttempt++;
      if (nearestAttempt === 1) throw new Error('timeout');
      if (nearestAttempt === 2) return { data: { results: {} } };
      return { data: { results: { sessionfound: true, showtimemy: '2026-12-30T18:00:00' } } };
    }
    if (url.endsWith('moviesession_get')) {
      if (payload.businessdate === '2026-12-30') {
        return { data: { results: { movies: [{ recid: 'm-future', name: 'Future', itemkey: 'future' }] } } };
      }
      return { data: { results: { movies: null } } };
    }
    return { data: {} };
  });

  // Attempt 1: ids throws -> null, NOT cached.
  assert.equal(await fetchMovieByItemKey('future', 'VIV'), null);
  // Attempt 2: ids returns [] -> null, NOT cached.
  assert.equal(await fetchMovieByItemKey('future', 'VIV'), null);
  // Attempt 3: ids succeeds (cached), nearest throws -> null, nearest NOT cached.
  assert.equal(await fetchMovieByItemKey('future', 'VIV'), null);
  // Attempt 4: ids hit cache, nearest returns null -> null, nearest NOT cached.
  assert.equal(await fetchMovieByItemKey('future', 'VIV'), null);
  // Attempt 5: ids hit cache, nearest succeeds -> resolved!
  assert.deepEqual(
    await fetchMovieByItemKey('future', 'VIV'),
    { movieId: 'm-future', name: 'Future', nearestDate: '2026-12-30' }
  );
  assert.equal(idsAttempt, 3, 'ids retried after error and empty list, then cached once non-empty');
  assert.equal(nearestAttempt, 3, 'nearestDate retried after error and null, then cached once resolved');
});

test('catalogue cache sweeps expired entries before FIFO-evicting live ones and refreshes key order', async (t) => {
  movieMetaCache.clear();
  t.after(() => movieMetaCache.clear());

  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);

  // Fill to capacity (500): 1 expired entry at the head, 498 live entries, 1 target live entry.
  movieMetaCache.set('expired-head', { expires: now - 1, value: 'stale' });
  movieMetaCache.set('live-oldest', { expires: now + 600_000, value: 'keep-me' });
  for (let i = 0; i < 498; i++) {
    movieMetaCache.set(`live-${i}`, { expires: now + 600_000, value: i });
  }
  assert.equal(movieMetaCache.size, 500);

  t.mock.method(axios, 'post', async (url) => {
    if (url.endsWith('moviesession_getcinemamovies')) {
      return { data: { results: { movieidlist: ['m1'] } } };
    }
    if (url.endsWith('moviesession_get')) {
      return { data: { results: { movies: [{ recid: 'm1', name: 'One', itemkey: 'one' }] } } };
    }
    return { data: {} };
  });

  // Inserting `ids:VIV` at capacity 500 must sweep `expired-head` instead of evicting `live-oldest`.
  // Then inserting `meta:m1_VIV_...` at capacity 500 evicts `live-oldest`.
  await fetchMovieByItemKey('one', 'VIV');
  assert.equal(movieMetaCache.has('expired-head'), false, 'expired entry swept on capacity');
  assert.equal(movieMetaCache.has('ids:VIV'), true);
  assert.equal(movieMetaCache.size, 500);

  // Refreshing a live key moves it to the tail so it survives subsequent FIFO eviction.
  movieMetaCache.clear();
  const today = getTodayBusinessDate();
  const sessionKey = `sessions:m1_VIV_${today}`;
  movieMetaCache.set(sessionKey, { expires: now + 15_000, value: { movieName: 'Old', businessDate: today, sessions: [] } });
  for (let i = 0; i < 498; i++) {
    movieMetaCache.set(`pad-${i}`, { expires: now + 600_000, value: i });
  }
  t.mock.method(axios, 'post', async (url) => {
    if (url.endsWith('moviesession_getcinemamovies')) {
      return { data: { results: { movieidlist: ['m1'] } } };
    }
    if (url.endsWith('moviesession_get')) {
      return { data: { results: { movies: [{ recid: 'm1', name: 'One', itemkey: 'one' }], businessday: { cinemas: [] } } } };
    }
    return { data: {} };
  });
  // `fetchMovieMeta` refreshes live `sessionKey` (delete-before-set) while adding `ids:VIV` and `meta:...`,
  // so `pad-0` is FIFO-evicted instead of the refreshed `sessionKey`.
  await fetchMovieByItemKey('one', 'VIV');
  assert.equal(movieMetaCache.has(sessionKey), true, 'refreshed live key must survive FIFO eviction');
  assert.equal(movieMetaCache.has('pad-0'), false, 'un-refreshed oldest entry is FIFO-evicted instead');
  const keys = [...movieMetaCache.keys()];
  assert.ok(keys.indexOf(sessionKey) > keys.indexOf('pad-497'), 'refreshed live key moved to the tail');
});

test('fetchMovieByItemKey populates a 15s sessions snapshot reused by fetchMovieSessions, without poisoning on movies: null', async (t) => {
  movieMetaCache.clear();
  t.after(() => movieMetaCache.clear());

  let now = 2_000_000;
  t.mock.method(Date, 'now', () => now);

  let sessionGetCalls = 0;
  const today = getTodayBusinessDate();
  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.endsWith('moviesession_getcinemamovies')) {
      return { data: { results: { movieidlist: ['m-today', 'm-null'] } } };
    }
    if (url.endsWith('moviesession_get')) {
      sessionGetCalls++;
      if (payload.movieid === 'm-today') {
        return {
          data: {
            results: {
              movies: [{ recid: 'm-today', name: 'Snapshot Movie', itemkey: 'snapshot-movie' }],
              businessday: {
                cinemas: [{
                  movies: [{
                    experiences: [{
                      sessions: [{ sessionid: 55501, screenname: 'Hall 3', showtimemy: `${today}T20:15:00` }]
                    }]
                  }]
                }]
              }
            }
          }
        };
      }
      return { data: { results: { movies: null } } };
    }
    return { data: {} };
  });

  const found = await fetchMovieByItemKey('snapshot-movie', 'VIV');
  assert.deepEqual(found, { movieId: 'm-today', name: 'Snapshot Movie' });
  assert.equal(sessionGetCalls, 2);

  // Within 15s, fetchMovieSessions reuses the parsed snapshot with zero extra HTTP calls.
  now += 10_000;
  const cachedSessions = await fetchMovieSessions('m-today', 'VIV', today);
  assert.equal(sessionGetCalls, 2, 'must reuse 15s sessions snapshot from fetchMovieMeta');
  assert.deepEqual(cachedSessions, {
    movieName: 'Snapshot Movie',
    businessDate: today,
    sessions: [{ sessionId: '55501', screen: 'Hall 3', time: '20:15', showTimeMy: `${today}T20:15:00` }]
  });

  // movies: null must NOT poison the sessions cache for m-null.
  await fetchMovieSessions('m-null', 'VIV', today);
  assert.equal(sessionGetCalls, 3, 'movies: null must not populate the sessions snapshot cache');

  // After 15s TTL expires, fetchMovieSessions fetches fresh data from TGV.
  now += 6_000; // total 16s since initial fetch
  await fetchMovieSessions('m-today', 'VIV', today);
  assert.equal(sessionGetCalls, 4, 'sessions snapshot must expire after 15s');
});

test('fetchMovieByItemKey bounds concurrent fan-out to 6 in-flight requests', async (t) => {
  movieMetaCache.clear();
  t.after(() => movieMetaCache.clear());

  const ids = Array.from({ length: 18 }, (_, i) => `m-${i}`);
  let inFlight = 0;
  let maxInFlight = 0;

  t.mock.method(axios, 'post', async (url, payload) => {
    if (url.endsWith('moviesession_getcinemamovies')) {
      return { data: { results: { movieidlist: ids } } };
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;

    if (url.endsWith('moviesession_getnearestsessiondate')) {
      return { data: { results: { sessionfound: true, showtimemy: '2026-12-30T19:00:00' } } };
    }
    if (url.endsWith('moviesession_get')) {
      if (payload.businessdate === '2026-12-30') {
        return { data: { results: { movies: [{ recid: payload.movieid, name: `Movie ${payload.movieid}`, itemkey: payload.movieid }] } } };
      }
      return { data: { results: { movies: null } } };
    }
    return { data: {} };
  });

  const res = await fetchMovieByItemKey('m-17', 'VIV');
  assert.deepEqual(res, { movieId: 'm-17', name: 'Movie m-17', nearestDate: '2026-12-30' });
  assert.ok(maxInFlight >= 2 && maxInFlight <= 6, `expected bounded fan-out in [2, 6], saw ${maxInFlight}`);
});

// --- hot-path KL date/time formatters & escapeHtml ------------------------------

const { formatKlDate, formatKlTime } = require('../src/util.js');

test('formatKlDate matches toLocaleDateString(en-CA, KL) across midnight and year boundaries', () => {
  const edges = [
    new Date('2026-12-31T15:59:59Z'), // 2026-12-31 23:59:59 MYT
    new Date('2026-12-31T16:00:00Z'), // 2027-01-01 00:00:00 MYT
    new Date('2026-01-01T00:00:00Z'),
    new Date('2026-06-15T15:59:59Z'),
    new Date('2026-06-15T16:00:00Z')
  ];
  for (let h = 0; h < 24; h++) {
    edges.push(new Date(Date.UTC(2026, 11, 25, h, 30, 0)));
  }
  for (const d of edges) {
    assert.equal(
      formatKlDate(d),
      d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' }),
      d.toISOString()
    );
  }
  assert.equal(formatKlDate(new Date('2026-12-31T15:59:59Z')), '2026-12-31');
  assert.equal(formatKlDate(new Date('2026-12-31T16:00:00Z')), '2027-01-01');
  assert.match(formatKlDate(), /^\d{4}-\d{2}-\d{2}$/);
});

test('formatKlTime matches toLocaleTimeString(zh-CN, KL) across all 24 hours including midnight edges', () => {
  for (let h = 0; h < 24; h++) {
    for (const [m, s] of [[0, 0], [5, 6], [8, 7], [59, 59]]) {
      const d = new Date(Date.UTC(2026, 11, 25, (h - 8 + 24) % 24, m, s));
      assert.equal(
        formatKlTime(d),
        d.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Kuala_Lumpur' }),
        `KL ${h}:${m}:${s}`
      );
    }
  }
  assert.equal(formatKlTime(new Date('2026-12-25T16:00:00Z')), '00:00:00');
  assert.equal(formatKlTime(new Date('2026-12-25T20:05:06Z')), '04:05:06');
  assert.equal(formatKlTime(new Date('2026-12-25T15:59:59Z')), '23:59:59');
  assert.match(formatKlTime(), /^\d{2}:\d{2}:\d{2}$/);
});

test('escapeHtml handles nullish, primitives, clean strings, HTML entities, and Chinese/emoji text', () => {
  const { escapeHtml } = monitor;
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(''), '');
  assert.equal(escapeHtml(0), '0');
  assert.equal(escapeHtml(false), 'false');
  assert.equal(escapeHtml(42), '42');
  assert.equal(escapeHtml('Standard Adult Deluxe Hall 1'), 'Standard Adult Deluxe Hall 1');
  assert.equal(escapeHtml('🎬 电影 《哪吒》 20:30'), '🎬 电影 《哪吒》 20:30');
  assert.equal(escapeHtml(`O'Brien "quoted"`), `O'Brien "quoted"`);
  assert.equal(escapeHtml('&amp; <b>a & c > d</b>'), '&amp;amp; &lt;b&gt;a &amp; c &gt; d&lt;/b&gt;');
  assert.equal(escapeHtml('🎬 <b>A & B</b> > C'), '🎬 &lt;b&gt;A &amp; B&lt;/b&gt; &gt; C');
});

// --- two-phase bounded concurrency in runProbeCycle -----------------------------

test('runProbeCycle bounds concurrent ticket fetches to 6 across 18 subscriptions', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});

  let inFlight = 0;
  let maxInFlight = 0;
  let totalCalls = 0;
  t.mock.method(axios, 'post', async (url) => {
    if (url.includes('api.telegram.org')) return { data: { ok: true, result: {} } };
    totalCalls++;
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await new Promise((r) => setTimeout(r, 10));
    inFlight--;
    return { data: { success: true, results: { tickets: [] } } };
  });

  const subs = [];
  for (let i = 0; i < 18; i++) {
    subs.push({
      sessionId: String(910000 + i),
      cinemaId: 'VIV',
      movieTitle: `Movie ${i}`,
      showTime: '20:30',
      areaCategory: '0000000009',
      targetCodes: ['5785'],
      alertedCodes: [],
      alerted: false,
      failCount: 0
    });
  }
  monitor.setSubscriptions(subs);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();

  assert.equal(totalCalls, 18, 'every subscription is fetched once');
  assert.equal(maxInFlight, 6, 'in-flight fetches must use and respect the concurrency cap of 6');
});

test('runProbeCycle: a slow fetch does not block unrelated subs and Phase 2 preserves snapshot order', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});

  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const finishedFetches = [];
  const alertOrder = [];

  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) {
      const m = String(data.text).match(/场次: <code>(\d+)<\/code>/);
      if (m) alertOrder.push(m[1]);
      return { data: { ok: true, result: {} } };
    }
    const sid = data.sessionid;
    if (sid === '920009') {
      await slowGate;
    } else {
      await new Promise((r) => setTimeout(r, 2));
    }
    finishedFetches.push(sid);
    const hasAlert = sid === '920009' || sid === '920000';
    return {
      data: {
        success: true,
        results: {
          tickets: hasAlert
            ? [{ ticketTypeCode: '5785', description: 'Promo', priceInCents: 600, quantityAvailablePerOrder: 20, longDescription: '' }]
            : []
        }
      }
    };
  });

  const subs = [];
  for (let i = 0; i < 10; i++) {
    subs.push({
      sessionId: String(920000 + i),
      cinemaId: 'VIV',
      movieTitle: `Movie ${i}`,
      showTime: '20:30',
      areaCategory: '0000000009',
      targetCodes: ['5785'],
      alertedCodes: [],
      alerted: false,
      failCount: 0
    });
  }
  monitor.setSubscriptions(subs);
  t.after(() => monitor.setSubscriptions([]));

  const cyclePromise = monitor.runProbeCycle();

  // Wait until all 9 fast fetches complete while 920009 is still blocked.
  const deadline = Date.now() + 2000;
  while (finishedFetches.length < 9 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(finishedFetches.length, 9, 'all 9 unrelated subs finish fetching despite 1 hanging fetch');
  assert.ok(!finishedFetches.includes('920009'), 'slow fetch is still pending');

  releaseSlow();
  await cyclePromise;

  assert.equal(finishedFetches.length, 10);
  // Snapshot is reversed ([920009, ..., 920000]), so 920009 alerts before 920000.
  assert.deepEqual(alertOrder, ['920009', '920000']);
});

test('runProbeCycle: async /del during fetch phase prevents queued fetches, alerts, strikes, and removal notices', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});

  const gates = new Map();
  const fetchedIds = [];
  const sends = [];

  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) {
      sends.push(data.text);
      return { data: { ok: true, result: {} } };
    }
    const sid = data.sessionid;
    fetchedIds.push(sid);
    await new Promise((resolve) => gates.set(sid, resolve));
    if (sid === '930006') {
      return { data: { success: false, error: { code: 'EX-V', message: 'Invalid session' } } };
    }
    if (sid === '930007' || sid === '930005') {
      return {
        data: {
          success: true,
          results: {
            tickets: [{ ticketTypeCode: '5785', description: 'Promo', priceInCents: 600, quantityAvailablePerOrder: 20, longDescription: '' }]
          }
        }
      };
    }
    return { data: { success: true, results: { tickets: [] } } };
  });

  // 8 subs: snapshot is [930007, 930006, 930005, 930004, 930003, 930002, 930001, 930000].
  // Pool size 6 starts 930007..930002 immediately; 930001 and 930000 wait in queue.
  const subs = [];
  for (let i = 0; i < 8; i++) {
    subs.push({
      sessionId: String(930000 + i),
      cinemaId: 'VIV',
      movieTitle: `Movie ${i}`,
      showTime: '20:30',
      areaCategory: '0000000009',
      targetCodes: ['5785'],
      alertedCodes: [],
      alerted: false,
      failCount: i === 6 ? 14 : 0
    });
  }
  const deadDeletedSub = subs[6];
  const alertDeletedSub = subs[7];
  monitor.setSubscriptions(subs);
  t.after(() => monitor.setSubscriptions([]));

  const cyclePromise = monitor.runProbeCycle();

  // Wait for first 6 fetches to enter axios.post.
  assert.equal(fetchedIds.length, 6);

  // /del removes in-flight 930007 (would alert), in-flight 930006 (14 strikes + EX-V),
  // and queued 930000 (not fetched yet).
  monitor.setSubscriptions(
    monitor.getSubscriptions().filter((s) => !['930007', '930006', '930000'].includes(s.sessionId))
  );

  // Release all in-flight and subsequent queued fetches.
  for (let pass = 0; pass < 3; pass++) {
    for (const [sid, resolve] of [...gates.entries()]) {
      gates.delete(sid);
      resolve();
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  await cyclePromise;

  assert.ok(!fetchedIds.includes('930000'), 'queued sub deleted before its fetch slot must not be fetched');
  assert.ok(fetchedIds.includes('930001'), 'remaining queued sub is still fetched');
  assert.equal(sends.length, 1, 'only the surviving alertable sub (930005) notifies');
  assert.ok(sends[0].includes('930005'));
  assert.equal(alertDeletedSub.alerted, false, 'deleted sub must not be marked alerted');
  assert.equal(deadDeletedSub.failCount, 14, 'deleted dead sub must not earn a 15th strike');
});

test('runProbeCycle: /del during Phase 2 notify prevents later alerts, strikes, and removal notices', async (t) => {
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});

  const sends = [];
  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) {
      sends.push(data.text);
      // While C's alert send is in flight, /del removes B (alertable) and A (15th EX-V strike).
      if (sends.length === 1) {
        monitor.setSubscriptions(monitor.getSubscriptions().filter((s) => s.sessionId === '940003'));
      }
      return { data: { ok: true, result: {} } };
    }
    if (data.sessionid === '940001') {
      return { data: { success: false, error: { code: 'EX-V', message: 'Invalid session' } } };
    }
    return {
      data: {
        success: true,
        results: {
          tickets: [{ ticketTypeCode: '5785', description: 'Promo', priceInCents: 600, quantityAvailablePerOrder: 20, longDescription: '' }]
        }
      }
    };
  });

  const subA = { sessionId: '940001', cinemaId: 'VIV', movieTitle: 'A', showTime: '20:00', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 14 };
  const subB = { sessionId: '940002', cinemaId: 'VIV', movieTitle: 'B', showTime: '20:15', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 0 };
  const subC = { sessionId: '940003', cinemaId: 'VIV', movieTitle: 'C', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 0 };
  monitor.setSubscriptions([subA, subB, subC]);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();

  assert.equal(sends.length, 1, 'only C sends before /del removes B and A');
  assert.ok(sends[0].includes('940003'));
  assert.equal(subC.alerted, true);
  assert.equal(subB.alerted, false, 'B deleted mid-notify must not alert');
  assert.equal(subA.failCount, 14, 'A deleted mid-notify must not earn a strike or removal notice');
});

test('runProbeCycle: dedup, re-arming, 15-strike removal, and outage pause hold under out-of-order concurrent fetches', async (t) => {
  const writes = [];
  t.mock.method(fs, 'writeFileSync', (file, data) => writes.push(JSON.parse(data)));
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});

  let cycle = 1;
  const sends = [];
  let inFlightSend = 0;
  let maxConcurrentSends = 0;

  // Deliberately stagger fetch delays so lower-index subs finish fetching before higher-index subs.
  const delays = { '950001': 1, '950002': 3, '950003': 6, '950004': 10, '950005': 14, '950006': 18 };
  const openTicket = [{ ticketTypeCode: '5785', description: 'Promo & <Deal>', priceInCents: 600, quantityAvailablePerOrder: 20, longDescription: '' }];
  const soldOutTicket = [{ ticketTypeCode: '5785', description: 'Promo & <Deal>', priceInCents: 600, quantityAvailablePerOrder: 20, longDescription: "Today's Promotion Limit Reached" }];

  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) {
      inFlightSend++;
      if (inFlightSend > maxConcurrentSends) maxConcurrentSends = inFlightSend;
      sends.push(data.text);
      await new Promise((r) => setTimeout(r, 5));
      inFlightSend--;
      return { data: { ok: true, result: {} } };
    }
    const sid = data.sessionid;
    await new Promise((r) => setTimeout(r, delays[sid] || 1));
    if (sid === '950001') {
      // Outage: network timeout must pause strikes at 14.
      throw Object.assign(new Error('timeout of 8000ms exceeded'), { code: 'ECONNABORTED' });
    }
    if (sid === '950002') {
      // Dead session: 15th EX-V strike removes sub.
      return { data: { success: false, error: { code: 'EX-V', message: 'Invalid session' } } };
    }
    if (sid === '950003') {
      // Sold out in cycle 1 (re-arms), reopens in cycle 2.
      return { data: { success: true, results: { tickets: cycle === 1 ? soldOutTicket : openTicket } } };
    }
    // 950004 (already alerted), 950005 (fresh), 950006 (fresh) are open in both cycles.
    return { data: { success: true, results: { tickets: openTicket } } };
  });

  const subs = [
    { sessionId: '950001', cinemaId: 'VIV', movieTitle: 'Outage', showTime: '18:00', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 14 },
    { sessionId: '950002', cinemaId: 'VIV', movieTitle: 'Dead', showTime: '18:30', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 14 },
    { sessionId: '950003', cinemaId: 'VIV', movieTitle: 'Rearm', showTime: '19:00', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: ['5785'], alerted: true, failCount: 0 },
    { sessionId: '950004', cinemaId: 'VIV', movieTitle: 'Dedup', showTime: '19:30', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: ['5785'], alerted: true, failCount: 0 },
    { sessionId: '950005', cinemaId: 'VIV', movieTitle: 'Fresh1', showTime: '20:00', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 0 },
    { sessionId: '950006', cinemaId: 'VIV', movieTitle: 'Fresh2', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], alertedCodes: [], alerted: false, failCount: 0 }
  ];
  monitor.setSubscriptions(subs);
  t.after(() => monitor.setSubscriptions([]));

  await monitor.runProbeCycle();

  assert.equal(maxConcurrentSends, 1, 'Telegram notifications must remain strictly sequential');
  assert.equal(sends.length, 3, '2 fresh alerts + 1 dead-session removal notice');
  // Snapshot order: 950006 alert -> 950005 alert -> 950002 removal notice.
  assert.ok(sends[0].includes('950006') && sends[0].includes('Promo &amp; &lt;Deal&gt;'));
  assert.ok(sends[1].includes('950005'));
  assert.ok(sends[2].includes('场次自动失效提醒') && sends[2].includes('Dead'));
  assert.equal(writes.length, 1, 'single end-of-cycle persist');

  const remaining = monitor.getSubscriptions();
  assert.deepEqual(remaining.map((s) => s.sessionId), ['950001', '950003', '950004', '950005', '950006']);
  assert.equal(remaining.find((s) => s.sessionId === '950001').failCount, 14, 'outage paused strikes');
  assert.deepEqual(remaining.find((s) => s.sessionId === '950003').alertedCodes, [], 'sold-out sub re-armed');
  assert.equal(remaining.find((s) => s.sessionId === '950003').alerted, false);

  // Cycle 2: 950003 reopens and alerts; 950004/950005/950006 stay deduplicated; 950001 stays paused.
  cycle = 2;
  sends.length = 0;
  await monitor.runProbeCycle();

  assert.equal(sends.length, 1, 'only the reopened 950003 alerts in cycle 2');
  assert.ok(sends[0].includes('950003'));
  assert.equal(monitor.getSubscriptions().find((s) => s.sessionId === '950001').failCount, 14);
  assert.equal(writes.length, 2);
});
