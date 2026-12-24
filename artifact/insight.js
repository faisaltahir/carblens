// Deeper questions asked of the same data: the standard clinic numbers, the pattern across
// the day, why each low happened, whether nights hold level, where glucose is heading, and
// what injection timing and food do to the rise. Pure: no page, storage or clock access, so
// tests/insight.test.js can run it. build.py puts it before adapter.js.
// Readings are [[ms, mg/dL], ...], oldest first. Nothing here changes a dose or a setting.
const InsightLab = (() => {
  const MIN = 60000, HOUR = 3600000
  const LOW = 70, VERY_LOW = 54, HIGH = 180, VERY_HIGH = 250
  const LEVEL = 30              // a night that ends within this of its start held level
  const BAND = { 30: 25, 60: 40, 90: 50, 120: 60 }   // forecast error to assume until this person's own is known
  const SCORED_MIN = 30         // forecasts to score before their error replaces BAND

  const quant = (a, p) => { const i = (a.length - 1) * p, lo = Math.floor(i); return a[lo] + (a[Math.min(a.length - 1, lo + 1)] - a[lo]) * (i - lo) }
  // Count, middle value and the spread around it: the middle half from 4 values, else all of them.
  function stat(values) {
    const a = values.filter(v => v != null && isFinite(v)).sort((x, y) => x - y)
    if (!a.length) return null
    return { n: a.length, mid: quant(a, .5), lo: a.length >= 4 ? quant(a, .25) : a[0], hi: a.length >= 4 ? quant(a, .75) : a[a.length - 1], min: a[0], max: a[a.length - 1] }
  }
  function slice(log, from, to) {
    let lo = 0, hi = log.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (log[mid][0] < from) lo = mid + 1; else hi = mid }
    const out = []
    for (let i = lo; i < log.length && log[i][0] <= to; i++) out.push(log[i])
    return out
  }
  // 15-minute averages, so bursts of readings don't count extra.
  function slots(log, from, to) {
    const by = new Map()
    for (const [t, v] of slice(log, from, to)) { const k = Math.floor(t / (15 * MIN)), s = by.get(k) || [0, 0]; s[0] += v; s[1]++; by.set(k, s) }
    return [...by].map(([k, s]) => [k * 15 * MIN, s[0] / s[1]])
  }

  // The numbers a clinic reads from a sensor (international consensus, Battelino 2019).
  // gmi estimates HbA1c from the average (Bergenstal 2018). coverage is against the whole window.
  function metrics(log, from, to) {
    const v = slots(log, from, to).map(s => s[1]), n = v.length
    if (!n) return null
    const mean = v.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / n)
    const share = f => v.filter(f).length / n
    return {
      hours: n / 4, coverage: Math.min(1, n / Math.max(1, Math.round((to - from) / (15 * MIN)))), mean, cv: sd / mean * 100, gmi: 3.31 + 0.02392 * mean,
      low: share(x => x < LOW), veryLow: share(x => x < VERY_LOW), high: share(x => x > HIGH), veryHigh: share(x => x > VERY_HIGH),
      inRange: share(x => x >= LOW && x <= HIGH)
    }
  }
  // Glucose by hour of the day: the middle value, the middle half and the middle 80%.
  // hourOf(ms) gives the local hour. Hours with under 4 quarter-hours of data carry only n.
  function profile(log, from, to, hourOf) {
    const by = Array.from({ length: 24 }, () => [])
    for (const [t, v] of slots(log, from, to)) by[hourOf(t)].push(v)
    return by.map((a, h) => {
      a.sort((x, y) => x - y)
      return a.length < 4 ? { h, n: a.length } : { h, n: a.length, p10: quant(a, .1), p25: quant(a, .25), mid: quant(a, .5), p75: quant(a, .75), p90: quant(a, .9) }
    })
  }

  // Each time under 70. Readings under 70 within 30 minutes of each other are one low.
  function lows(log, from, to) {
    const out = []
    for (const [t, v] of slice(log, from, to)) {
      if (v >= LOW) continue
      const l = out[out.length - 1]
      if (l && t - l.last <= 30 * MIN) { l.last = t; l.min = Math.min(l.min, v) } else out.push({ at: t, last: t, min: v })
    }
    return out
  }
  // The likeliest reason for one low.
  //   x = { at, active: units of rapid insulin working when it began,
  //         doses: [{ at, units, entry, food }]   entry: id of the meal or injection, food: it had carbs
  //         sport: [{ at, end }], alcohol: [ms] }
  // Rapid insulin still working comes first: two entries in 5 hours is stacking, a dose without
  // food is a correction that overshot, otherwise the meal dose was more than the meal needed.
  // With none working: sport in the last 15 hours, then alcohol in the last 12, else nothing
  // logged explains it, which points at long-acting insulin.
  function lowCause(x) {
    const t = x.at, recent = x.doses.filter(d => d.units > 0 && d.at <= t && t - d.at <= 5 * HOUR).sort((a, b) => a.at - b.at)
    const sport = x.sport.filter(s => s.at <= t && t - s.end <= 15 * HOUR).sort((a, b) => b.end - a.end)[0] || null
    const alcohol = x.alcohol.some(a => a <= t && t - a <= 12 * HOUR)
    const last = recent[recent.length - 1]
    let kind
    if (x.active >= 0.5 && last) kind = new Set(recent.map(d => d.entry)).size >= 2 ? 'stacked' : last.food ? 'meal' : 'correction'
    else kind = sport ? 'sport' : alcohol ? 'alcohol' : 'unexplained'
    const also = []
    if (sport && kind !== 'sport') also.push('sport')
    if (alcohol && kind !== 'alcohol') also.push('alcohol')
    return { kind, also, entry: kind === 'stacked' || kind === 'meal' || kind === 'correction' ? last.entry : null, sport }
  }

  // Rate of change at t in mg/dL a minute, from the reading at t and one 8 to 25 minutes before.
  function slopeAt(log, t) {
    const a = slice(log, t - 35 * MIN, t)
    const last = a[a.length - 1]
    if (!last || t - last[0] > 10 * MIN) return null
    for (let i = a.length - 2; i >= 0; i--) {
      const dt = (last[0] - a[i][0]) / MIN
      if (dt >= 8 && dt <= 25) return (last[1] - a[i][1]) / dt
    }
    return null
  }
  // Where glucose is likely to be at each of `mins` minutes from now.
  //   x = { value, slope: mg/dL a minute or null, active: m => units of rapid insulin working m minutes from now,
  //         carbs: [{ grams, agoMin, absorbMin }], isf, icr }
  // What the working insulin should still take off, plus what the carbs still being absorbed should
  // add (spread evenly over absorbMin). Whatever the current slope shows beyond that is carried
  // forward and fades with a 20-minute time constant, so the near end follows the sensor.
  function forecast(x, mins = [30, 60]) {
    const csf = x.isf / x.icr
    const absorbed = (c, m) => c.grams * Math.min(1, Math.max(0, (c.agoMin + m) / c.absorbMin))
    const model = m => -(x.active(0) - x.active(m)) * x.isf + x.carbs.reduce((t, c) => t + absorbed(c, m) - absorbed(c, 0), 0) * csf
    const extra = x.slope == null ? 0 : x.slope - model(5) / 5, TAU = 20
    return mins.map(m => ({ min: m, value: Math.round(Math.min(400, Math.max(40, x.value + model(m) + extra * TAU * (1 - Math.exp(-m / TAU))))) }))
  }
  // How good the forecast has been: made again at past readings 15 minutes apart, from what was
  // known then, and compared with what the sensor showed later. `flat` is the middle error of simply
  // saying glucose stays where it is, the least a forecast should beat.
  //   inputAt(t, value) gives the forecast inputs as they stood at t, or null to skip that reading.
  function backtest(log, from, to, inputAt, mins = [30, 60]) {
    const errs = Object.fromEntries(mins.map(m => [m, []])), still = Object.fromEntries(mins.map(m => [m, []]))
    let lastAt = 0
    for (const [t, v] of slice(log, from, to)) {
      if (t - lastAt < 15 * MIN) continue
      const x = inputAt(t, v)
      if (!x) continue
      lastAt = t
      for (const f of forecast(x, mins)) {
        const real = slice(log, t + (f.min - 8) * MIN, t + (f.min + 8) * MIN).reduce((b, r) => !b || Math.abs(r[0] - t - f.min * MIN) < Math.abs(b[0] - t - f.min * MIN) ? r : b, null)
        if (real) { errs[f.min].push(f.value - real[1]); still[f.min].push(Math.abs(v - real[1])) }
      }
    }
    const one = (a, b) => { const abs = a.map(Math.abs).sort((x, y) => x - y); return a.length ? { n: a.length, mid: quant(abs, .5), p80: quant(abs, .8), bias: stat(a).mid, flat: stat(b).mid } : { n: 0 } }
    return Object.fromEntries(mins.map(m => [m, one(errs[m], still[m])]))
  }
  // Half-width of the likely range: this person's own 80% error once enough forecasts are scored.
  const band = (scores, min) => scores && scores[min] && scores[min].n >= SCORED_MIN ? Math.max(10, Math.round(scores[min].p80)) : BAND[min]
  // The same for any minute up to 2 hours: straight between the scored times, and never narrowing further out.
  function bandAt(scores, min) {
    let at = 0, half = 0
    for (const m of [30, 60, 90, 120]) {
      const next = Math.max(half, band(scores, m))
      if (min <= m) return half + (next - half) * (min - at) / (m - at)
      at = m; half = next
    }
    return half
  }

  // One clean stretch per night, the way a basal test is read: no carbs and no rapid insulin
  // from 4 hours before it starts until it ends, 3 hours or longer, between 22:00 and 10:00.
  //   x = { log, events: [ms of carbs, rapid insulin and treated lows], dayStart: t => local midnight at or before t, from, to }
  // Newest first. drift is end minus start; kind is level, rising or falling.
  function nights(x) {
    const out = [], ev = [...x.events].sort((a, b) => a - b)
    for (let d = x.dayStart(x.to); d + 10 * HOUR > x.from; d = x.dayStart(d - 1)) {
      const w0 = d - 2 * HOUR, w1 = Math.min(d + 10 * HOUR, x.to)
      const inside = ev.filter(e => e > w0 - 4 * HOUR && e < w1)
      let best = null
      for (let i = 0; i <= inside.length; i++) {
        const a = Math.max(w0, i ? inside[i - 1] + 4 * HOUR : w0), b = i < inside.length ? inside[i] : w1
        if (b - a >= 3 * HOUR && (!best || b - a > best[1] - best[0])) best = [a, b]
      }
      if (!best) continue
      const r = slice(x.log, best[0], best[1])
      if (r.length < 6 || r[0][0] - best[0] > 30 * MIN || best[1] - r[r.length - 1][0] > 30 * MIN) continue
      if (r.some((p, i) => i && p[0] - r[i - 1][0] > 45 * MIN)) continue
      const first = r[0], last = r[r.length - 1], hours = (last[0] - first[0]) / HOUR, drift = last[1] - first[1], min = Math.min(...r.map(p => p[1]))
      out.push({ day: d, from: first[0], to: last[0], hours, start: first[1], end: last[1], min, drift, perHour: drift / hours, low: min < LOW, kind: Math.abs(drift) <= LEVEL ? 'level' : drift > 0 ? 'rising' : 'falling' })
    }
    return out
  }

  // The rise after meals, grouped by something about them (timing, fat, speed of the carbs).
  //   rows = [{ rise, peakMin, ... }]   key(row) names its group, or null to leave it out
  function shape(rows, key) {
    const g = new Map()
    for (const r of rows) { const k = key(r); if (k != null) g.set(k, [...(g.get(k) || []), r]) }
    return [...g].map(([k, a]) => ({ key: k, n: a.length, rise: stat(a.map(r => r.rise)), peakMin: stat(a.map(r => r.peakMin)) }))
  }

  // Foods whose carb count looks off, judged by the insulin they turned out to need.
  //   meals = [{ group, carbs, level, icr }]   level: the dose that would have ended level with the start
  // Each meal's need is level x icr / carbs. A food is reported when it has 3 or more clean meals,
  // sits 20% or more away from the middle of all meals, and every one of its meals is on that side.
  function carbCheck(meals) {
    const ok = meals.filter(m => m.carbs >= 10 && m.level > 0 && m.icr > 0).map(m => ({ ...m, f: m.level * m.icr / m.carbs }))
    const all = stat(ok.map(m => m.f))
    if (!all || all.n < 6) return { n: all ? all.n : 0, foods: [] }
    const g = new Map()
    for (const m of ok) g.set(m.group, [...(g.get(m.group) || []), m.f / all.mid])
    const foods = []
    for (const [group, a] of g) {
      const s = stat(a)
      if (s.n >= 3 && Math.abs(s.mid - 1) >= .2 && (s.min > 1 || s.max < 1)) foods.push({ group, n: s.n, rel: s.mid, lo: s.min, hi: s.max })
    }
    return { n: all.n, foods: foods.sort((a, b) => Math.abs(b.rel - 1) - Math.abs(a.rel - 1)) }
  }

  return { LOW, VERY_LOW, HIGH, VERY_HIGH, LEVEL, BAND, SCORED_MIN, stat, slots, metrics, profile, lows, lowCause, slopeAt, forecast, backtest, band, bandAt, nights, shape, carbCheck }
})()
if (typeof module !== 'undefined') module.exports = InsightLab
