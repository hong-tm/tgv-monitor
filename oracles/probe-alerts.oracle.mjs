// Oracles for the probe cycle (src/probe.js#runProbeCycle): alert delivery,
// deduplication, outage handling, alert copy, persistence, and reentrancy.
// TGV, Telegram and the state file are stubbed; nothing leaves the process.
import { createRequire } from 'node:module'
import fc from 'fast-check'
import { vi } from 'vitest'
import { differs, oracleProperty, pass, useOracleClock, violation } from '@tanstack/oracles'

const require = createRequire(import.meta.url)

// Credentials and transport must be fake before production loads.
process.env.TG_BOT_TOKEN = 'oracle-fake-token'
process.env.TG_CHAT_ID = '1'
// The alert's trigger time must be Kuala Lumpur time whatever the host zone.
process.env.TZ = 'UTC'
const record = (...args) => {
  if (world.recording) world.logs.push(args.map(String).join(' '))
}
console.log = record
console.error = record

const fs = require('node:fs')
const axios = require('axios')
const { DATA_FILE } = require('../src/config.js')

const world = { cycle: null, recording: false, delPending: false, fetches: {}, sends: [], saves: [], logs: [] }

const realWrite = fs.writeFileSync
const realRename = fs.renameSync
fs.writeFileSync = function (file, data, ...rest) {
  if (typeof file === 'string' && file.startsWith(DATA_FILE)) {
    if (world.recording && !world.cycle.saveOk) {
      world.saves.push('failed')
      throw new Error('ENOSPC: oracle save failure')
    }
    if (world.recording) world.saves.push(project(JSON.parse(String(data))))
    return
  }
  return realWrite.call(this, file, data, ...rest)
}
fs.renameSync = function (from, to, ...rest) {
  if (typeof to === 'string' && to.startsWith(DATA_FILE)) return
  return realRename.call(this, from, to, ...rest)
}

axios.post = async (url, payload) => {
  if (url.includes('/moviesession_gettickets')) return tgvAnswer(payload)
  if (url.includes('api.telegram.org') && url.endsWith('/sendMessage')) return telegramAnswer(payload)
  throw new Error(`oracle: unexpected request ${url}`)
}

const store = require('../src/store.js')
const { runProbeCycle } = await import('../src/probe.js')

const IDS = ['900001', '900002', '900003']
const TARGETS = { a: ['5785'], b: ['5759'], ab: ['5785', '5759'] }
const PRICE = { 5785: 600, 5759: 950, 6335: 1500 }
const QUOTA = 20
const SOLD_OUT = "Today's Promotion Limit Reached"
const OUTAGES = ['timeout', 'dns', 'http503']

// The ticket list one entry describes, in list order. Untargeted 6335 is
// always on sale so a target-filter bug shows up as an extra alert line.
function ticketsFor(entry) {
  if (entry.outcome === 'empty') return []
  const list = []
  for (const code of ['5785', '5759']) {
    const state = entry[`s${code}`]
    if (state !== 'absent') list.push({ code, state })
  }
  list.push({ code: '6335', state: 'on' })
  return list
}

function tgvAnswer(payload) {
  const index = IDS.indexOf(payload.sessionid)
  world.fetches[payload.sessionid] = (world.fetches[payload.sessionid] || 0) + 1
  if (world.cycle.delAt === 'fetch') applyDel()
  const entry = world.cycle.subs[index]
  if (entry.outcome === 'timeout')
    return Promise.reject(Object.assign(new Error('timeout of 8000ms exceeded'), { code: 'ECONNABORTED' }))
  if (entry.outcome === 'dns')
    return Promise.reject(Object.assign(new Error('getaddrinfo EAI_AGAIN api.tgv.com.my'), { code: 'EAI_AGAIN' }))
  if (entry.outcome === 'http503')
    return Promise.reject(
      Object.assign(new Error('Request failed with status code 503'), { response: { status: 503, data: '<html>' } }),
    )
  if (entry.outcome === 'dead')
    return { data: { success: false, error: { code: 'EX-V', message: 'Invalid session' } } }
  const tickets = ticketsFor(entry).map(({ code, state }) => ({
    ticketTypeCode: code,
    description: `T${code}`,
    priceInCents: PRICE[code],
    quantityAvailablePerOrder: state === 'zero' ? 0 : QUOTA,
    longDescription: state === 'soldout' ? `Promo. ${SOLD_OUT}` : 'Promo.',
  }))
  return { data: { success: true, results: { tickets } } }
}

