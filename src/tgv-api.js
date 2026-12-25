const crypto = require('crypto');
const https = require('https');
const axios = require('axios');
const { COMMON_HEADERS, DEFAULT_AREA_CATEGORY } = require('./config');

// Reuse IPv4 TLS sockets across the 60s probe interval (Node's globalAgent drops idle sockets at 5s)
// and cap burst fan-out to 6 concurrent connections.
const TGV_HTTPS_AGENT = new https.Agent({
  family: 4,
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 6,
  maxFreeSockets: 6
});

function generateUserSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

function getTodayBusinessDate() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' });
}

const API_BASE = 'https://api.tgv.com.my/api/boxoffice/v1';

// The content/v1 movie endpoints (movie_getbyitemkey / movie_getdetails /
// movies_getnowshowing) started answering 404 in Nov 2026. The catalogue now
// lives in boxoffice/v1: getcinemamovies lists a cinema's movie ids and
// moviesession_get returns the movie record (recid/itemkey/name) for any date
// the movie has sessions. One lookup walks all ~17 movies of a cinema, so the
// metadata is cached per (movie, date) for 10 minutes.
const META_TTL_MS = 10 * 60 * 1000;
const SESSIONS_TTL_MS = 15 * 1000;
const MAX_META_CACHE = 500; // same FIFO bound as store.sessionCache
const CATALOGUE_CONCURRENCY = 6;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const movieMetaCache = new Map(); // namespaced keys -> { expires, value }

function getCached(key) {
  const hit = movieMetaCache.get(key);
  if (!hit) return undefined;
  if (hit.expires <= Date.now()) {
    movieMetaCache.delete(key);
    return undefined;
  }
  return hit;
}

function setCached(key, value, ttlMs = META_TTL_MS) {
  const now = Date.now();
  // Delete before set so refreshed entries move to the tail instead of getting FIFO-evicted first.
  movieMetaCache.delete(key);
  if (movieMetaCache.size >= MAX_META_CACHE) {
    for (const [k, entry] of movieMetaCache) {
      if (entry.expires <= now) movieMetaCache.delete(k);
    }
  }
  while (movieMetaCache.size >= MAX_META_CACHE) {
    const oldest = movieMetaCache.keys().next().value;
    if (oldest === undefined) break;
    movieMetaCache.delete(oldest);
  }
  movieMetaCache.set(key, { expires: now + ttlMs, value });
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  }));
  return results;
}

function parseMovieSessionsResponse(data, businessDate) {
  const movieMeta = data?.results?.movies?.[0] || {};
  const movieName = movieMeta.name || '未知电影';
  const cinemaNode = data?.results?.businessday?.cinemas?.[0];
  const sessionsList = [];

  if (cinemaNode?.movies) {
    for (const m of cinemaNode.movies) {
      if (m.experiences) {
        for (const exp of m.experiences) {
          if (exp.sessions) {
            for (const s of exp.sessions) {
              const timeStr = s.showtimemy ? s.showtimemy.substring(11, 16) : '未知时间';
              sessionsList.push({
                sessionId: String(s.sessionid),
                screen: s.screenname,
                time: timeStr,
                showTimeMy: s.showtimemy
              });
            }
          }
        }
      }
    }
  }

  return { movieName, businessDate, sessions: sessionsList };
}

// Empty catches are silent failover: a failing endpoint degrades the lookup to
// "no match", same as the pre-split single-file behaviour.
async function fetchMovieIds(cinemaId) {
  const key = `ids:${cinemaId}`;
  const hit = getCached(key);
  if (hit) return hit.value;
  try {
    const res = await axios.post(`${API_BASE}/moviesession_getcinemamovies`, { cinemaid: cinemaId }, { headers: COMMON_HEADERS, timeout: 8000, httpsAgent: TGV_HTTPS_AGENT });
    const list = res.data?.results?.movieidlist || [];
    if (Array.isArray(list) && list.length > 0) setCached(key, list, META_TTL_MS);
    return list;
  } catch (e) {
    return [];
  }
}

// Returns null when the movie has no sessions on that date (movies: null).
async function fetchMovieMeta(movieId, cinemaId, date) {
  const key = `meta:${movieId}_${cinemaId}_${date}`;
  const hit = getCached(key);
  if (hit) return hit.value;
  try {
    const res = await axios.post(`${API_BASE}/moviesession_get`, { cinemaid: cinemaId, businessdate: date, movieid: movieId }, { headers: COMMON_HEADERS, timeout: 8000, httpsAgent: TGV_HTTPS_AGENT });
    const movie = res.data?.results?.movies?.[0];
    const meta = movie?.recid ? { movieId: movie.recid, name: movie.name, itemkey: movie.itemkey } : null;
    setCached(key, meta, META_TTL_MS);
    if (meta && res.data?.results?.businessday) {
      setCached(
        `sessions:${movieId}_${cinemaId}_${date}`,
        parseMovieSessionsResponse(res.data, date),
        SESSIONS_TTL_MS
      );
    }
    return meta;
  } catch (e) {
    return null;
  }
}

// Advance-selling movies have no sessions today and are only visible on their
// nearest session date; resolve that date, then read the metadata from it.
async function fetchNearestDate(movieId, cinemaId) {
  const key = `nearest:${movieId}_${cinemaId}`;
  const hit = getCached(key);
  if (hit) return hit.value;
  try {
    const res = await axios.post(`${API_BASE}/moviesession_getnearestsessiondate`, { cinemaid: cinemaId, movieid: movieId }, { headers: COMMON_HEADERS, timeout: 8000, httpsAgent: TGV_HTTPS_AGENT });
    const when = res.data?.results?.showtimemy;
    const date = when ? when.substring(0, 10) : null;
    if (date) setCached(key, date, META_TTL_MS);
    return date;
  } catch (e) {
    return null;
  }
}

