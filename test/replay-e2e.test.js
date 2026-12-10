'use strict';

// Offline end-to-end replay: the bot's real fetch -> parse -> diff -> notify
// path runs against responses recorded from the live TGV API (npm run
// fixtures:record) and a fake Telegram server. Nothing here can reach the
// network or a real chat. The unit suites stub axios by hand; this one is what
// would have caught TGV retiring an endpoint or reshaping a payload.

require('./support/isolate-data-file.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { loadFixtures, startFakeTgv, startFakeTelegram } = require('./support/fakes.js');

const fx = loadFixtures();
const sellable = fx.sellable.response.results.tickets;
const target = sellable[0];
const movieName = fx.withSessions.response.results.movies[0].name;
const sessionId = fx.sellable.request.sessionid;

// The real "daily promo limit hit" shape: the per-order cap stays > 0 and only
// longDescription says sold out.
const soldOut = JSON.parse(JSON.stringify(fx.sellable.response));
soldOut.results.tickets[0].longDescription = "Today's Promotion Limit Reached";

let tgv;
let tg;
let tgvApi;
let probe;
let store;

test.before(async () => {
  tgv = await startFakeTgv(fx);
  tg = await startFakeTelegram();
  process.env.TGV_API_BASE = `${tgv.url}`;
  process.env.TG_API_BASE = tg.url;
  process.env.TG_BOT_TOKEN = 'test-token';
  process.env.TG_CHAT_ID = '4242';
  tgvApi = require('../src/tgv-api.js');
  probe = require('../src/probe.js');
  store = require('../src/store.js');
});

test.after(async () => {
  await tgv.close();
  await tg.close();
});

test('catalogue lookup and session listing parse the recorded TGV responses', async () => {
  const found = await tgvApi.fetchMovieByItemKey(movieName, 'VIV');
  assert.deepEqual(found, { movieId: fx.withSessions.request.movieid, name: movieName });

  const listed = await tgvApi.fetchMovieSessions(found.movieId, 'VIV');
  assert.equal(listed.movieName, movieName);
  const expected = [];
  for (const m of fx.withSessions.response.results.businessday.cinemas[0].movies) {
    for (const exp of m.experiences) for (const s of exp.sessions) expected.push(String(s.sessionid));
  }
  assert.ok(expected.length > 0);
  assert.deepEqual(listed.sessions.map((s) => s.sessionId), expected);
  assert.ok(listed.sessions.every((s) => /^\d{2}:\d{2}$/.test(s.time)), 'showtimes parse to HH:MM');
});

test('probe alerts once through fake Telegram when quota reopens, then stays quiet', async () => {
  store.setSubscriptions([{
    sessionId,
    cinemaId: 'VIV',
    movieTitle: movieName,
    showTime: '18:35',
    areaCategory: '0000000009,0000000027,0000000005',
    targetCodes: [String(target.ticketTypeCode)],
    targetDetails: {},
    alerted: false,
    alertedCodes: [],
    failCount: 0
  }]);
  const sends = () => tg.calls.filter((c) => c.method === 'sendMessage');

  tgv.state.tickets = soldOut;
  await probe.runProbeCycle();
  assert.equal(sends().length, 0, 'sold out (limit marker) must not alert even though the per-order cap is > 0');

  tgv.state.tickets = fx.sellable.response;
  await probe.runProbeCycle();
  assert.equal(sends().length, 1, 'quota reopening alerts exactly once');
  const { token, body } = sends()[0];
  assert.equal(token, 'test-token');
  assert.equal(body.chat_id, '4242');
  assert.equal(body.parse_mode, 'HTML');
  assert.match(body.text, /TGV 放票通知/);
  assert.ok(body.text.includes(`《${movieName}》`));
  assert.ok(body.text.includes(`<b>${target.description}</b>`));
  assert.ok(body.text.includes(`剩余: ${target.quantityAvailablePerOrder} 张 | RM${target.priceInCents / 100}`));
  assert.ok(body.text.includes(`<code>${sessionId}</code>`));
  assert.deepEqual(body.reply_markup, { inline_keyboard: [[{ text: '🔍 查看当前票况', callback_data: 'refresh_dashboard' }]] });

  await probe.runProbeCycle();
  assert.equal(sends().length, 1, 'no duplicate while the code stays on sale');

  const saved = JSON.parse(fs.readFileSync(process.env.TGV_DATA_FILE, 'utf8'));
  assert.deepEqual(saved[0].alertedCodes, [String(target.ticketTypeCode)], 'delivery is persisted to the temp state file');

  const requested = tgv.state.requests.filter((r) => r.endpoint === 'moviesession_gettickets').at(-1).body;
  assert.equal(requested.sessionid, sessionId);
  assert.equal(requested.areacategorycodes, '0000000009,0000000027,0000000005');
});

test('a dead session counts as a probe failure and sends nothing', async () => {
  const before = tg.calls.length;
  store.setSubscriptions([{
    sessionId: '1', cinemaId: 'VIV', movieTitle: 'Gone', showTime: '00:00',
    areaCategory: '0000000009,0000000027,0000000005',
    targetCodes: ['3988'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 0
  }]);
  await probe.runProbeCycle();
  assert.equal(store.getSubscriptions()[0].failCount, 1, 'EX-V from the recorded dead-session reply is a failure, not an empty list');
  assert.equal(tg.calls.length, before);
});
