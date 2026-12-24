const test = require('node:test')
const assert = require('node:assert')
const I = require('../artifact/insight.js')
const M = 60000, H = 3600000, D = 86400000
const T = Date.UTC(2026, 11, 20)            // a midnight; tests treat UTC as local time
const dayStart = t => Math.floor(t / D) * D
// Readings every 15 minutes from `from` to `to` (ms), valued by f(ms)
const line = (from, to, f) => { const o = []; for (let t = from; t <= to; t += 15 * M) o.push([t, Math.round(f(t))]); return o }

test('stat gives count, middle and spread, and ignores blanks', () => {
  assert.deepEqual(I.stat([3, null, 1, 2]), { n: 3, mid: 2, lo: 1, hi: 3, min: 1, max: 3 })
  const s = I.stat([1, 2, 3, 4, 5])
  assert.equal(s.lo, 2); assert.equal(s.hi, 4)
  assert.equal(I.stat([]), null)
})

test('metrics: shares, variation and estimated HbA1c', () => {
  // 24 hours: 12 at 100, 6 at 200, 3 at 260, 2 at 60, 1 at 50
  const v = t => { const h = (t - T) / H; return h < 12 ? 100 : h < 18 ? 200 : h < 21 ? 260 : h < 23 ? 60 : 50 }
  const m = I.metrics(line(T, T + D - 15 * M, v), T, T + D)
  assert.equal(m.hours, 24)
  assert.equal(m.coverage, 1)
  assert.equal(m.inRange, 0.5)
  assert.equal(m.high, 9 / 24)
  assert.equal(m.veryHigh, 3 / 24)
  assert.equal(m.low, 3 / 24)
  assert.equal(m.veryLow, 1 / 24)
  assert.ok(Math.abs(m.mean - 139.58) < .1)
  assert.ok(Math.abs(m.gmi - (3.31 + 0.02392 * m.mean)) < 1e-9)
  assert.ok(m.cv > 40)
  assert.equal(I.metrics([], T, T + D), null)
})

test('metrics counts a burst of readings once and reports thin coverage', () => {
  const log = [[T, 100], [T + M, 300], [T + 2 * M, 300], [T + 3 * M, 300], [T + 30 * M, 100]]
  const m = I.metrics(log, T, T + D)
  assert.equal(m.hours, 0.5)
  assert.equal(m.high, 0.5)
  assert.ok(m.coverage < .05)
})

test('profile groups by local hour and leaves thin hours empty', () => {
  const log = []
  for (let d = 0; d < 3; d++) log.push(...line(T + d * D, T + d * D + 2 * H - 15 * M, t => ((t - T) % D) < H ? 100 + d * 10 : 200))
  const p = I.profile(log, T, T + 3 * D, t => new Date(t).getUTCHours())
  assert.equal(p.length, 24)
  assert.equal(p[0].n, 12); assert.equal(p[0].mid, 110); assert.equal(p[0].p10, 100); assert.equal(p[0].p90, 120)
  assert.equal(p[1].mid, 200)
  assert.deepEqual(p[5], { h: 5, n: 0 })
})

test('lows joins readings within 30 minutes into one low', () => {
  const log = [[T, 90], [T + 15 * M, 65], [T + 30 * M, 58], [T + 45 * M, 72], [T + 60 * M, 66], [T + 3 * H, 60]]
  const l = I.lows(log, T, T + D)
  assert.equal(l.length, 2)
  assert.deepEqual(l[0], { at: T + 15 * M, last: T + 60 * M, min: 58 })
})

test('lowCause: working insulin first, then sport, alcohol, or nothing logged', () => {
  const at = T + 12 * H, base = { at, active: 0, doses: [], sport: [], alcohol: [] }
  const meal = { at: at - 3 * H, units: 8, entry: 'm1', food: true }
  assert.equal(I.lowCause({ ...base, active: 2, doses: [meal] }).kind, 'meal')
  assert.equal(I.lowCause({ ...base, active: 2, doses: [meal] }).entry, 'm1')
  // both halves of a split dose are one entry, not stacking
  assert.equal(I.lowCause({ ...base, active: 3, doses: [meal, { ...meal, at: at - H, units: 4 }] }).kind, 'meal')
  assert.equal(I.lowCause({ ...base, active: 3, doses: [meal, { at: at - H, units: 2, entry: 'c1', food: false }] }).kind, 'stacked')
  assert.equal(I.lowCause({ ...base, active: 1, doses: [{ at: at - 2 * H, units: 2, entry: 'c1', food: false }] }).kind, 'correction')
  // insulin that has run out is not blamed
  assert.equal(I.lowCause({ ...base, active: 0.2, doses: [meal] }).kind, 'unexplained')
  const sport = { at: at - 10 * H, end: at - 9 * H }
  assert.equal(I.lowCause({ ...base, sport: [sport] }).kind, 'sport')
  assert.equal(I.lowCause({ ...base, sport: [{ at: at - 20 * H, end: at - 19 * H }] }).kind, 'unexplained')
  assert.equal(I.lowCause({ ...base, alcohol: [at - 5 * H] }).kind, 'alcohol')
  const both = I.lowCause({ ...base, active: 2, doses: [meal], sport: [sport], alcohol: [at - H] })
  assert.equal(both.kind, 'meal'); assert.deepEqual(both.also, ['sport', 'alcohol'])
  // sport that starts after the low began is not a cause
  assert.equal(I.lowCause({ ...base, sport: [{ at: at + H, end: at + 2 * H }] }).kind, 'unexplained')
})

