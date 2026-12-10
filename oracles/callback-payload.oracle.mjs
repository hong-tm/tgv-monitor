// Oracle for src/payload.js#parseCallback: inline-button payloads, new and legacy.
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'

const { parseCallback } = await import('../src/payload.js')

const cinemaArb = fc.constantFrom('VIV', 'MVK', '1U', 'KLCC')
const sessionArb = fc.integer({ min: 10000, max: 99999999 })
// Legacy titles were URI-encoded, so any character can appear, underscores included.
const nameArb = fc.array(fc.constantFrom('A', 'z', ' ', '_', '%', '|', ':', '中', '文', '-', '1'), { minLength: 1, maxLength: 12 })

const historyArb = fc.oneof(
  fc.record({
    form: fc.constant('emitted'),
    template: fc.constantFrom('showall', 'quicksub', 'del', 'pick', 'sub', 'suball', 'refresh'),
    cinema: cinemaArb,
    session: sessionArb,
    movieId: fc.uuid(),
    date: fc.constantFrom('2026-12-11', '2027-01-02'),
    time: fc.constantFrom('09:05', '20:30', '23:59'),
    code: fc.constantFrom('5785', '5759', '6336', '0001'),
  }),
  fc.record({
    form: fc.constant('legacy-pick'),
    cinema: cinemaArb,
    session: sessionArb,
    name: nameArb,
    time: fc.constantFrom('', '9:05', '20:30'),
  }),
  // A title mangled before it was encoded: its percent escapes no longer decode.
  fc.record({
    form: fc.constant('legacy-pick-corrupt'),
    cinema: cinemaArb,
    session: sessionArb,
    raw: fc.constantFrom('%E4%B8', 'A%2', '100%_off', '%zz', 'Spider_%E4'),
    time: fc.constantFrom('', '20:30'),
  }),
  fc.record({ form: fc.constant('legacy-quicksub'), cinema: cinemaArb, session: sessionArb, name: fc.option(nameArb, { nil: null }) }),
  fc.record({
    form: fc.constant('legacy-plain'),
    action: fc.constantFrom('showall', 'suball', 'sub', 'del'),
    cinema: cinemaArb,
    session: sessionArb,
    more: fc.constantFrom('', '5785', '2026-12-11'),
  }),
  fc.record({
    form: fc.constant('junk'),
    data: fc.constantFrom('', 'hello', 'pick', 'pick_VIV', 'refresh', 'refresh_dashboard2', 'foo_bar', 'quicksub', null, 42),
  }),
)

function render(h) {
  const id = String(h.session ?? '')
  switch (h.form) {
    case 'emitted':
      return {
        showall: `showall|${h.cinema}|${h.movieId}|${h.date}`,
        quicksub: `quicksub|${h.cinema}|${id}`,
        del: `del|${h.cinema}|${id}`,
        pick: `pick|${h.cinema}|${id}|${h.time}`,
        sub: `sub|${h.cinema}|${id}|${h.code}`,
        suball: `suball|${h.cinema}|${id}`,
        refresh: 'refresh_dashboard',
      }[h.template]
    case 'legacy-pick':
      return `pick_${h.cinema}_${id}_${encodeURIComponent(h.name.join(''))}${h.time ? `_${h.time}` : ''}`
    case 'legacy-pick-corrupt':
      return `pick_${h.cinema}_${id}_${h.raw}${h.time ? `_${h.time}` : ''}`
    case 'legacy-quicksub':
      return `quicksub_${h.cinema}_${id}${h.name ? `_${encodeURIComponent(h.name.join(''))}` : ''}`
    case 'legacy-plain':
      return `${h.action}_${h.cinema}_${id}${h.more ? `_${h.more}` : ''}`
    default:
      return h.data
  }
}