async function fetchMovieByItemKey(itemKey, cinemaId = 'VIV') {
  const cleanKey = itemKey.trim().toLowerCase();
  if (!cleanKey) return null;
  const ids = await fetchMovieIds(cinemaId);
  const today = getTodayBusinessDate();
  const metas = await mapWithConcurrency(ids, CATALOGUE_CONCURRENCY, (id) => fetchMovieMeta(id, cinemaId, today));

  // itemkey is exact (seat links and /movies/ URLs carry it); a typed name
  // matches by substring with punctuation and spaces read alike on BOTH
  // sides, so a slug fragment ("spider-man-brand") and the typed "Spider-Man"
  // both find "Spider-Man: Brand New Day".
  // Exact beats substring in both stages so a currently-showing title can
  // never shadow a future movie's exact itemkey.
  const loose = (s) => s.toLowerCase().replace(NON_ALNUM_RE, ' ').trim();
  const nameKey = loose(cleanKey);
  const nameHit = (m) => Boolean(m && nameKey && m.name && loose(m.name).includes(nameKey));
  const byKey = (list) => list.find((m) => m && m.itemkey?.toLowerCase() === cleanKey);
  const byName = (list) => list.find(nameHit);

  const exactToday = byKey(metas);
  if (exactToday) return { movieId: exactToday.movieId, name: exactToday.name };

  // Advance-selling movies without sessions today; keep the resolved date so
  // callers can list sessions on the day the movie actually plays.
  const missing = ids.filter((id, i) => !metas[i]);
  const filled = await mapWithConcurrency(missing, CATALOGUE_CONCURRENCY, async (id) => {
    const date = await fetchNearestDate(id, cinemaId);
    return date ? { date, meta: await fetchMovieMeta(id, cinemaId, date) } : null;
  });
  const exactFuture = filled.find((f) => f && f.meta && f.meta.itemkey?.toLowerCase() === cleanKey);
  if (exactFuture) return { movieId: exactFuture.meta.movieId, name: exactFuture.meta.name, nearestDate: exactFuture.date };

  // Exact beats substring in both groups; a loose title match on a showing
  // movie must never shadow an exact hit, so exact was checked first above.
  const namedToday = byName(metas);
  if (namedToday) return { movieId: namedToday.movieId, name: namedToday.name };
  const namedFuture = filled.find((f) => f && nameHit(f.meta));
  return namedFuture ? { movieId: namedFuture.meta.movieId, name: namedFuture.meta.name, nearestDate: namedFuture.date } : null;
}

async function fetchMovieSessions(movieId, cinemaId = 'VIV', date = null) {
  const businessDate = date || getTodayBusinessDate();
  const sessionKey = `sessions:${movieId}_${cinemaId}_${businessDate}`;
  const hit = getCached(sessionKey);
  if (hit) return hit.value;

  const url = `${API_BASE}/moviesession_get`;
  const payload = {
    cinemaid: cinemaId,
    businessdate: businessDate,
    movieid: movieId
  };

  try {
    const res = await axios.post(url, payload, { headers: COMMON_HEADERS, timeout: 8000, httpsAgent: TGV_HTTPS_AGENT });
    const parsed = parseMovieSessionsResponse(res.data, businessDate);
    if (res.data?.results?.movies?.[0]?.recid && res.data?.results?.businessday) {
      setCached(sessionKey, parsed, SESSIONS_TTL_MS);
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

// quantityAvailablePerOrder is the per-order cap and stays >0 after the daily
// promo limit is reached; this text marker is the only sold-out signal.
function isPromoSoldOut(ticket) {
  return Boolean(ticket?.longDescription && ticket.longDescription.includes("Today's Promotion Limit Reached"));
}

async function fetchTickets(cinemaId, sessionId, areaCategory = DEFAULT_AREA_CATEGORY) {
  const url = `${API_BASE}/moviesession_gettickets`;
  const payload = {
    cinemaid: cinemaId,
    sessionid: sessionId,
    areacategorycodes: areaCategory,
    usersessionid: generateUserSessionId(),
    usetemplateuser: true
  };

  const res = await axios.post(url, payload, { headers: COMMON_HEADERS, timeout: 8000, httpsAgent: TGV_HTTPS_AGENT });
  const body = res.data;
  // A dead/expired session answers HTTP 200 with success:false (error EX-V).
  // Returning [] here would silently reset failCount and the 15-strike
  // auto-removal would never fire; throw so callers treat it as a failure.
  if (body && body.success === false) {
    const err = body.error || {};
    const rejected = new Error(`TGV API ${err.code || 'ERR'}: ${err.message || 'request rejected'}`);
    // Marks TGV's own answer, as opposed to a network or HTTP failure: only
    // this one counts toward auto-removal (an outage must not strip subs).
    rejected.tgvRejected = true;
    throw rejected;
  }
  return body?.results?.tickets || [];
}

module.exports = {
  TGV_HTTPS_AGENT,
  generateUserSessionId,
  getTodayBusinessDate,
  fetchMovieByItemKey,
  fetchMovieSessions,
  fetchTickets,
  isPromoSoldOut,
  movieMetaCache
};