test('slopeAt needs a current reading and an earlier one 8 to 25 minutes back', () => {
  const log = [[T, 100], [T + 15 * M, 130]]
  assert.equal(I.slopeAt(log, T + 15 * M), 2)
  assert.equal(I.slopeAt(log, T + 20 * M), 2)
  assert.equal(I.slopeAt(log, T + 30 * M), null)            // latest reading is 15 minutes old
  assert.equal(I.slopeAt([[T, 100], [T + 3 * M, 104]], T + 3 * M), null)
  assert.equal(I.slopeAt([[T, 100], [T + 40 * M, 104]], T + 40 * M), null)
})

test('forecast: flat with nothing on board, and follows the sensor slope at first', () => {
  const calm = { value: 120, slope: 0, active: () => 0, carbs: [], isf: 40, icr: 8 }
  assert.deepEqual(I.forecast(calm), [{ min: 30, value: 120 }, { min: 60, value: 120 }])
  const rising = I.forecast({ ...calm, slope: 2 })
  assert.equal(rising[0].value, 120 + Math.round(2 * 20 * (1 - Math.exp(-1.5))))
  assert.ok(rising[1].value - rising[0].value < 10)         // the carried slope fades
  assert.deepEqual(I.forecast({ ...calm, slope: null }), I.forecast(calm))
})

test('forecast: insulin pulls down, carbs still absorbing push up, and it stays in bounds', () => {
  // 2 u working now, 1.5 left in 30 minutes, 1 left in 60, and the sensor agrees
  const active = m => 2 - m / 60
  const x = { value: 150, slope: -40 / 60, active, carbs: [], isf: 40, icr: 8 }
  assert.deepEqual(I.forecast(x).map(f => f.value), [130, 110])
  // 48 g eaten an hour ago over 3 hours: 16 g an hour, worth 80 mg/dL an hour at 40 / 8
  const fed = { value: 150, slope: 80 / 60, active: () => 0, carbs: [{ grams: 48, agoMin: 60, absorbMin: 180 }], isf: 40, icr: 8 }
  assert.deepEqual(I.forecast(fed).map(f => f.value), [190, 230])
  // carbs that are fully absorbed add nothing
  assert.deepEqual(I.forecast({ ...fed, slope: 0, carbs: [{ grams: 48, agoMin: 200, absorbMin: 180 }] }).map(f => f.value), [150, 150])
  assert.equal(I.forecast({ ...x, value: 60, active: m => 5 - m / 20 })[1].value, 40)
})

test('backtest scores forecasts against what the sensor showed later', () => {
  // glucose falls 1 a minute; a forecast that knows nothing but the value is off by 30 and 60
  const log = line(T, T + 4 * H, t => 300 - (t - T) / M)
  const blind = I.backtest(log, T, T + 4 * H, (t, v) => ({ value: v, slope: null, active: () => 0, carbs: [], isf: 40, icr: 8 }))
  assert.equal(blind[30].mid, 30); assert.equal(blind[60].mid, 60); assert.equal(blind[60].bias, 60)
  assert.equal(blind[60].n, 13)                              // nothing to compare with in the last hour
  assert.equal(blind[60].flat, 60)                           // that forecast is exactly "no change"
  const skip = I.backtest(log, T, T + 4 * H, () => null)
  assert.deepEqual(skip, { 30: { n: 0 }, 60: { n: 0 } })
})

test('band uses the default error until enough forecasts are scored', () => {
  assert.equal(I.band(null, 30), 25)
  assert.equal(I.band({ 60: { n: 5, p80: 12 } }, 60), 40)
  assert.equal(I.band({ 60: { n: 40, p80: 31.4 } }, 60), 31)
  assert.equal(I.band({ 30: { n: 40, p80: 3 } }, 30), 10)
})