function model(h) {
  const id = String(h.session ?? '')
  switch (h.form) {
    case 'emitted':
      return {
        showall: { action: 'showall', args: [h.cinema, h.movieId, h.date] },
        quicksub: { action: 'quicksub', args: [h.cinema, id] },
        del: { action: 'del', args: [h.cinema, id] },
        pick: { action: 'pick', args: [h.cinema, id, h.time] },
        sub: { action: 'sub', args: [h.cinema, id, h.code] },
        suball: { action: 'suball', args: [h.cinema, id] },
        refresh: { action: 'refresh_dashboard', args: [] },
      }[h.template]
    case 'legacy-pick':
      return { action: 'pick', args: [h.cinema, id, h.time, h.name.join('')] }
    case 'legacy-pick-corrupt':
      return { action: 'pick', args: [h.cinema, id, h.time, h.raw] }
    case 'legacy-quicksub':
      return { action: 'quicksub', args: [h.cinema, id, h.name ? h.name.join('') : ''] }
    case 'legacy-plain':
      return { action: h.action, args: [h.cinema, id, ...(h.more ? [h.more] : [])] }
    default:
      return null
  }
}

const L1 = 'payload round trip'
oracleProperty({
  id: 'callback-payload/round-trip',
  law: {
    statement:
      'Every button payload the bot emits parses back to its action and IDs; a legacy underscore payload from an old message parses to the same action and arguments, with its URI-encoded title decoded even when the title holds underscores, or kept as sent when it no longer decodes; anything else parses to null, and no payload makes parsing throw.',
    authority:
      'AGENTS.md ANTI-PATTERNS: new callback_data uses the | separator with IDs only, parsed by parseCallback; the legacy underscore scheme is still accepted for old messages',
    limits: 'Does not check the 64-byte callback_data budget (test/unit.test.js does) or what handlers do with the arguments.',
  },
  histories: {
    arbitrary: historyArb,
    runs: 500,
    fixedSeeds: [1, 2],
    states: ['legacy-title-underscore', 'legacy-pick-untimed', 'corrupt-title'],
    constructed: [
      {
        name: 'legacy-title-underscore',
        enters: ['legacy-title-underscore'],
        build: () => ({ form: 'legacy-pick', cinema: 'VIV', session: 157699, name: ['A', ' ', '_', 'z'], time: '20:30' }),
      },
      {
        name: 'legacy-pick-untimed',
        enters: ['legacy-pick-untimed'],
        build: () => ({ form: 'legacy-pick', cinema: 'MVK', session: 162656, name: ['中', '_', '%'], time: '' }),
      },
      {
        name: 'corrupt-title',
        enters: ['corrupt-title'],
        build: () => ({ form: 'legacy-pick-corrupt', cinema: 'VIV', session: 157699, raw: '100%_off', time: '20:30' }),
      },
    ],
  },
  model,
  reached: (h) =>
    h.form === 'legacy-pick-corrupt'
      ? ['corrupt-title']
      : h.form !== 'legacy-pick' ? [] : h.time === '' ? ['legacy-pick-untimed'] : h.name.includes('_') ? ['legacy-title-underscore'] : [],
  driver: (h, observe) => {
    let parsed
    try {
      parsed = parseCallback(render(h))
    } catch (err) {
      parsed = { threw: String(err && err.message) }
    }
    observe('parsed', parsed)
  },
  check: (_h, observations, expected) =>
    differs('parsed', L1, observations.find((o) => o.checkpoint === 'parsed')?.value, expected) ?? pass,
  calibrations: [
    {
      name: 'title left encoded',
      law: L1,
      history: { constructed: 'legacy-title-underscore' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'parsed'
            ? { ...o, value: { ...o.value, args: [...o.value.args.slice(0, 3), encodeURIComponent(o.value.args[3])] } }
            : o,
        ),
    },
    {
      name: 'corrupt title dropped',
      law: L1,
      history: { constructed: 'corrupt-title' },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === 'parsed' ? { ...o, value: { ...o.value, args: [...o.value.args.slice(0, 3), ''] } } : o)),
    },
  ],
  owns: ['src/payload.js#parseCallback', 'src/payload.js#safeDecode'],
})
