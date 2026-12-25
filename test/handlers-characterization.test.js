'use strict';

// Characterization net for the three exported functions of src/handlers.js.
// Locks the CURRENT byte-exact behaviour against the unmodified src/ (baseline
// commit fdd2ed6). These tests intentionally codify quirks (e.g. the unsaved
// in-memory refresh in the duplicate-`sub` path). If a future refactor changes
// any string or side-effect below, that change must be deliberate.
//
// Every test mocks fs.writeFileSync first: src/store.js saveSubscriptions would
// otherwise rewrite the real subscriptions.json, which test/unit.test.js hashes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const axios = require('axios');

const { handleSmartInput, handleMessage, handleCallbackQuery } = require('../src/handlers.js');
const store = require('../src/store.js');
const { TG_CHAT_ID } = require('../src/config.js');
const { movieMetaCache } = require('../src/tgv-api.js');

// --- harness -----------------------------------------------------------------

// Snapshot + restore the live subscriptions array and the session cache so no
// test leaks state into the next one.
function isolate(t) {
  movieMetaCache.clear();
  const subs = store.getSubscriptions().slice();
  const cache = new Map(store.sessionCache);
  t.after(() => {
    store.setSubscriptions(subs);
    store.sessionCache.clear();
    for (const [k, v] of cache) store.sessionCache.set(k, v);
  });
}

// Mandatory: never let saveSubscriptions touch the real JSON file.
function mockWrites(t) {
  const writes = [];
  t.mock.method(fs, 'writeFileSync', (file, data) => {
    writes.push({ file, data });
  });
  // saveSubscriptions renames the tmp file over the live one; keep it off the real fs
  t.mock.method(fs, 'renameSync', () => {});
  return writes;
}

// Route axios.post by URL. Telegram calls are captured in `sent`; TGV calls are
// answered from `fixtures` keyed by the last path segment (e.g. movie_getbyitemkey).
function mockAxios(t, fixtures = {}) {
  const sent = [];
  const tgvEndpoints = [];
  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) {
      sent.push({ method: url.split('/').pop(), payload: data });
      return { data: { ok: true, result: { message_id: 1 } } };
    }
    if (url.includes('api.tgv.com.my')) {
      const endpoint = url.split('/').pop();
      tgvEndpoints.push(endpoint);
      if (Object.prototype.hasOwnProperty.call(fixtures, endpoint)) return fixtures[endpoint];
      return { data: { results: {} } };
    }
    return { data: {} };
  });
  return { sent, tgvEndpoints };
}

function lastSend(sent) {
  return sent[sent.length - 1];
}

// --- 1 -----------------------------------------------------------------------

// --- 2 -----------------------------------------------------------------------

// --- 3 -----------------------------------------------------------------------

// --- 4 -----------------------------------------------------------------------

// --- 5 -----------------------------------------------------------------------

test('handleMessage ignores a chat id that is not TG_CHAT_ID (no telegram, no tgv)', async (t) => {
  isolate(t);
  const { sent, tgvEndpoints } = mockAxios(t);
  mockWrites(t);
  const otherChatId = String(TG_CHAT_ID) === '999' ? '998' : '999';

  await handleMessage({ text: '/start', chat: { id: otherChatId } });

  assert.equal(sent.length, 0);
  assert.equal(tgvEndpoints.length, 0);
});

// --- 6 -----------------------------------------------------------------------

// --- 7 -----------------------------------------------------------------------

// --- 8 -----------------------------------------------------------------------

// Updated: the classifier no longer throws on a broken percent escape; the
// lookup simply misses and the card offers the quicksub button only.
test('malformed percent-encoding degrades to the lookup-miss card', async (t) => {
  isolate(t);
  mockWrites(t);
  const { sent, tgvEndpoints } = mockAxios(t, {
    moviesession_getcinemamovies: { data: { results: { movieidlist: [] } } }
  });

  await handleSmartInput('https://x/select-seats/%zz/2026-01-01/VIV/1');

  assert.equal(sent.length, 1);
  const buttons = sent[0].payload.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((b) => b.callback_data), ['quicksub|VIV|1']);
  assert.ok(tgvEndpoints.includes('moviesession_getcinemamovies'));
});

