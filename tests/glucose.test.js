const test = require('node:test')
const assert = require('node:assert')
const G = require('../artifact/glucose.js')
const T = Date.UTC(2026, 11, 20, 12), M = 60000
// Readings every 15 minutes from `from`, valued by f(minutes since T)
const curve = (f, from = -30, to = 300, skip = () => false) => { const o = []; for (let m = from; m <= to; m += 15) if (!skip(m)) o.push([T + m * M, f(m)]); return o }
const hill = m => m <= 0 ? 120 : m <= 75 ? 120 + m : Math.max(100, 195 - (m - 75) * .6)
const ev = x => ({ at: T, doses: [{ units: 8, at: T }], confirmed: true, nextAt: null, activeBefore: 0, foodBefore: false, ...x })
const later = T + 400 * M

test('merge keeps order, drops repeats and returns the same log when nothing is new', () => {
  const a = [[1, 100], [3, 110]]
  assert.deepEqual(G.merge(a, [[2, 105], [3, 999]]), [[1, 100], [2, 105], [3, 110]])
  assert.equal(G.merge(a, [[1, 100]]), a)
})
test('a clean meal: start, peak, 2 h and end', () => {
  const r = G.follow(curve(hill), ev(), later)
  assert.equal(r.spoiled, '')
  assert.deepEqual([r.start, r.peak, r.peakMin, r.end, r.endMin], [120, 195, 75, 100, 240])
  assert.equal(r.after2h, 168)
  assert.equal(G.levelDose(r, 8, 40), 7.5)
})
test('each reason a result cannot judge a ratio', () => {
  const why = (e, log = curve(hill), now = later) => G.follow(log, ev(e), now).spoiled
  assert.equal(why({}, curve(hill), T + 100 * M), 'unfinished')
  assert.equal(why({ nextAt: T + 90 * M }), 'overlap')
  assert.equal(why({ confirmed: false }), 'unconfirmed')
  assert.equal(why({ activeBefore: 2 }), 'earlier')
  assert.equal(why({ foodBefore: true }), 'food')
  assert.equal(why({ disturbed: true }), 'disturbed')
  assert.equal(why({}, curve(hill, -30, 300, m => m > 100 && m < 180)), 'gap')
  assert.equal(why({}, curve(m => m === 150 ? 61 : hill(m))), 'low')
  assert.equal(G.levelDose(G.follow(curve(hill), ev({ confirmed: false }), later), 8, 40), null)
})
test('nothing after the next meal or injection is blamed on this one', () => {
  const r = G.follow(curve(m => m > 120 ? 55 : hill(m)), ev({ nextAt: T + 100 * M }), later)
  assert.ok(r.low >= 70 && r.endMin <= 100)
  assert.equal(r.after2h, null)
})
test('a split dose is followed for 4 hours after its second part', () => {
  const r = G.follow(curve(hill, -30, 420), ev({ doses: [{ units: 5, at: T }, { units: 3, at: T + 150 * M }] }), T + 500 * M)
  assert.equal(r.endMin, 390)
})
test('no readings around the meal means no result', () => {
  assert.equal(G.follow(curve(hill, 60), ev(), later), null)
  assert.equal(G.follow([], ev(), later), null)
})
test('summary weighs time, not the number of readings, and joins one low', () => {
  const log = [[T, 100], [T + 15 * M, 200], [T + 16 * M, 200], [T + 17 * M, 200], [T + 30 * M, 60], [T + 45 * M, 65], [T + 120 * M, 60]]
  const s = G.summary(log, T, later)
  assert.equal(s.high, 1 / 5)
  assert.equal(s.lows.length, 2)
  assert.equal(s.lows[0].min, 60)
})

test('says the one thing that matters now', () => {
  const o = x => (G.outlook({ value: 110, dir: 'steady', active: 0, isf: 43, foodMin: 300, sport: null, ...x }) || {}).kind
  assert.equal(o({}), undefined)
  assert.equal(o({ value: 65 }), 'low')
  assert.equal(o({ active: 1 }), 'heading-low')                    // 110 - 43 = 67
  assert.equal(o({ active: 1, foodMin: 60 }), undefined)          // food is still coming in
  assert.equal(o({ dir: 'falling' }), 'falling')
  assert.equal(o({ sport: { name: 'Golf', agoMin: 120 } }), 'after-sport')
  assert.equal(o({ sport: { name: 'Golf', agoMin: 901 } }), undefined)
  assert.equal(o({ value: null, active: 5 }), undefined)          // never from an old reading
})