test('the 2-hour range widens and never narrows', () => {
  assert.deepEqual([0, 15, 30, 60, 90, 120].map(m => I.bandAt(null, m)), [0, 12.5, 25, 40, 50, 60])
  const own = { 30: { n: 40, p80: 20 }, 60: { n: 40, p80: 44 }, 90: { n: 40, p80: 38 }, 120: { n: 40, p80: 65 } }
  assert.deepEqual([60, 90, 120].map(m => I.bandAt(own, m)), [44, 44, 65])
  const calm = { value: 120, slope: 0, active: () => 0, carbs: [], isf: 40, icr: 8 }
  assert.deepEqual(I.forecast(calm, [90, 120]), [{ min: 90, value: 120 }, { min: 120, value: 120 }])
})

test('nights: the clean stretch starts 4 hours after the last food or insulin', () => {
  // dinner at 21:00, breakfast at 07:30. Glucose climbs 10 an hour all night.
  const log = line(T - 6 * H, T + 12 * H, t => 120 + (t - T) / H * 10)
  const n = I.nights({ log, events: [T - 3 * H, T + 7.5 * H], dayStart, from: T - D, to: T + 12 * H })
  assert.equal(n.length, 1)
  assert.equal(n[0].from, T + H); assert.equal(n[0].to, T + 7.5 * H)
  assert.equal(n[0].drift, 65); assert.equal(n[0].kind, 'rising'); assert.equal(n[0].perHour, 10)
  assert.equal(n[0].low, false)
})

test('nights: level, falling and low nights; broken or missing nights are left out', () => {
  const flat = line(T - 4 * H, T + 10 * H, () => 130)
  const one = x => I.nights({ log: flat, events: [], dayStart, from: T - D, to: T + 12 * H, ...x })
  assert.equal(one({})[0].kind, 'level')
  assert.equal(one({})[0].from, T - 2 * H); assert.equal(one({})[0].to, T + 10 * H)
  // a late dinner, a snack at 02:00 and a correction at 05:30 leave no clean 3 hours
  assert.equal(one({ events: [T - 3.5 * H, T + 2 * H, T + 5.5 * H] }).length, 0)
  // without the late dinner, 22:00 to 02:00 counts
  assert.equal(one({ events: [T + 2 * H, T + 5.5 * H] })[0].to, T + 2 * H)
  // a hole in the readings
  assert.equal(one({ log: flat.filter(r => r[0] < T + 2 * H || r[0] > T + 3.5 * H) }).length, 0)
  const drop = I.nights({ log: line(T - 4 * H, T + 10 * H, t => 150 - (t - T + 2 * H) / H * 8), events: [], dayStart, from: T - D, to: T + 12 * H })[0]
  assert.equal(drop.kind, 'falling'); assert.equal(drop.low, true); assert.equal(drop.min, 54)
  // several nights come newest first
  const week = I.nights({ log: line(T - 4 * D, T + 12 * H, () => 110), events: [], dayStart, from: T - 3 * D, to: T + 12 * H })
  assert.equal(week.length, 4); assert.ok(week[0].day > week[1].day)
})

test('shape groups meals and leaves out those without a key', () => {
  const rows = [{ rise: 40, peakMin: 60, t: 'before' }, { rise: 60, peakMin: 70, t: 'before' }, { rise: 110, peakMin: 95, t: 'after' }, { rise: 80, peakMin: 80, t: null }]
  const s = I.shape(rows, r => r.t)
  assert.equal(s.length, 2)
  const b = s.find(x => x.key === 'before')
  assert.equal(b.n, 2); assert.equal(b.rise.mid, 50); assert.equal(b.peakMin.mid, 65)
})

test('carbCheck reports a food only when every meal of it points the same way', () => {
  const m = (group, carbs, level) => ({ group, carbs, level, icr: 8 })
  const usual = [m('rice', 60, 7.5), m('rice', 60, 7.6), m('rice', 60, 7.4), m('toast', 30, 3.7), m('toast', 30, 3.8), m('toast', 30, 3.75)]
  assert.deepEqual(I.carbCheck(usual).foods, [])
  // biryani needed about 40% more insulin than its carb count asked for, every time
  const r = I.carbCheck([...usual, m('biryani', 60, 10.5), m('biryani', 60, 10), m('biryani', 60, 11)])
  assert.equal(r.n, 9); assert.equal(r.foods.length, 1)
  assert.equal(r.foods[0].group, 'biryani'); assert.equal(r.foods[0].n, 3); assert.ok(r.foods[0].rel > 1.3 && r.foods[0].lo > 1)
  // one ordinary result among them, and it is no longer reported
  assert.deepEqual(I.carbCheck([...usual, m('biryani', 60, 10.5), m('biryani', 60, 7), m('biryani', 60, 11)]).foods, [])
  // too few meals overall to know what usual looks like
  assert.deepEqual(I.carbCheck(usual.slice(0, 4)), { n: 4, foods: [] })
})