// --- 9 -----------------------------------------------------------------------

test('sub callback creates the exact subscription record, persists once and replies', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  const { sent } = mockAxios(t, {
    moviesession_gettickets: {
      data: {
        results: {
          tickets: [
            { ticketTypeCode: 5785, description: 'Promo A', priceInCents: 600, quantityAvailablePerOrder: 0 }
          ]
        }
      }
    }
  });
  store.setSubscriptions([]);

  await handleCallbackQuery({ id: '1', data: 'sub|VIV|157699|5785', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  assert.equal(writes.length, 1);
  const parsed = JSON.parse(writes[0].data);
  assert.deepEqual(parsed, [
    {
      sessionId: '157699',
      cinemaId: 'VIV',
      movieTitle: '电影',
      showTime: '',
      areaCategory: '0000000009,0000000027,0000000005',
      targetCodes: ['5785'],
      targetDetails: { 5785: { name: 'Promo A', price: 6 } },
      alerted: false,
      alertedCodes: [],
      failCount: 0
    }
  ]);
  assert.equal(
    Object.keys(parsed[0]).join(','),
    'sessionId,cinemaId,movieTitle,showTime,areaCategory,targetCodes,targetDetails,alerted,alertedCodes,failCount'
  );

  const answer = sent.find((c) => c.method === 'answerCallbackQuery');
  assert.equal(answer.payload.text, '已添加 Promo A');

  assert.equal(lastSend(sent).method, 'sendMessage');
  assert.equal(
    lastSend(sent).payload.text,
    '✅ <b>订阅成功！</b>\n电影: <b>《电影》</b>\n票种: <b>Promo A</b> (RM6)'
  );
});

// --- 10 ----------------------------------------------------------------------

test('sub callback duplicate target: no save, alert, but in-memory refresh is left unpersisted', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  const { sent } = mockAxios(t, {
    moviesession_gettickets: {
      data: {
        results: {
          tickets: [
            { ticketTypeCode: 5785, description: 'Promo A', priceInCents: 600, quantityAvailablePerOrder: 0 }
          ]
        }
      }
    }
  });
  store.setSubscriptions([
    {
      sessionId: '157699',
      cinemaId: 'VIV',
      movieTitle: 'STALE',
      showTime: '09:00',
      areaCategory: '0000000009',
      targetCodes: ['5785'],
      targetDetails: { 5785: { name: 'Old', price: 1 } },
      alerted: false,
      failCount: 0
    }
  ]);

  await handleCallbackQuery({ id: '1', data: 'sub|VIV|157699|5785', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  // Early return precedes saveSubscriptions: the refresh below is NOT persisted.
  assert.equal(writes.length, 0);
  const answer = sent.find((c) => c.method === 'answerCallbackQuery');
  assert.equal(answer.payload.text, '已在监控中');
  assert.equal(answer.payload.show_alert, true);
  // Locked quirk, updated with the F2 metadata guard: the placeholder refresh
  // ('电影' from a sessionCache miss) no longer overwrites the stored title.
  assert.equal(store.getSubscriptions()[0].movieTitle, 'STALE');
});

// --- 11 ----------------------------------------------------------------------

test('suball picks descriptionAlt PROMO plus hardcoded 6336 and persists exactly those codes', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  const { sent } = mockAxios(t, {
    moviesession_gettickets: {
      data: {
        results: {
          tickets: [
            { ticketTypeCode: 5785, description: 'A', descriptionAlt: 'PROMO X', priceInCents: 600 },
            { ticketTypeCode: 6336, description: 'B', priceInCents: 700 },
            { ticketTypeCode: 1234, description: 'C', priceInCents: 800 }
          ]
        }
      }
    }
  });
  store.setSubscriptions([]);

  await handleCallbackQuery({ id: '1', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  assert.equal(writes.length, 1);
  const parsed = JSON.parse(writes[0].data);
  assert.deepEqual(parsed[0].targetCodes, ['5785', '6336']);

  assert.equal(lastSend(sent).method, 'sendMessage');
  assert.equal(
    lastSend(sent).payload.text,
    '✅ <b>《电影》已添加促销票监控！</b>\n时间: <code></code>\n包含票种:\n• A\n• B'
  );
});

// --- 12 ----------------------------------------------------------------------

test('del callback removes the seeded sub, saves once and replies with two exact messages', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  const { sent } = mockAxios(t);
  store.setSubscriptions([
    {
      sessionId: '157699',
      cinemaId: 'VIV',
      movieTitle: 'Spider Man',
      showTime: '20:30',
      areaCategory: '0000000009',
      targetCodes: ['5785'],
      targetDetails: {},
      alerted: false,
      failCount: 0
    }
  ]);

  await handleCallbackQuery({ id: '1', data: 'del|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  assert.equal(store.getSubscriptions().find((s) => s.sessionId === '157699'), undefined);
  assert.equal(writes.length, 1);

  const answer = sent.find((c) => c.method === 'answerCallbackQuery');
  assert.equal(answer.payload.text, '已移除《Spider Man》');

  assert.equal(lastSend(sent).method, 'sendMessage');
  assert.equal(
    lastSend(sent).payload.text,
    '🗑️ <b>已成功移除:</b> 《Spider Man》 (场次 <code>157699</code>)'
  );
});

// --- 13 ----------------------------------------------------------------------

// --- 14 ----------------------------------------------------------------------

test('unknown action and unparseable payload both fall back to the retry hint', async (t) => {
  isolate(t);
  mockWrites(t);
  const { sent } = mockAxios(t);

  // parseCallback succeeds but no branch matches -> final return
  await handleCallbackQuery({ id: '1', data: 'foo|bar', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(lastSend(sent).payload.text, '请重新发送电影名或链接后再试');

  // parseCallback returns null -> early return
  sent.length = 0;
  await handleCallbackQuery({ id: '1', data: 'garbage', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(lastSend(sent).payload.text, '请重新发送电影名或链接后再试');
});

// --- 15 ----------------------------------------------------------------------

// --- 16 ----------------------------------------------------------------------

// --- 17 ----------------------------------------------------------------------

// --- fetch failure -------------------------------------------------------------

for (const data of ['sub|VIV|157699|5785', 'suball|VIV|157699']) {
  test(`${data.split('|')[0]} callback answers with an alert when the ticket fetch throws`, async (t) => {
    isolate(t);
    const writes = mockWrites(t);
    const sent = [];
    t.mock.method(axios, 'post', async (url, payload) => {
      if (url.includes('api.telegram.org')) {
        sent.push({ method: url.split('/').pop(), payload });
        return { data: { ok: true, result: { message_id: 1 } } };
      }
      throw new Error('timeout of 8000ms exceeded');
    });
    store.setSubscriptions([]);

    await handleCallbackQuery({ id: '1', data, message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

    assert.equal(writes.length, 0);
    assert.equal(store.getSubscriptions().length, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].method, 'answerCallbackQuery');
    assert.equal(sent[0].payload.text, '查询票种失败，请稍后重试');
    assert.equal(sent[0].payload.show_alert, true);
  });
}

// --- alert reset / composite delete ---------------------------------------------

test('adding a ticket code to an already-alerted sub lets the new code alert (per-code state)', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  mockAxios(t, {
    moviesession_gettickets: {
      data: { results: { tickets: [{ ticketTypeCode: 5759, description: 'Promo B', priceInCents: 700, quantityAvailablePerOrder: 0 }] } }
    }
  });
  store.setSubscriptions([{ sessionId: '157699', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: true, alertedCodes: ['5785'], failCount: 0 }]);

  await handleCallbackQuery({ id: '1', data: 'sub|VIV|157699|5759', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  assert.equal(writes.length, 1);
  const saved = JSON.parse(writes[0].data)[0];
  assert.deepEqual(saved.targetCodes, ['5785', '5759']);
  assert.ok(!saved.alertedCodes.includes('5759'), 'the new code is undelivered and can alert');
  assert.deepEqual(saved.alertedCodes, ['5785'], 'the delivered code keeps its delivered state (no re-announce)');
});

test('/del buttons carry the cinema and the callback deletes only that (cinema, session) pair', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  const { sent } = mockAxios(t);
  store.setSubscriptions([{ sessionId: '157699', cinemaId: 'VIV', movieTitle: 'A', showTime: '20:30', areaCategory: '0000000009', targetCodes: ["5785"], targetDetails: {}, alerted: false, failCount: 0 }, { sessionId: '157699', cinemaId: 'OTHER', movieTitle: 'B', showTime: '20:30', areaCategory: '0000000009', targetCodes: ["5785"], targetDetails: {}, alerted: false, failCount: 0 }]);

  await handleMessage({ text: '/del', chat: { id: TG_CHAT_ID } });
  const buttons = lastSend(sent).payload.reply_markup.inline_keyboard.map((row) => row[0].callback_data);
  assert.deepEqual(buttons, ['del|VIV|157699', 'del|OTHER|157699']);

  await handleCallbackQuery({ id: '1', data: 'del|OTHER|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  assert.deepEqual(store.getSubscriptions().map((s) => s.cinemaId), ['VIV']);
  assert.equal(writes.length, 1);
  const answer = sent.find((c) => c.method === 'answerCallbackQuery');
  assert.equal(answer.payload.text, '已移除《B》');
});

// --- callback gate (2026-11-06 fix) --------------------------------------------

test('a callback from a chat that is not TG_CHAT_ID is refused without side effects', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  const { sent } = mockAxios(t);
  const otherChatId = String(TG_CHAT_ID) === '999' ? '998' : '999';
  store.setSubscriptions([{ sessionId: '555', cinemaId: 'VIV', movieTitle: 'A', showTime: '', areaCategory: '0000000009', targetCodes: ['5785'], targetDetails: {}, alerted: false, failCount: 0 }]);

  await handleCallbackQuery({ id: '1', data: 'del|VIV|555', from: { id: 7 }, message: { message_id: 2, chat: { id: otherChatId } } });

  assert.equal(store.getSubscriptions().length, 1, 'a foreign chat must not delete subscriptions');
  assert.equal(writes.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'answerCallbackQuery');
  assert.equal(sent[0].payload.text, '无权操作');
});

// --- message chunking (2026-11-06 fix) -------------------------------------------

test('/list splits into chunks under the Telegram limit instead of sending nothing', async (t) => {
  isolate(t);
  mockWrites(t);
  const { sent } = mockAxios(t);
  const subs = [];
  for (let i = 0; i < 30; i++) {
    subs.push({
      sessionId: String(150000 + i), cinemaId: 'VIV', movieTitle: 'Ramayana: Rise Of A Legend (Tamil)', showTime: '20:30',
      areaCategory: '0000000009', targetCodes: ['5785', '5759', '6336'],
      targetDetails: { 5785: { name: 'Promo Ticket Alpha' }, 5759: { name: 'Promo Ticket Beta' }, 6336: { name: 'Promo Ticket Gamma' } },
      alerted: false, failCount: 0
    });
  }
  store.setSubscriptions(subs);

  await handleMessage({ text: '/list', chat: { id: TG_CHAT_ID } });

  assert.ok(sent.length > 1, '30 subs must produce more than one message');
  for (const m of sent) {
    assert.ok(m.payload.text.length <= 4096, 'every chunk must fit the Telegram limit');
  }
  assert.ok(sent.some((m) => m.payload.text.includes('150029')), 'the last sub must be present in some chunk');
});

test('dashboard splits into chunks and keeps the refresh button on the last one', async (t) => {
  isolate(t);
  mockWrites(t);
  const { sent } = mockAxios(t, {
    moviesession_gettickets: { data: { results: { tickets: [
      { ticketTypeCode: 5785, description: 'Promo Alpha', priceInCents: 600, quantityAvailablePerOrder: 0 },
      { ticketTypeCode: 5759, description: 'Promo Beta', priceInCents: 700, quantityAvailablePerOrder: 0 },
      { ticketTypeCode: 6336, description: 'Promo Gamma', priceInCents: 800, quantityAvailablePerOrder: 0 }
    ] } } }
  });
  const subs = [];
  for (let i = 0; i < 30; i++) {
    subs.push({ sessionId: String(150000 + i), cinemaId: 'VIV', movieTitle: 'Ramayana: Rise Of A Legend (Tamil)', showTime: '20:30', areaCategory: '0000000009', targetCodes: ['5785', '5759', '6336'], targetDetails: {}, alerted: false, failCount: 0 });
  }
  store.setSubscriptions(subs);

  await handleMessage({ text: '/check', chat: { id: TG_CHAT_ID } });

  const sends = sent.filter((m) => m.method === 'sendMessage');
  assert.ok(sends.length > 1, '30 subs must produce more than one dashboard message');
  for (const m of sends) assert.ok(m.payload.text.length <= 4096);
  assert.ok(sends[sends.length - 1].payload.reply_markup, 'refresh button rides the last chunk');
  for (const m of sends.slice(0, -1)) assert.equal(m.payload.reply_markup, undefined);
});

// --- sold-out promo truthfulness (live finding 2026-11-06, session 160600) ------
// quantityAvailablePerOrder stays 20 after the daily promo limit is reached; the
// picker used to advertise that number as if it were stock.

test('the ticket picker marks a limit-reached promo as sold out instead of showing quota', async (t) => {
  isolate(t);
  mockWrites(t);
  const { sent } = mockAxios(t, {
    moviesession_gettickets: { data: { results: { tickets: [
      { ticketTypeCode: 5785, description: 'Maybank Mastercard Single', priceInCents: 1000, quantityAvailablePerOrder: 20, descriptionAlt: 'PROMO:MBBMASTERRM10', longDescription: "RM10 ticket with Maybank Mastercard debit card\nToday's Promotion Limit Reached" },
      { ticketTypeCode: 3988, description: 'SINGLE', priceInCents: 2000, quantityAvailablePerOrder: 20, longDescription: '' }
    ] } } }
  });

  await handleSmartInput('157699');

  const buttons = sent.flatMap((c) => c.payload.reply_markup?.inline_keyboard || []).flat();
  assert.equal(
    buttons.find((b) => b.callback_data === 'sub|VIV|157699|5785').text,
    '🔥 Maybank Mastercard Single (RM10) [今日额度已尽]'
  );
  assert.equal(
    buttons.find((b) => b.callback_data === 'sub|VIV|157699|3988').text,
    '🎟️ SINGLE (RM20) [有票]'
  );
});

test('a stale del button reports the miss instead of confirming a removal', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  const { sent } = mockAxios(t);
  const other = { sessionId: '111', cinemaId: 'VIV', movieTitle: 'Keep', showTime: '10:00', targetCodes: ['5785'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 0 };
  store.setSubscriptions([other]);

  await handleCallbackQuery({ id: '1', data: 'del|VIV|999', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  assert.deepEqual(store.getSubscriptions(), [other]);
  assert.equal(writes.length, 0, 'nothing changed, nothing to save');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'answerCallbackQuery');
  assert.equal(sent[0].payload.text, '该场次已不在监控列表中');
  assert.equal(sent[0].payload.show_alert, true);
});

test('a failed save in a callback still answers, warns, and is retried by the next probe cycle', async (t) => {
  isolate(t);
  const { runProbeCycle } = require('../src/probe.js');
  let failing = true;
  const writes = [];
  t.mock.method(fs, 'writeFileSync', (file, data) => {
    if (failing) throw new Error('ENOSPC');
    writes.push(data);
  });
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'error', () => {});
  const { sent } = mockAxios(t);
  store.setSubscriptions([
    { sessionId: '157699', cinemaId: 'VIV', movieTitle: 'Spider Man', showTime: '20:30', targetCodes: ['5785'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 0 }
  ]);

  await handleCallbackQuery({ id: '1', data: 'del|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  assert.deepEqual(store.getSubscriptions(), []);
  assert.ok(sent.some((c) => c.method === 'answerCallbackQuery'), 'the button spinner is released');
  assert.match(lastSend(sent).payload.text, /^🗑️ <b>已成功移除:<\/b> 《Spider Man》/);
  assert.match(lastSend(sent).payload.text, /写入磁盘失败/);
  assert.equal(store.hasPendingSave(), true);

  failing = false;
  await runProbeCycle();
  assert.equal(writes.length, 1, 'the probe cycle retries the handler save');
  assert.equal(JSON.parse(writes[0]).length, 0);
  assert.equal(store.hasPendingSave(), false);
});

test('a typed title containing a hyphen matches the hyphenated catalogue name', async (t) => {
  isolate(t);
  mockWrites(t);
  const { fetchMovieByItemKey } = require('../src/tgv-api.js');
  mockAxios(t, {
    moviesession_getcinemamovies: { data: { results: { movieidlist: ['uuid-1'] } } },
    moviesession_get: { data: { results: { movies: [{ recid: 'uuid-1', name: 'Spider-Man: Brand New Day', itemkey: 'spider-man-brand-new-day' }] } } }
  });

  for (const typed of ['Spider-Man', 'spider man', 'spider-man-brand']) {
    assert.deepEqual(await fetchMovieByItemKey(typed), { movieId: 'uuid-1', name: 'Spider-Man: Brand New Day' }, typed);
  }
  assert.equal(await fetchMovieByItemKey('-'), null, 'a bare dash must not match every title');
});

test('the dashboard never shows the per-order cap as remaining stock', async (t) => {
  isolate(t);
  mockWrites(t);
  const { sendRealtimeDashboard } = require('../src/views.js');
  const { sent } = mockAxios(t, {
    moviesession_gettickets: { data: { results: { tickets: [
      { ticketTypeCode: '5785', description: 'Promo', priceInCents: 600, quantityAvailablePerOrder: 20, longDescription: "Today's Promotion Limit Reached" },
      { ticketTypeCode: '0001', description: 'Adult', priceInCents: 2000, quantityAvailablePerOrder: 10, longDescription: '' }
    ] } } }
  });
  store.setSubscriptions([
    { sessionId: '157699', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', targetCodes: ['5785', '0001'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 0 }
  ]);

  await sendRealtimeDashboard();

  const text = lastSend(sent).payload.text;
  assert.match(text, /<b>Promo<\/b> \(RM6\): 🔴 额度已尽\n/);
  assert.match(text, /<b>Adult<\/b> \(RM20\): 🟢 <b>有票可抢<\/b>\n/);
  assert.ok(!text.includes('剩余'), 'the per-order cap is not labelled as remaining stock');
});

test('a sub deleted while its probe fetch fails earns no strike and no removal notice', async (t) => {
  isolate(t);
  mockWrites(t);
  const { runProbeCycle } = require('../src/probe.js');
  t.mock.method(console, 'error', () => {});
  const sent = [];
  const sub = { sessionId: '157699', cinemaId: 'VIV', movieTitle: 'M', showTime: '20:30', targetCodes: ['5785'], targetDetails: {}, alerted: false, alertedCodes: [], failCount: 14 };
  store.setSubscriptions([sub]);
  t.mock.method(axios, 'post', async (url, data) => {
    if (url.includes('api.telegram.org')) {
      sent.push(data);
      return { data: { ok: true, result: {} } };
    }
    store.setSubscriptions([]); // /del lands mid-fetch
    throw new Error('timeout');
  });

  await runProbeCycle();

  assert.equal(sub.failCount, 14);
  assert.equal(sent.length, 0, 'no auto-removal notice for a sub the user already deleted');
});

test('suball skips disk write when subscription is unchanged and no save is pending, keeping exact reply', async (t) => {
  isolate(t);
  const writes = mockWrites(t);
  const { sent } = mockAxios(t, {
    moviesession_gettickets: {
      data: {
        results: {
          tickets: [
            { ticketTypeCode: 5785, description: 'A', descriptionAlt: 'PROMO X', priceInCents: 600 },
            { ticketTypeCode: 6336, description: 'B', priceInCents: 700 }
          ]
        }
      }
    }
  });
  store.cacheSession('VIV_157699', { movieName: 'Spider Man', showTime: '20:30' });
  store.setSubscriptions([{
    sessionId: '157699',
    cinemaId: 'VIV',
    movieTitle: 'Spider Man',
    showTime: '20:30',
    areaCategory: '0000000009,0000000027,0000000005',
    targetCodes: ['5785', '6336'],
    targetDetails: { 5785: { name: 'A', price: 6 }, 6336: { name: 'B', price: 7 } },
    alerted: false,
    alertedCodes: [],
    failCount: 0
  }]);

  await handleCallbackQuery({ id: 'cb-noop', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });

  assert.equal(writes.length, 0, 'unchanged suball with no pending save must not write to disk');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].method, 'answerCallbackQuery');
  assert.equal(sent[0].payload.text, '已订阅促销票！');
  assert.equal(
    sent[1].payload.text,
    '✅ <b>《Spider Man》已添加促销票监控！</b>\n时间: <code>20:30</code>\n包含票种:\n• A\n• B'
  );
});

test('suball persists when a new code is added, metadata updates, a new sub is created, or a save is pending', async (t) => {
  isolate(t);
  t.mock.method(console, 'error', () => {});
  let failWrite = false;
  let writeCount = 0;
  t.mock.method(fs, 'writeFileSync', () => {
    if (failWrite) throw new Error('ENOSPC');
    writeCount++;
  });
  t.mock.method(fs, 'renameSync', () => {});
  t.after(() => {
    failWrite = false;
    if (store.hasPendingSave()) store.persistSubscriptions();
  });

  const { sent } = mockAxios(t, {
    moviesession_gettickets: {
      data: {
        results: {
          tickets: [
            { ticketTypeCode: 5785, description: 'A', descriptionAlt: 'PROMO X', priceInCents: 600 },
            { ticketTypeCode: 6336, description: 'B', priceInCents: 700 }
          ]
        }
      }
    }
  });

  // 1) New subscription created -> must persist.
  store.setSubscriptions([]);
  store.cacheSession('VIV_157699', { movieName: 'Spider Man', showTime: '20:30' });
  await handleCallbackQuery({ id: 'cb-1', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(writeCount, 1, 'new suball subscription must persist');

  // 2a) Metadata update (movieTitle changed) with all codes already present -> must persist.
  store.cacheSession('VIV_157699', { movieName: 'Spider-Man: Brand New Day', showTime: '20:30' });
  await handleCallbackQuery({ id: 'cb-2a', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(writeCount, 2, 'suball movieTitle change must persist');

  // 2b) Metadata update (showTime changed) with all codes already present -> must persist.
  store.cacheSession('VIV_157699', { movieName: 'Spider-Man: Brand New Day', showTime: '21:00' });
  await handleCallbackQuery({ id: 'cb-2b', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(writeCount, 3, 'suball showTime change must persist');

  // 3) New promo code added (remove 6336 so suball adds it back) -> must persist.
  store.getSubscriptions()[0].targetCodes = ['5785'];
  await handleCallbackQuery({ id: 'cb-3', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(writeCount, 4, 'suball adding a new promo code must persist');

  // 4) Unchanged suball while hasPendingSave() is true -> must retry persist and surface save-failed note if it fails.
  failWrite = true;
  assert.equal(store.persistSubscriptions(), false);
  assert.equal(store.hasPendingSave(), true);

  await handleCallbackQuery({ id: 'cb-4', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(store.hasPendingSave(), true, 'failed retry keeps pending flag raised');
  assert.match(lastSend(sent).payload.text, /写入磁盘失败/, 'failed pending-save retry surfaces warning note');

  // 5) Once disk recovers, an unchanged suball clears the pending save via one write.
  failWrite = false;
  await handleCallbackQuery({ id: 'cb-5', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(writeCount, 5, 'unchanged suball retries and flushes pending save');
  assert.equal(store.hasPendingSave(), false);
  assert.doesNotMatch(lastSend(sent).payload.text, /写入磁盘失败/);

  // 6) Follow-up unchanged suball (including sessionCache miss with placeholder fallback) writes nothing.
  store.sessionCache.delete('VIV_157699');
  await handleCallbackQuery({ id: 'cb-6', data: 'suball|VIV|157699', message: { message_id: 2, chat: { id: TG_CHAT_ID } } });
  assert.equal(writeCount, 5, 'no further writes once state is clean and persisted');
});
