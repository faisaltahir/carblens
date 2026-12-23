const test = require('node:test')
const assert = require('node:assert')
const S = require('../artifact/sport.js')
const G = require('../artifact/glucose.js')
const base = { phase: 'before', trend: 'steady', active: 0, lowest24: 100, isf: 43, target: 120, increment: 1 }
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
  assert.deepEqual(c({ glucose: 120 }).carbs, [10, 15])
  assert.deepEqual(c({ glucose: 120, trend: 'falling' }).carbs, [15, 25])
  assert.deepEqual(c({ glucose: 120, trend: 'falling-fast' }).carbs, [20, 35])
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
  assert.deepEqual(S.carry(180, 1, 0), { perHour: 20, total: 60 })
  assert.deepEqual(S.carry(60, 0, 2), { perHour: 30, total: 30 })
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
test('a screenshot reading keeps only believable numbers', () => {
  const s = S.parseShot({ sport: 'Golf', start: '9:05', end: 'x', strain: 99, avg: '104', hr: [[0, 90], [.5, 900], [.2, 100], [.4, 110], [1, 95]] })
  assert.deepEqual([s.start, s.end, s.strain, s.avg, s.hr.length], ['09:05', null, null, 104, 4])
  assert.equal(S.parseShot({ sport: 'Golf' }), null)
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
