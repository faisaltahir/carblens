const test = require('node:test')
const assert = require('node:assert')
const S = require('../artifact/sport.js')
const G = require('../artifact/glucose.js')
const base = { phase: 'before', trend: 'steady', active: 0, lowest24: 100, isf: 43, icr: 7.5, target: 120, increment: 1, effort: 0, minutes: 60 }
const c = x => S.check({ ...base, ...x })
const NOW = Date.UTC(2026, 11, 23, 12), M = 60000

test('a low comes before any sport, whatever the arrow says', () => {
  for (const trend of ['falling', 'steady', 'rising-fast', null]) {
    assert.equal(c({ glucose: 69, trend }).action, 'treat')
    assert.equal(c({ glucose: 53, trend }).action, 'stop')
  }
  assert.equal(c({ glucose: 85 }).action, 'wait')
  assert.deepEqual(c({ glucose: 85, active: 2 }).carbs, [20, 30])
})
test('carbs follow the arrow below the starting line', () => {
  // At the published level (126) an easy hour gives the published amounts.
  assert.deepEqual(c({ glucose: 126 }).carbs, [10, 15])
  assert.deepEqual(c({ glucose: 126, trend: 'falling' }).carbs, [20, 25])
  assert.deepEqual(c({ glucose: 126, trend: 'falling-fast' }).carbs, [25, 30])
  assert.equal(c({ glucose: 120, trend: 'rising' }).carbs, null)
  assert.equal(c({ glucose: 150 }).action, 'go')
})
test('active insulin or a recent low raises the line', () => {
  assert.equal(c({ glucose: 150, active: 2 }).action, 'eat')
  assert.equal(c({ glucose: 150, lowest24: 60 }).why, 'recent-low')
  assert.equal(c({ glucose: 130, phase: 'during' }).action, 'go')
  assert.equal(c({ glucose: 130, phase: 'during', active: 2 }).action, 'eat')
})
test('dropping towards the line counts', () => {
  assert.equal(c({ glucose: 190, trend: 'falling-fast' }).action, 'eat')
  assert.equal(c({ glucose: 170, trend: 'falling' }).action, 'eat')
  assert.equal(c({ glucose: 200, trend: 'falling' }).action, 'go')
})
test('insulin is only ever suggested above 270, before sport, at half a correction', () => {
  for (let g = 20; g <= 270; g++) for (const trend of ['falling-fast', 'falling', 'steady', 'rising', 'rising-fast', null]) assert.equal(c({ glucose: g, trend }).units, 0)
  assert.equal(c({ glucose: 300 }).units, 2)                      // (300-120)/43/2 = 2.09
  assert.equal(c({ glucose: 300, active: 3 }).units, 0)
  assert.equal(c({ glucose: 300, trend: 'falling' }).units, 0)
  assert.equal(c({ glucose: 300, phase: 'during' }).units, 0)
})
test('never answers without a reading or an arrow', () => {
  assert.equal(c({ glucose: null }).action, 'ask')
  assert.equal(c({ glucose: 150, trend: null }).why, 'trend')
})
test('carbs to carry and meal cuts', () => {
  const day = [{ id: 'golf', minutes: 60, effort: 0 }, { id: 'cricket', minutes: 120, effort: 1 }]
  assert.deepEqual(S.carry(day, 0), { rows: [{ id: 'golf', minutes: 60, grams: 15 }, { id: 'cricket', minutes: 120, grams: 40 }], total: 55 })
  assert.equal(S.carry(day, 2).total, 120)
  assert.deepEqual(S.carry(day, 0, 90).rows, [{ id: 'cricket', minutes: 90, grams: 30 }])
  assert.equal(S.cutBefore(30, 0), 0.25)
  assert.equal(S.cutBefore(180, 1), 0.75)
})
test('follows a session and works out what it needed', () => {
  const log = []
  for (let m = -15; m <= 400; m += 15) log.push([NOW + m * M, m < 0 ? 180 : m <= 120 ? 180 - m / 2 : m === 300 ? 66 : 120])
  const r = S.result(log, { at: NOW, until: NOW + 120 * M, carbs: 20 }, NOW + 400 * M, G.near, G.slice)
  assert.deepEqual([r.start, r.end, r.low, r.after, r.done], [180, 120, 120, 66, true])
  assert.equal(S.neededPerHour(r, 120, 40, 8), 16)                // 20 g + 60/5 = 32 g over 2 h
})
test('WHOOP data is read strictly and matched to the session', () => {
  const w = { id: 'a-1', start: NOW - 120 * M, end: NOW - 60 * M, sport: 'golf', strain: 8.2, avg: 104, max: 131, zones: [1, 2, 3, 4, 5, 6] }
  const f = S.parseWhoop({ v: 1, workouts: [w, { ...w, id: '<b>' }, { ...w, end: w.start }, null], days: [{ id: 'd', at: NOW - M, recovery: 300 }] }, NOW)
  assert.equal(f.workouts.length, 1)
  assert.equal(f.days[0].recovery, null)
  const near = { at: NOW - 125 * M, amount: 60 }
  assert.equal(S.match(w, [{ at: NOW - 600 * M, amount: 60 }, near]), near)
  assert.equal(S.match(w, [{ at: NOW - 600 * M, amount: 60 }]), null)
  assert.equal(S.sportOf('Cricket'), 'cricket')
  assert.equal(S.sportOf('ultimate'), 'cricket')
  assert.equal(S.sportOf('table-tennis'), 'other')
})
test('foods for sport carbs land near the grams asked for', () => {
  const names = (g, list) => S.portions(g, list).map(x => `${x.text} (${x.grams} g)`)
  assert.deepEqual(names(22.5, S.FUEL), ['1 medium banana (27 g)', '1 Medjool date (18 g)', '400 ml of sports drink (24 g)'])
  assert.deepEqual(names(12, S.FUEL), ['half a medium banana (14 g)', '200 ml of sports drink (12 g)', '2 small dates (10 g)'])
  assert.deepEqual(names(55, S.FUEL), ['2 medium bananas (54 g)', '3 Medjool dates (54 g)', '3 cereal bars (60 g)'])
  for (const g of [10, 15, 20, 30, 45, 70]) for (const x of S.portions(g, S.FUEL)) assert.ok(Math.abs(x.grams - g) <= g * 0.3, `${g}: ${x.text}`)
  assert.deepEqual(S.portions(0, S.FUEL), [])
})
test('a low gets fast sugar only', () => {
  const t = S.portions(17.5, S.FAST).map(x => x.text).join(', ')
  assert.equal(t, '4 glucose tablets, 200 ml of fruit juice, 150 ml of regular (not diet) soft drink')
  assert.ok(!/banana|date|bar/.test(S.FAST.map(f => f.one || f.ml).join(' ')))
})