// The owner runs /del while the cycle's first fetch, or first send, is in flight.
function applyDel() {
  if (!world.delPending) return
  world.delPending = false
  const target = IDS[world.cycle.del]
  store.setSubscriptions(store.getSubscriptions().filter((s) => s.sessionId !== target))
}

function telegramAnswer(payload) {
  const send = parseSend(String(payload.text), payload.reply_markup)
  world.sends.push(send)
  if (world.cycle.delAt === 'send') applyDel()
  const index = IDS.indexOf(send.session)
  const tg = index === -1 ? 'ok' : world.cycle.subs[index].tg
  if (tg === 'fail502')
    return Promise.reject(Object.assign(new Error('Request failed with status code 502'), { response: { status: 502 } }))
  if (tg === 'notok') return { data: { ok: false, description: 'Bad Request' } }
  return { data: { ok: true, result: { message_id: 1 } } }
}

const field = (text, pattern) => (text.match(pattern) || [])[1] ?? null
function parseSend(text, markup) {
  if (text.includes('放票通知')) {
    const session = field(text, /场次: <code>(\d+)<\/code>/)
    const lines = text
      .split('\n')
      .filter((line) => line.startsWith('🎫 '))
      .map((line) => {
        const [, desc = line, detail = ''] = line.match(/^🎫 <b>(.*?)<\/b> \((.*)\)$/) || []
        return {
          desc,
          price: (detail.match(/RM([\d.]+)/) || [])[1] ?? null,
          quotaShown: /剩余|\b20\b/.test(detail),
        }
      })
      .sort(byDesc)
    return {
      kind: 'alert',
      session,
      title: field(text, /电影: <b>《(.*?)》<\/b>/),
      showTime: field(text, /时间: <code>(.*?)<\/code>/),
      cinema: field(text, /影院: <b>(.*?)<\/b>/),
      time: field(text, /触发时间: <code>(.*?)<\/code>/),
      buttons: (markup?.inline_keyboard ?? []).flat().map((b) => ({ text: b.text, data: b.callback_data })),
      lines,
    }
  }
  if (text.includes('场次自动失效提醒')) {
    return { kind: 'notice', session: field(text, /电影《M?(\d+)》/), title: field(text, /电影《(.*?)》/) }
  }
  return { kind: 'other', session: null }
}

function parseLog(line) {
  if (line === '[Probe] 上一轮探测尚未结束，跳过本次触发') return { kind: 'skip' }
  const m = line.match(/^\[Probe\] (探测暂停计数|探测失败) \(([^/]*)\/([^)]*)\) failCount=(.*?): (.*)$/s)
  if (!m) return { kind: 'other', line }
  return { kind: m[1] === '探测失败' ? 'strike' : 'pause', cinema: m[2], session: m[3], failCount: m[4], message: m[5] }
}
const byJson = (x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)

const byDesc = (x, y) => (x.desc < y.desc ? -1 : x.desc > y.desc ? 1 : 0)
const bySession = (x, y) =>
  `${x.session}/${x.kind}` < `${y.session}/${y.kind}` ? -1 : `${x.session}/${x.kind}` > `${y.session}/${y.kind}` ? 1 : 0

// The persisted and in-memory shape the laws speak about.
function project(subs) {
  return subs
    .map((s) => ({
      id: s.sessionId,
      codes: Array.isArray(s.alertedCodes) ? [...s.alertedCodes].sort() : null,
      badge: s.alerted === true,
      strikes: s.failCount || 0,
    }))
    .sort((x, y) => (x.id < y.id ? -1 : 1))
}

function startSubs(history) {
  return history.starts.map((start, i) => {
    const sub = {
      sessionId: IDS[i],
      cinemaId: 'VIV',
      areaCategory: '0000000009',
      targetCodes: TARGETS[start.targets].slice(),
      failCount: start.strikes,
      alerted: start.start === 'legacy-alerted' || start.start === 'delivered',
    }
    if (start.named) Object.assign(sub, { movieTitle: `M${IDS[i]}`, showTime: '20:00' })
    if (start.start === 'fresh') sub.alertedCodes = []
    if (start.start === 'delivered') sub.alertedCodes = [TARGETS[start.targets][0]]
    return sub
  })
}

