// Input classification: routes user text to one of six intents. Pure function, no I/O. Branch order is priority.
const { safeDecode } = require('./payload');

function classifyInput(text, defaultCinemaId = 'VIV') {
  const afterMention = text.trim().replace(/^@\w+\s*/i, '');
  // A command word counts only as a whole word (optionally /cmd@bot): "Addams Family" is a title, not "add" + "ams Family".
  const isExplicitUuidCmd = /^\/?uuid(?:@\w+)?(?=\s|$)/i.test(afterMention);

  let input = afterMention
    .replace(/^\/?(uuid|add)(?:@\w+)?(?=\s|$)\s*/i, '')
    .trim();

  if (!input) return { kind: 'empty', input };

  // Seat link: /select-seats/{itemkey}/{date}/{cinema}/{sessionid}, positions counted from the right.
  // Query strings, #fragments and trailing slashes are common in shared links and
  // used to shift every field; safeDecode keeps a broken percent escape from throwing.
  if (input.includes('/select-seats/')) {
    const path = input.split(/[?#]/, 1)[0].replace(/\/+$/, '');
    const parts = path.split('/');
    const itemKey = safeDecode(parts[parts.length - 4] || '');
    return {
      kind: 'seat-link',
      input,
      isExplicitUuidCmd,
      sessionId: parts[parts.length - 1],
      cinemaId: parts[parts.length - 2] || defaultCinemaId,
      targetDate: parts[parts.length - 3],
      itemKey,
      movieName: itemKey.replace(/-/g, ' ')
    };
  }

  // Movie detail link: /movies/details/{itemkey} or /movies/{itemkey}
  const movieMatch = input.match(/\/movies\/(?:details\/)?([^\/?#]+)/i);
  if (movieMatch) return { kind: 'movie-link', input, itemKey: movieMatch[1] };

  const uuidMatch = input.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuidMatch) return { kind: 'uuid', input, uuid: uuidMatch[0] };

  // TGV session ids are 5-8 digit numbers
  if (/^\d{5,8}$/.test(input)) return { kind: 'session', input };

  // itemkey hyphenated alias, e.g. spider-man-brand-new-day
  if (/^[a-z0-9-]+$/.test(input) && input.includes('-')) return { kind: 'alias', input };

  return { kind: 'search', input };
}

module.exports = { classifyInput };