test('effort follows heart rate, then strain, then the sport', () => {
  assert.deepEqual([110, 130, 150].map(avg => S.effortOf({ avg, strain: 1 }, 190, 'golf')), [0, 1, 2])
  assert.equal(S.effortOf({ avg: 150, strain: 9 }, null, 'golf'), 1)
  assert.equal(S.effortOf({ strain: null }, 190, 'football'), 2)
})
test('compares days only with enough on each side', () => {
  const d = Array.from({ length: 10 }, (_, i) => ({ x: i, y: i < 5 ? 150 : 130 }))
  assert.deepEqual(S.compare(d), { mid: 5, more: 130, less: 150, n: 10 })
  assert.equal(S.compare(d.slice(1)), null)
  assert.equal(S.compare(d.map(o => ({ ...o, x: 3 }))), null)
})

test('the first amount depends on the sport, its length and the glucose', () => {
  const g = x => c({ glucose: 95, ...x }).carbs[0]
  assert.deepEqual([g({}), g({ effort: 1, minutes: 120 }), g({ effort: 2 })], [15, 20, 25])
  assert.ok(g({ minutes: 20 }) < g({}))
  assert.ok(g({ effort: 1 }) > c({ glucose: 140, effort: 1 }).carbs[0])
  for (let glucose = 90; glucose < 220; glucose++) for (const trend of ['steady', 'falling', 'falling-fast']) for (const effort of [0, 1, 2]) for (const active of [0, 4]) {
    const r = c({ glucose, trend, effort, active, minutes: 240 }).carbs
    if (r) assert.ok(r[0] >= 10 && r[1] <= 35)
  }
})
test('weights can start from 90 without carbs, unless something else says otherwise', () => {
  assert.equal(c({ glucose: 95, weights: true }).why, 'weights')
  assert.equal(c({ glucose: 95, weights: true, active: 2 }).action, 'eat')
  assert.equal(c({ glucose: 95, weights: true, trend: 'falling' }).action, 'eat')
  assert.equal(c({ glucose: 85, weights: true }).action, 'wait')
})

test('WHOOP days land on the calendar day they were lived in', () => {
  const at = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime(), now = at(30, 21)
  const list = [
    { id: 'open', at: at(30, 2), end: null, strain: 5 },
    { id: 'late', at: at(28, 22, 16), end: at(30, 2), strain: 4.8, steps: 6000 },      // asleep before midnight: this is the 29th
    { id: 'long', at: at(28, 4, 33), end: at(28, 22, 16), strain: 5.6, steps: 5000 },
    { id: 'off', at: at(26, 1), end: at(27, 1), strain: 0, recovery: 14 }
  ]
  const s = S.bodyDays(list, now, 5)
  assert.deepEqual(s.map(x => x.d && x.d.id), ['off', null, 'long', 'late', 'open'])
  assert.equal(new Date(s[0].day).getDate(), 26)
  assert.deepEqual([s[0].d.strain, s[0].d.recovery], [null, 14])      // the band was off, so no strain rather than 0
  assert.equal(S.bodyDays([{ id: 'x', at: now - 3600000, end: null }], now, 1)[0].d.id, 'x')
})