async function driver(history, observe) {
  const clock = useOracleClock()
  try {
    vi.setSystemTime(history.at)
    world.recording = false
    world.cycle = { saveOk: true }
    store.setSubscriptions(startSubs(history))
    // Clears a pending-save flag left by an earlier history.
    store.persistSubscriptions()
    for (const [k, cycle] of history.cycles.entries()) {
      world.cycle = cycle
      world.recording = true
      world.delPending = cycle.del !== -1
      world.fetches = {}
      world.sends = []
      world.saves = []
      world.logs = []
      const calls = cycle.overlap ? [runProbeCycle(), runProbeCycle()] : [runProbeCycle()]
      const settled = await Promise.allSettled(calls)
      world.recording = false
      world.delPending = false
      observe(`cycle ${k + 1}`, {
        results: settled.map((r) => r.status),
        fetches: { ...world.fetches },
        sends: [...world.sends].sort(bySession),
        saves: world.saves,
        subs: project(store.getSubscriptions()),
        logs: world.logs
          .filter((line) => line.startsWith('[Probe]'))
          .map(parseLog)
          .sort(byJson),
      })
    }
  } finally {
    clock.release()
  }
}

const ERROR_TEXT = {
  timeout: 'timeout of 8000ms exceeded',
  dns: 'getaddrinfo EAI_AGAIN api.tgv.com.my',
  http503: 'Request failed with status code 503',
  dead: 'TGV API EX-V: Invalid session',
}
// The trigger time as a Kuala Lumpur wall clock (UTC+8, no DST), HH:MM:SS.
function klTime(at) {
  const d = new Date(at + 8 * 3600 * 1000)
  return [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}

// The model: what the approved laws owe, cycle by cycle. It never imports
// production.
function model(history) {
  const subs = history.starts.map((start, i) => ({
    id: IDS[i],
    named: start.named,
    targets: TARGETS[start.targets],
    present: true,
    codes: start.start === 'fresh' ? [] : start.start === 'delivered' ? [TARGETS[start.targets][0]] : null,
    badge: start.start === 'legacy-alerted' || start.start === 'delivered',
    strikes: start.strikes,
    droppedByEmpty: new Set(),
  }))
  const reached = new Set()
  const cycles = []
  let pending = false
  const snapshot = () =>
    subs
      .filter((s) => s.present)
      .map((s) => ({ id: s.id, codes: s.codes === null ? null : [...s.codes].sort(), badge: s.badge, strikes: s.strikes }))

  for (const cycle of history.cycles) {
    const fetches = {}
    const sends = []
    const saves = []
    const logs = []
    // The owner's /del lands during the cycle's first fetch or first send.
    let delOpen = cycle.del !== -1
    const delDuring = (phase, sub) => {
      if (!delOpen || cycle.delAt !== phase) return
      delOpen = false
      const target = subs[cycle.del]
      if (!target.present) return
      target.present = false
      if (phase === 'fetch' && target !== sub) reached.add('del-other-mid-cycle')
      if (phase === 'send' && target === sub && sends.at(-1).kind === 'notice') reached.add('del-during-notice')
    }
    const send = (message, sub) => {
      sends.push(message)
      delDuring('send', sub)
    }
    const runOnce = () => {
      let dirty = false
      // The model follows production's concurrent dispatch: all present subs
      // launch their fetches in reverse order (so /del on fetch skips later
      // launches), then settled responses are handled (resolved TGV answers
      // before rejected transport errors, matching stub microtask order and
      // real-world fast-response vs 8s-timeout ordering). No law promises order.
      const order = subs.map((_, i) => i).filter((i) => subs[i].present).reverse()
      const launched = []
      for (const i of order) {
        const sub = subs[i]
        if (!sub.present) continue
        fetches[sub.id] = (fetches[sub.id] || 0) + 1
        delDuring('fetch', sub)
        launched.push(i)
      }
      const isOutage = (i) => OUTAGES.includes(cycle.subs[i].outcome)
      const settled = [...launched.filter((i) => !isOutage(i)), ...launched.filter(isOutage)]
      for (const i of settled) {
        const sub = subs[i]
        const entry = cycle.subs[i]
        if (!sub.present) {
          if (entry.outcome === 'dead' && sub.strikes >= 14) reached.add('del-in-flight-dead')
          continue
        }
        const tgOk = entry.tg === 'ok'
        if (entry.outcome === 'list' || entry.outcome === 'empty') {
          sub.strikes = 0
          const avail = ticketsFor(entry)
            .filter((t) => sub.targets.includes(t.code) && t.state === 'on')
            .map((t) => t.code)
          if (sub.codes === null) {
            // A legacy record: codes on sale at its first answer were delivered.
            if (sub.badge && avail.length > 0) reached.add('legacy-migrated')
            sub.codes = sub.badge ? avail.slice() : []
          }
          const armed = sub.codes.filter((c) => avail.includes(c))
          if (armed.length !== sub.codes.length) {
            if (entry.outcome === 'empty') for (const c of sub.codes) sub.droppedByEmpty.add(c)
            sub.codes = armed
            dirty = true
          }
          const fresh = avail.filter((c) => !sub.codes.includes(c))
          if (fresh.length > 0) {
            if (!sub.named) reached.add('untitled-alert')
            send(
              {
                kind: 'alert',
                session: sub.id,
                title: sub.named ? `M${sub.id}` : '电影',
                showTime: sub.named ? '20:00' : '',
                cinema: 'VIV',
                time: klTime(history.at),
                buttons: [{ text: '🔍 查看当前票况', data: 'refresh_dashboard' }],
                lines: avail
                  .map((c) => ({ desc: `T${c}`, price: String(PRICE[c] / 100), quotaShown: false }))
                  .sort(byDesc),
              },
              sub,
            )
            if (!tgOk) reached.add('alert-send-failed')
            else {
              if (fresh.some((c) => sub.droppedByEmpty.has(c))) reached.add('reopen-after-empty')
              for (const c of fresh) sub.droppedByEmpty.delete(c)
              sub.codes.push(...fresh)
              sub.badge = true
              dirty = true
            }
          } else if (avail.length === 0 && sub.badge) {
            sub.badge = false
            dirty = true
          }
        } else if (entry.outcome === 'dead') {
          sub.strikes += 1
          logs.push({ kind: 'strike', cinema: 'VIV', session: sub.id, failCount: String(sub.strikes), message: ERROR_TEXT.dead })
          if (sub.strikes >= 15) {
            send({ kind: 'notice', session: sub.id, title: sub.named ? `M${sub.id}` : sub.id }, sub)
            if (!tgOk) reached.add('notice-send-failed')
            else if (sub.present) {
              // A sub the owner deleted while its notice was in flight is
              // already gone; nothing else is removed in its place.
              sub.present = false
              dirty = true
              reached.add('dead-removed')
            }
          }
        } else {
          if (sub.strikes > 0) reached.add('outage-paused')
          logs.push({ kind: 'pause', cinema: 'VIV', session: sub.id, failCount: String(sub.strikes), message: ERROR_TEXT[entry.outcome] })
        }
      }
      if (dirty || pending) {
        if (!dirty) reached.add('save-retry')
        if (cycle.saveOk) {
          pending = false
          saves.push(snapshot())
        } else {
          pending = true
          saves.push('failed')
        }
      }
      return order.length
    }
    const probed = runOnce()
    if (cycle.overlap) {
      // A cycle with no subscription never awaits, so a second call starts
      // after it ends and is a cycle of its own.
      if (probed > 0) {
        reached.add('overlap')
        logs.push({ kind: 'skip' })
      } else runOnce()
    }
    cycles.push({
      results: cycle.overlap ? ['fulfilled', 'fulfilled'] : ['fulfilled'],
      fetches,
      sends: sends.sort(bySession),
      saves,
      subs: snapshot(),
      logs: logs.sort(byJson),
    })
  }
  return { cycles, reached: [...reached] }
}

// Histories.
const startArb = fc.record({
  targets: fc.constantFrom('a', 'b', 'ab'),
  start: fc.constantFrom('fresh', 'delivered', 'legacy-alerted', 'legacy-quiet'),
  strikes: fc.constantFrom(0, 13),
  named: fc.boolean(),
})
const ticketStateArb = fc.constantFrom('on', 'zero', 'soldout', 'absent')
const entryArb = fc.record({
  outcome: fc.oneof(
    { weight: 6, arbitrary: fc.constant('list') },
    { weight: 1, arbitrary: fc.constant('empty') },
    { weight: 2, arbitrary: fc.constant('dead') },
    { weight: 1, arbitrary: fc.constantFrom(...OUTAGES) },
  ),
  s5785: ticketStateArb,
  s5759: ticketStateArb,
  tg: fc.oneof({ weight: 4, arbitrary: fc.constant('ok') }, { weight: 1, arbitrary: fc.constantFrom('fail502', 'notok') }),
})
const cycleArb = fc.record({
  subs: fc.tuple(entryArb, entryArb, entryArb),
  saveOk: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  del: fc.oneof({ weight: 8, arbitrary: fc.constant(-1) }, { weight: 1, arbitrary: fc.constantFrom(0, 1, 2) }),
  delAt: fc.constantFrom('fetch', 'send'),
  overlap: fc.oneof({ weight: 8, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
})
// Instants where Kuala Lumpur and UTC wall clocks differ.
const historyArb = fc.record({
  at: fc.constantFrom(Date.UTC(2026, 11, 11, 4, 5, 6), Date.UTC(2026, 11, 11, 17, 59, 1)),
  starts: fc.tuple(startArb, startArb, startArb),
  cycles: fc.array(cycleArb, { minLength: 1, maxLength: 20 }),
})

const ON = { outcome: 'list', s5785: 'on', s5759: 'on', tg: 'ok' }
// Rewrites the first cycles of a generated history so subscription 0 meets a
// scripted sequence; the other subscriptions and later cycles stay generated.
function script(g, start, steps) {
  const starts = [{ ...g.starts[0], ...start }, g.starts[1], g.starts[2]]
  const head = steps.map((step, k) => {
    const base = g.cycles[k] ?? g.cycles[0]
    const subs = step.all
      ? [step.all, step.all, step.all]
      : [{ ...base.subs[0], ...step.sub0 }, base.subs[1], base.subs[2]]
    return { ...base, del: -1, overlap: false, ...step.cycle, subs }
  })
  return { at: g.at, starts, cycles: [...head, ...g.cycles.slice(head.length)].slice(0, 20) }
}

const constructed = [
  {
    name: 'reopen-after-empty',
    enters: ['reopen-after-empty'],
    build: (g) =>
      script(g, { targets: 'a', start: 'fresh', strikes: 0 }, [
        { sub0: ON },
        { sub0: { outcome: 'empty' } },
        { sub0: ON },
      ]),
  },
  {
    name: 'outage-paused',
    enters: ['outage-paused'],
    build: (g) =>
      script(g, { strikes: 13 }, [
        { sub0: { outcome: 'dead', tg: 'ok' } },
        { sub0: { outcome: 'timeout', tg: 'ok' } },
        { sub0: { outcome: 'dns', tg: 'ok' } },
        { sub0: { outcome: 'http503', tg: 'ok' } },
        { sub0: { outcome: 'list', tg: 'ok' } },
      ]),
  },
  {
    name: 'dead-removed',
    enters: ['dead-removed'],
    build: (g) =>
      script(g, { strikes: 13 }, [{ sub0: { outcome: 'dead', tg: 'ok' } }, { sub0: { outcome: 'dead', tg: 'ok' } }]),
  },
  {
    name: 'notice-send-failed',
    enters: ['notice-send-failed', 'dead-removed'],
    build: (g) =>
      script(g, { strikes: 13 }, [
        { sub0: { outcome: 'dead', tg: 'ok' } },
        { sub0: { outcome: 'dead', tg: 'fail502' } },
        { sub0: { outcome: 'dead', tg: 'ok' } },
      ]),
  },
  {
    name: 'alert-send-failed',
    enters: ['alert-send-failed'],
    build: (g) =>
      script(g, { targets: 'a', start: 'fresh', strikes: 0 }, [{ sub0: { ...ON, tg: 'notok' } }, { sub0: ON }]),
  },
  {
    name: 'legacy-migrated',
    enters: ['legacy-migrated'],
    build: (g) =>
      script(g, { targets: 'ab', start: 'legacy-alerted', strikes: 0 }, [
        { sub0: { ...ON, s5759: 'zero' } },
        { sub0: ON },
      ]),
  },
  {
    name: 'del-other-mid-cycle',
    enters: ['del-other-mid-cycle'],
    build: (g) => ({
      ...script(g, {}, [{ all: ON, cycle: { del: 0, delAt: 'fetch' } }]),
      starts: g.starts.map((s) => ({ ...s, strikes: 0 })),
    }),
  },
  {
    name: 'del-in-flight-dead',
    enters: ['del-in-flight-dead'],
    build: (g) => ({
      ...script(g, {}, [
        { all: { ...ON, outcome: 'dead' } },
        { all: { ...ON, outcome: 'dead' }, cycle: { del: 2, delAt: 'fetch' } },
      ]),
      starts: g.starts.map((s) => ({ ...s, strikes: 13 })),
    }),
  },
  {
    name: 'del-during-notice',
    enters: ['del-during-notice'],
    build: (g) => ({
      ...script(g, {}, [
        { all: { ...ON, outcome: 'dead' } },
        { all: { ...ON, outcome: 'dead' }, cycle: { del: 2, delAt: 'send' } },
      ]),
      starts: g.starts.map((s) => ({ ...s, strikes: 13 })),
    }),
  },
  {
    name: 'untitled-alert',
    enters: ['untitled-alert'],
    build: (g) => script(g, { targets: 'a', start: 'fresh', strikes: 0, named: false }, [{ sub0: ON }]),
  },
  {
    name: 'overlap',
    enters: ['overlap'],
    build: (g) => script(g, {}, [{ all: ON, cycle: { overlap: true } }]),
  },
  {
    name: 'save-retry',
    enters: ['save-retry'],
    build: (g) => ({
      ...script(g, { targets: 'a', start: 'fresh', strikes: 0 }, [
        { sub0: ON, cycle: { saveOk: false } },
        { all: { ...ON, outcome: 'timeout' }, cycle: { saveOk: true } },
      ]),
      starts: [{ ...g.starts[0], targets: 'a', start: 'fresh', strikes: 0 }, ...g.starts.slice(1).map((s) => ({ ...s, strikes: 0 }))],
    }),
  },
]

const histories = {
  arbitrary: historyArb,
  states: constructed.map((c) => c.name),
  runs: 100,
  fixedSeeds: [1, 2],
  constructed,
}

const DECISION = 'Decision by hong-tm, 2026-12-10 (chat: approved laws L1-L6)'
const cyclesOf = (trace) => trace.filter((o) => o.checkpoint.startsWith('cycle '))
const reached = (_plan, _trace, expected) => expected.reached

// Applies `judge` to each cycle's observation and owed value in order.
function eachCycle(observations, expected, law, judge) {
  const seen = cyclesOf(observations)
  if (seen.length !== expected.cycles.length)
    return violation('cycles', `observed ${seen.length} cycles, owed ${expected.cycles.length}`, law)
  for (const [k, obs] of seen.entries()) {
    const verdict = judge(obs.checkpoint, obs.value, expected.cycles[k])
    if (verdict) return verdict
  }
  return pass
}

const alertSessions = (sends) =>
  sends
    .filter((s) => s.kind === 'alert')
    .map((s) => s.session)
    .sort()
const without = (list, removed) => {
  const rest = [...removed]
  return list.filter((x) => {
    const at = rest.indexOf(x)
    if (at === -1) return true
    rest.splice(at, 1)
    return false
  })
}
const corruptCycle = (trace, pick, change) => {
  const at = trace.findIndex((o) => o.checkpoint.startsWith('cycle ') && pick(o.value))
  if (at === -1) return undefined
  const copy = [...trace]
  copy[at] = { ...trace[at], value: change(structuredClone(trace[at].value)) }
  return copy
}

const L1 = 'on-sale alert delivered'
oracleProperty({
  id: 'probe-alerts/on-sale-alert-delivered',
  law: {
    statement:
      'In every cycle where a target code is on sale and its alert has not been confirmed since the code last went off sale (sold-out marker, quota 0, absent, or an empty ticket list), the probe sends an alert for that subscription; a send Telegram does not confirm is retried the next cycle.',
    authority: 'STRATEGY.md Vision: "a duplicate alert is acceptable, a silent miss is not"; README re-arm promise; ' + DECISION,
    limits: 'Says nothing about the alert text (on-sale-alert-content) or extra alerts (no-duplicate-alert).',
  },
  histories,
  model,
  reached,
  driver,
  check: (_plan, observations, expected) =>
    eachCycle(observations, expected, L1, (checkpoint, obs, owed) => {
      const missing = without(alertSessions(owed.sends), alertSessions(obs.sends))
      return missing.length
        ? violation(checkpoint, `missing alert for ${missing.join(', ')}`, L1, {
            actual: alertSessions(obs.sends),
            expected: alertSessions(owed.sends),
          })
        : undefined
    }),
  calibrations: [
    {
      name: 'reopen alert dropped',
      law: L1,
      difference: 'missing alert',
      history: { constructed: 'reopen-after-empty' },
      corrupt: (trace) =>
        corruptCycle(
          trace,
          (v) => v.sends.some((s) => s.kind === 'alert'),
          (v) => ({ ...v, sends: v.sends.filter((s) => s.kind !== 'alert') }),
        ),
    },
  ],
  owns: ['src/probe.js#runProbeCycle'],
})

const L2 = 'no duplicate alert'
oracleProperty({
  id: 'probe-alerts/no-duplicate-alert',
  law: {
    statement:
      'Once Telegram confirms an alert for a code, the probe sends no further alert for that subscription until one of its target codes is on sale and unconfirmed again; a legacy record (no per-code list) treats the codes on sale at its first answer as already delivered.',
    authority: 'STRATEGY.md Vision (alert counts as delivered only after Telegram confirms the send); ' + DECISION,
    limits: 'Says nothing about missed alerts (on-sale-alert-delivered).',
  },
  histories,
  model,
  reached,
  driver,
  check: (_plan, observations, expected) =>
    eachCycle(observations, expected, L2, (checkpoint, obs, owed) => {
      const extra = without(alertSessions(obs.sends), alertSessions(owed.sends))
      return extra.length
        ? violation(checkpoint, `unowed alert for ${extra.join(', ')}`, L2, {
            actual: alertSessions(obs.sends),
            expected: alertSessions(owed.sends),
          })
        : undefined
    }),
  calibrations: [
    {
      name: 'confirmed alert repeated',
      law: L2,
      difference: 'unowed alert',
      history: { constructed: 'alert-send-failed' },
      corrupt: (trace) =>
        corruptCycle(
          trace,
          (v) => v.sends.some((s) => s.kind === 'alert'),
          (v) => ({ ...v, sends: [...v.sends, v.sends.find((s) => s.kind === 'alert')] }),
        ),
    },
  ],
  owns: ['src/probe.js#runProbeCycle'],
})

const L3 = 'outage keeps subscriptions'
const lifecycle = (v) => ({
  present: v.subs.map((s) => s.id),
  strikes: Object.fromEntries(v.subs.map((s) => [s.id, s.strikes])),
  notices: v.sends.filter((s) => s.kind === 'notice').map((s) => s.session),
})
oracleProperty({
  id: 'probe-alerts/outage-keeps-subscriptions',
  law: {
    statement:
      "A network error, timeout, or HTTP error from TGV neither adds nor clears a strike. Only TGV's explicit dead-session answer (success:false) adds one, any ticket answer clears them, and a subscription is removed only after 15 consecutive strikes and a removal notice Telegram confirms.",
    authority: 'STRATEGY.md Vision: "A TGV or host outage does not remove subscriptions"; Direction item 1; ' + DECISION,
    limits: 'Does not cover how an outage reaches the owner (Direction item 1, not built yet).',
  },
  histories,
  model,
  reached,
  driver,
  check: (_plan, observations, expected) =>
    eachCycle(observations, expected, L3, (checkpoint, obs, owed) =>
      differs(checkpoint, L3, lifecycle(obs), lifecycle(owed)),
    ),
  calibrations: [
    {
      name: 'outage strips a subscription',
      law: L3,
      history: { constructed: 'outage-paused' },
      corrupt: (trace) =>
        corruptCycle(
          trace,
          (v) => v.subs.some((s) => s.id === IDS[0]),
          (v) => ({ ...v, subs: v.subs.filter((s) => s.id !== IDS[0]) }),
        ),
    },
  ],
  owns: ['src/probe.js#runProbeCycle'],
})

const L4 = 'alert content'
const contentOf = (sends) => Object.fromEntries(sends.filter((s) => s.kind !== 'other').map((s) => [`${s.kind} ${s.session}`, s]))
oracleProperty({
  id: 'probe-alerts/on-sale-alert-content',
  law: {
    statement:
      'An alert names the movie (or 电影 when unknown), show time, cinema, session and Kuala Lumpur trigger time, carries the 查看当前票况 button, and lists every target code on sale with its price; no line labels the per-order cap as remaining stock. A removal notice names the movie, or the session when the title is unknown.',
    authority: 'STRATEGY.md Vision: "a per-order cap is never labelled as remaining stock"; ' + DECISION + ' (3A: drop the number)',
    limits: 'Judges only messages both sides agree were owed; whether one is owed belongs to the delivery laws.',
  },
  histories,
  model,
  reached,
  driver,
  check: (_plan, observations, expected) =>
    eachCycle(observations, expected, L4, (checkpoint, obs, owed) => {
      const seen = contentOf(obs.sends)
      const want = contentOf(owed.sends)
      for (const key of Object.keys(seen).filter((k) => k in want).sort()) {
        const verdict = differs(checkpoint, L4, seen[key], want[key])
        if (verdict) return verdict
      }
      return undefined
    }),
  calibrations: [
    {
      name: 'per-order cap shown as remaining',
      law: L4,
      history: { constructed: 'reopen-after-empty' },
      corrupt: (trace) =>
        corruptCycle(
          trace,
          (v) => v.sends.some((s) => s.kind === 'alert'),
          (v) => ({
            ...v,
            sends: v.sends.map((s) =>
              s.kind === 'alert' ? { ...s, lines: s.lines.map((l) => ({ ...l, quotaShown: true })) } : s,
            ),
          }),
        ),
    },
  ],
  owns: ['src/probe.js#runProbeCycle'],
})

const L5 = 'state saved'
const stateOf = (v) => ({ results: v.results, saves: v.saves, subs: v.subs })
oracleProperty({
  id: 'probe-alerts/state-saved',
  law: {
    statement:
      'A cycle saves when delivery state, the /list badge, or the subscription list changed, retries a failed save in the next cycle, keeps that state in memory, and resolves even when the save fails.',
    authority: 'AGENTS.md Persistence convention (persistSubscriptions, retry flag); ' + DECISION,
    limits: 'The save itself is stubbed; atomic write and quarantine belong to src/store.js.',
  },
  histories,
  model,
  reached,
  driver,
  check: (_plan, observations, expected) =>
    eachCycle(observations, expected, L5, (checkpoint, obs, owed) =>
      differs(checkpoint, L5, stateOf(obs), stateOf(owed)),
    ),
  calibrations: [
    {
      name: 'retried save skipped',
      law: L5,
      history: { constructed: 'save-retry' },
      corrupt: (trace) =>
        corruptCycle(
          trace,
          (v) => v.saves.length > 0 && v.saves[0] !== 'failed',
          (v) => ({ ...v, saves: [] }),
        ),
    },
  ],
  owns: ['src/probe.js#runProbeCycle'],
})

const L6 = 'one probe per cycle'
oracleProperty({
  id: 'probe-alerts/one-probe-per-cycle',
  law: {
    statement:
      'A cycle asks TGV once about each subscription present when it reaches it, never about one deleted before its turn, and a call made while a cycle is running does nothing.',
    authority: 'src/probe.js reentrancy guard; ' + DECISION + ' (L6)',
    limits: 'Says nothing about probe order; the model places a mid-cycle /del by the order production uses.',
  },
  histories,
  model,
  reached,
  driver,
  check: (_plan, observations, expected) =>
    eachCycle(observations, expected, L6, (checkpoint, obs, owed) =>
      differs(checkpoint, L6, obs.fetches, owed.fetches),
    ),
  calibrations: [
    {
      name: 'overlapping call probes again',
      law: L6,
      history: { constructed: 'overlap' },
      corrupt: (trace) =>
        corruptCycle(
          trace,
          (v) => Object.keys(v.fetches).length > 0,
          (v) => {
            const first = Object.keys(v.fetches)[0]
            return { ...v, fetches: { ...v.fetches, [first]: v.fetches[first] + 1 } }
          },
        ),
    },
  ],
  owns: ['src/probe.js#runProbeCycle'],
})

const L7 = 'probe log'
oracleProperty({
  id: 'probe-alerts/probe-log',
  law: {
    statement:
      'Every paused probe and every strike writes one [Probe] log line naming cinema, session, the strike count and the error message, and a skipped overlapping call writes one line saying so; a subscription deleted mid-fetch writes none.',
    authority:
      'AGENTS.md NOTES: production failures are diagnosed from the pm2 error log (the 2026-11-01 IPv4 verification read it); ' + DECISION,
    limits: 'Checks [Probe] lines only; Telegram and store log lines belong to their modules.',
  },
  histories,
  model,
  reached,
  driver,
  check: (_plan, observations, expected) =>
    eachCycle(observations, expected, L7, (checkpoint, obs, owed) => differs(checkpoint, L7, obs.logs, owed.logs)),
  calibrations: [
    {
      name: 'pause not logged',
      law: L7,
      history: { constructed: 'outage-paused' },
      corrupt: (trace) =>
        corruptCycle(
          trace,
          (v) => v.logs.some((l) => l.kind === 'pause'),
          (v) => ({ ...v, logs: v.logs.filter((l) => l.kind !== 'pause') }),
        ),
    },
  ],
  owns: ['src/probe.js#runProbeCycle'],
})
