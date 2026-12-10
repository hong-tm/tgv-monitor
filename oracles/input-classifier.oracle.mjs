// Oracles for src/input-classifier.js#classifyInput: how owner text is routed.
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'

const { classifyInput } = await import('../src/input-classifier.js')

// A body is the owner's actual request; its kind is fixed by how it is built.
// A title never starts with a bare command word; that text is a command.
const FIRST_WORDS = ['Addams', 'Additional', 'Uuidx', 'Avatar', 'Mission', 'Zootopia', 'adder']
const TITLE_WORDS = ['Family', 'add', 'uuid', 'Impossible', 'Addams']
const bodyArb = fc.oneof(
  fc.record({ kind: fc.constant('session'), number: fc.integer({ min: 10000, max: 99999999 }) }),
  fc.record({
    kind: fc.constant('search'),
    first: fc.constantFrom(...FIRST_WORDS),
    rest: fc.array(fc.constantFrom(...TITLE_WORDS), { maxLength: 2 }),
  }),
  fc.record({
    kind: fc.constant('alias'),
    parts: fc.array(fc.constantFrom('addams', 'family', 'uuid', 'add', 'spider', 'man', 'brand', 'new', 'day'), { minLength: 2, maxLength: 4 }),
  }),
  fc.record({ kind: fc.constant('uuid'), uuid: fc.uuid() }),
  fc.record({
    kind: fc.constant('movie-link'),
    host: fc.constantFrom('https://www.tgv.com.my', 'tgv.com.my/en'),
    details: fc.constantFrom('', 'details/', 'DETAILS/', 'Details/'),
    keyParts: fc.array(fc.constantFrom('avatar', 'fire', 'and', 'ash', '2', 'zootopia'), { minLength: 1, maxLength: 3 }),
    tail: fc.constantFrom('', '/', '?utm=1', '#top', '/showtimes'),
  }),
  fc.record({ kind: fc.constant('empty') }),
)
const historyArb = fc.record({
  pad: fc.constantFrom('', ' ', '  \n'),
  mention: fc.constantFrom('', '@tgvbot '),
  command: fc.constantFrom('', 'uuid ', '/uuid ', 'add ', '/add ', 'UUID  ', '/Add ', '/uuid@tgvbot ', '/add@tgv_bot '),
  body: bodyArb,
})

function bodyText(body) {
  if (body.kind === 'session') return String(body.number)
  if (body.kind === 'search') return [body.first, ...body.rest].join(' ')
  if (body.kind === 'alias') return body.parts.join('-')
  if (body.kind === 'uuid') return `movie ${body.uuid}`
  if (body.kind === 'movie-link') return `${body.host}/movies/${body.details}${body.keyParts.join('-')}${body.tail}`
  return ''
}
const render = (h) => `${h.pad}${h.mention}${h.command}${bodyText(h.body)}${h.pad}`

const model = (h) => ({
  kind: h.body.kind,
  input: bodyText(h.body),
  uuid: h.body.kind === 'uuid' ? h.body.uuid : null,
  itemKey: h.body.kind === 'movie-link' ? h.body.keyParts.join('-') : null,
})

// A throw or a missing result is recorded so the law can reject it.
function classify(text) {
  try {
    return classifyInput(text) ?? { missing: true }
  } catch (err) {
    return { threw: String(err && err.message) }
  }
}

const L1 = 'text routed by shape'
oracleProperty({
  id: 'input-classifier/routing',
  law: {
    statement:
      'Surrounding whitespace, a leading @mention, and a leading uuid/add command word (with or without a slash, optionally addressed as /cmd@bot, followed by a space) are removed; the rest reaches classification unchanged, so a title such as "Addams Family" is searched as typed. Nothing left is empty; a /movies/ link (any case of the details segment) yields its item key; a UUID yields that UUID; a 5 to 8 digit number is a session; a hyphenated lowercase word list is an alias; anything else is a search. Classification never throws.',
    authority:
      'AGENTS.md Smart text router (classifyInput routes text to one intent) and README smart input; Decision by hong-tm, 2026-12-10 (chat: "你自己安排", "全部都修复把")',
    limits: 'Covers the input, intent, uuid and movie item key, not the seat-link fields (seat-link-fields).',
  },
  histories: {
    arbitrary: historyArb,
    runs: 300,
    fixedSeeds: [1, 2],
    states: ['add-title', 'uuid-title', 'bare-command', 'movie-link'],
    constructed: [
      {
        name: 'add-title',
        enters: ['add-title'],
        build: (g) => ({ ...g, command: '', body: { kind: 'search', first: 'Addams', rest: ['Family'] } }),
      },
      {
        name: 'uuid-title',
        enters: ['uuid-title'],
        build: (g) => ({ ...g, body: { kind: 'search', first: 'Uuidx', rest: ['Family'] } }),
      },
      { name: 'bare-command', enters: ['bare-command'], build: (g) => ({ ...g, command: '/add ', body: { kind: 'empty' } }) },
      {
        name: 'movie-link',
        enters: ['movie-link'],
        build: (g) => ({
          ...g,
          body: { kind: 'movie-link', host: 'https://www.tgv.com.my', details: 'DETAILS/', keyParts: ['avatar', 'fire'], tail: '?utm=1' },
        }),
      },
    ],
  },
  model,
  reached: (h) => {
    const text = bodyText(h.body)
    if (h.body.kind === 'empty') return h.command ? ['bare-command'] : []
    if (h.body.kind === 'movie-link') return ['movie-link']
    return h.body.kind === 'search' && /^add\S/i.test(text)
      ? ['add-title']
      : h.body.kind === 'search' && /^uuid\S/i.test(text)
        ? ['uuid-title']
        : []
  },
  driver: (h, observe) => {
    const r = classify(render(h))
    observe('classified', r.threw || r.missing ? r : { kind: r.kind, input: r.input, uuid: r.uuid ?? null, itemKey: r.itemKey ?? null })
  },
  check: (_h, observations, expected) =>
    differs('classified', L1, observations.find((o) => o.checkpoint === 'classified')?.value, expected) ?? pass,
  calibrations: [
    {
      name: 'prefix cut into the title',
      law: L1,
      history: { constructed: 'add-title' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'classified' ? { ...o, value: { ...o.value, input: o.value.input.slice(3) } } : o,
        ),
    },
    {
      name: 'bare command searched',
      law: L1,
      history: { constructed: 'bare-command' },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === 'classified' ? { ...o, value: { ...o.value, kind: 'search', input: 'add' } } : o)),
    },
  ],
  owns: ['src/input-classifier.js#classifyInput'],
})

