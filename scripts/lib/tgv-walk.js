'use strict';

// Read-only walk over the TGV boxoffice endpoints the bot uses, returning the
// raw responses by role. Shared by the fixture recorder and the live contract
// check so both see exactly the same requests. No credentials, no writes.

const axios = require('axios');
const crypto = require('crypto');
const { COMMON_HEADERS, DEFAULT_AREA_CATEGORY } = require('../../src/config');
const { API_BASE, getTodayBusinessDate, isPromoSoldOut } = require('../../src/tgv-api');

const MAX_TICKET_TRIES = 16;

async function post(endpoint, request) {
  const res = await axios.post(`${API_BASE}/${endpoint}`, request, { headers: COMMON_HEADERS, timeout: 15000 });
  return { endpoint, request, response: res.data };
}

function sessionsOf(response) {
  const out = [];
  const cinema = response?.results?.businessday?.cinemas?.[0];
  for (const m of cinema?.movies || []) {
    for (const exp of m.experiences || []) out.push(...(exp.sessions || []));
  }
  return out;
}

const hasAvailable = (tickets) => tickets.some((t) => t.quantityAvailablePerOrder > 0 && !isPromoSoldOut(t));

async function walkLive(cinema = process.env.SMOKE_CINEMA || 'VIV') {
  const businessDate = getTodayBusinessDate();
  const cinemamovies = await post('moviesession_getcinemamovies', { cinemaid: cinema });
  const ids = cinemamovies.response?.results?.movieidlist;
  if (!Array.isArray(ids) || ids.length === 0) throw new Error('getcinemamovies returned no movieidlist');

  const days = await Promise.all(ids.map((movieid) => post('moviesession_get', { cinemaid: cinema, businessdate: businessDate, movieid })));
  const withSessions = days.filter((d) => sessionsOf(d.response).length > 0);
  let empty = days.find((d) => sessionsOf(d.response).length === 0);
  if (!empty) empty = await post('moviesession_get', { cinemaid: cinema, businessdate: businessDate, movieid: crypto.randomUUID() });
  if (withSessions.length === 0) throw new Error(`no movie has sessions on ${businessDate}`);

  // Sessions that already started answer EX-V, so walk from the latest showtime back.
  let tickets = null;
  let hit = null;
  let tries = 0;
  outer: for (const day of withSessions) {
    for (const session of sessionsOf(day.response).reverse().slice(0, 2)) {
      if (tries++ >= MAX_TICKET_TRIES) break outer;
      const t = await post('moviesession_gettickets', {
        cinemaid: cinema,
        sessionid: String(session.sessionid),
        areacategorycodes: DEFAULT_AREA_CATEGORY,
        usersessionid: crypto.randomBytes(16).toString('hex'),
        usetemplateuser: true
      });
      const list = t.response?.results?.tickets;
      if (t.response?.success !== false && Array.isArray(list) && list.length > 0) {
        if (!hit || hasAvailable(list)) { hit = { day, tickets: t }; }
        if (hasAvailable(list)) break outer;
      }
    }
  }
  if (!hit) throw new Error('no session returned tickets');
  tickets = hit.tickets;

  const dead = await post('moviesession_gettickets', {
    cinemaid: cinema,
    sessionid: '1',
    areacategorycodes: DEFAULT_AREA_CATEGORY,
    usersessionid: crypto.randomBytes(16).toString('hex'),
    usetemplateuser: true
  });
  const nearest = await post('moviesession_getnearestsessiondate', { cinemaid: cinema, movieid: empty.request.movieid });

  return {
    cinema,
    businessDate,
    roles: {
      'cinemamovies': cinemamovies,
      'moviesession_get.with-sessions': hit.day,
      'moviesession_get.empty': empty,
      'gettickets.sellable': tickets,
      'gettickets.dead-session': dead,
      'getnearestsessiondate': nearest
    }
  };
}

module.exports = { walkLive, sessionsOf };