// Seat links as shared from the TGV site or apps.
const seatArb = fc.record({
  pad: fc.constantFrom('', ' '),
  command: fc.constantFrom('', '/uuid ', 'uuid ', '@tgvbot /uuid ', '/uuid@tgvbot ', 'add '),
  host: fc.constantFrom('https://www.tgv.com.my', 'tgv.com.my', 'https://tgv.com.my/en'),
  keyParts: fc.array(fc.constantFrom('spider', 'man', 'brand', 'new', 'day', 'avatar', '2', 'x9'), { minLength: 1, maxLength: 4 }),
  encoded: fc.boolean(),
  date: fc.constantFrom('2026-12-11', '2027-01-02'),
  cinema: fc.constantFrom('VIV', 'MVK', '1U', 'KLCC'),
  session: fc.integer({ min: 10000, max: 99999999 }),
  tail: fc.constantFrom('', '/', '//', '?utm=1', '#seat', '/?a=1#b', '?next=/x/y/z/w'),
})
const itemKeyOf = (h) => h.keyParts.join('-')
const seatText = (h) => {
  const key = h.encoded ? itemKeyOf(h).replace(/-/g, '%2D') : itemKeyOf(h)
  return `${h.pad}${h.command}${h.host}/select-seats/${key}/${h.date}/${h.cinema}/${h.session}${h.tail}${h.pad}`
}
const seatInput = (h) => seatText({ ...h, pad: '', command: '' })
const L2 = 'seat-link fields'
oracleProperty({
  id: 'input-classifier/seat-link-fields',
  law: {
    statement:
      'A seat link, with surrounding space and command prefix removed, is kept as its input and yields its session, cinema, date and decoded item key whatever query string, #fragment, trailing slashes, or command prefix it carries, and records whether the owner typed the uuid command.',
    authority: 'AGENTS.md CODE MAP classifyInput: seat-link parsing strips query/fragment/trailing slashes and never throws on bad percent escapes',
    limits: 'Links whose path is missing segments are not generated.',
  },
  histories: {
    arbitrary: seatArb,
    runs: 300,
    fixedSeeds: [1, 2],
    states: ['decorated'],
    constructed: [{ name: 'decorated', enters: ['decorated'], build: (g) => ({ ...g, tail: '/?a=1#b', encoded: true }) }],
  },
  model: (h) => ({
    kind: 'seat-link',
    input: seatInput(h),
    sessionId: String(h.session),
    cinemaId: h.cinema,
    targetDate: h.date,
    itemKey: itemKeyOf(h),
    movieName: h.keyParts.join(' '),
    isExplicitUuidCmd: /uuid/.test(h.command),
  }),
  reached: (h) => (h.tail.length > 1 && h.encoded ? ['decorated'] : []),
  driver: (h, observe) => {
    const r = classify(seatText(h))
    if (r.threw || r.missing) return observe('classified', r)
    observe('classified', {
      kind: r.kind,
      input: r.input,
      sessionId: r.sessionId,
      cinemaId: r.cinemaId,
      targetDate: r.targetDate,
      itemKey: r.itemKey,
      movieName: r.movieName,
      isExplicitUuidCmd: r.isExplicitUuidCmd,
    })
  },
  check: (_h, observations, expected) =>
    differs('classified', L2, observations.find((o) => o.checkpoint === 'classified')?.value, expected) ?? pass,
  calibrations: [
    {
      name: 'query string kept in session',
      law: L2,
      history: { constructed: 'decorated' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'classified' ? { ...o, value: { ...o.value, sessionId: `${o.value.sessionId}?a=1` } } : o,
        ),
    },
  ],
  owns: ['src/input-classifier.js#classifyInput'],
})
