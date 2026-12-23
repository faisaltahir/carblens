// What the sensor's readings say about each meal and dose. Pure: no page, storage
// or clock access, so tests/glucose.test.js can run it. build.py puts it before adapter.js.
// Readings are [[ms, mg/dL], ...], oldest first.
const GlucoseLab = (() => {
  const MIN = 60000
  const WINDOW_MIN = 240        // rapid insulin has about 7% left after this long
  const LOW = 70, HIGH = 180
  const GAP_MIN = 45            // a hole this long could hide a peak or a low
  const LEFT_OVER_MAX = 0.5     // units still working at the start that spoil a comparison

  // Add readings to a sorted log. Returns the same array when nothing is new.
  function merge(log, more) {
    const by = new Map(log), size = by.size
    for (const [t, v] of more) if (!by.has(t)) by.set(t, v)
    return by.size === size ? log : [...by].sort((a, b) => a[0] - b[0])
  }
  function slice(log, from, to) {
    let lo = 0, hi = log.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (log[mid][0] < from) lo = mid + 1; else hi = mid }
    const out = []
    for (let i = lo; i < log.length && log[i][0] <= to; i++) out.push(log[i])
    return out
  }
  function near(log, t, before, after) {
    let best = null
    for (const r of slice(log, t - before * MIN, t + after * MIN)) if (!best || Math.abs(r[0] - t) < Math.abs(best[0] - t)) best = r
    return best
  }

  // Follow the glucose after one meal, or after insulin taken without food.
  //   ev = { at, doses: [{units, at}], confirmed, nextAt, activeBefore, foodBefore }
  //     nextAt        when the next meal or injection that isn't part of this one happened
  //     activeBefore  units from earlier doses still working at the start
  //     foodBefore    insulin only: carbs eaten in the hours before
  //     disturbed     exercise, illness or alcohol logged around it
  // `spoiled` says why this one can't be used to judge a ratio or correction factor.
  function follow(log, ev, now) {
    const last = Math.max(ev.at, ...ev.doses.map(d => d.at))
    const end = last + WINDOW_MIN * MIN
    const until = Math.min(end, ev.nextAt || Infinity)
    const start = near(log, ev.at, 20, 10)
    const pts = slice(log, ev.at, Math.min(until, now))
    if (!start || !pts.length) return null
    let peak = start, low = start
    for (const r of pts) { if (r[1] > peak[1]) peak = r; if (r[1] < low[1]) low = r }
    const finished = now >= until + 15 * MIN     // leave time for the last readings to arrive
    const close = near(pts, until, 25, 0)
    const at2h = until >= ev.at + 120 * MIN ? near(pts, ev.at + 120 * MIN, 15, 15) : null
    let gap = false
    for (let i = 0, prev = start[0]; i <= pts.length; i++) {
      const t = i < pts.length ? pts[i][0] : Math.min(until, now)
      if (t - prev > GAP_MIN * MIN) gap = true
      prev = t
    }
    const cut = until < end
    const spoiled = !finished ? 'unfinished' : low[1] < LOW ? 'low' : cut ? 'overlap' : gap || !close ? 'gap'
      : !ev.confirmed ? 'unconfirmed' : ev.activeBefore > LEFT_OVER_MAX ? 'earlier' : ev.foodBefore ? 'food' : ev.disturbed ? 'disturbed' : ''
    const m = r => Math.round((r[0] - ev.at) / MIN)
    return {
      at: ev.at, until, finished, spoiled, gap,
      start: start[1], peak: peak[1], peakMin: Math.max(0, m(peak)), low: low[1], lowMin: Math.max(0, m(low)),
      after2h: at2h ? at2h[1] : null, end: close ? close[1] : pts[pts.length - 1][1], endMin: m(close || pts[pts.length - 1])
    }
  }

  // The one thing worth knowing right now, or null.
  //   x = { value, dir, active, isf, foodMin, sport: { name, agoMin } }   value: only a fresh reading
  // foodMin: minutes since carbs were last eaten. With recent food the end point can't be guessed.
  const AFTER_SPORT_MIN = 15 * 60
  function outlook(x) {
    if (x.value && x.value < LOW) return { kind: 'low' }
    const drop = x.value - x.active * x.isf
    if (x.value && x.active >= 0.5 && x.foodMin >= 180 && drop < LOW) return { kind: 'heading-low' }
    if (x.value && x.dir === 'falling' && x.value < 120) return { kind: 'falling' }
    if (x.sport && x.sport.agoMin <= AFTER_SPORT_MIN) return { kind: 'after-sport', left: AFTER_SPORT_MIN - x.sport.agoMin }
    return null
  }

  // The dose that would have ended level with the start, at this correction factor.
  function levelDose(f, units, isf) {
    if (f.spoiled || !(units > 0) || !(isf > 0)) return null
    return units + (f.end - f.start) / isf
  }
  function median(a) {
    if (!a.length) return null
    const s = [...a].sort((x, y) => x - y), i = s.length >> 1
    return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2
  }

  // Share of time low, in range and high, from 15-minute averages so that bursts
  // of readings don't count extra. Lows within 30 minutes of each other are one low.
  function summary(log, from, to) {
    const pts = slice(log, from, to), slots = new Map()
    for (const [t, v] of pts) { const k = Math.floor(t / (15 * MIN)), s = slots.get(k) || [0, 0]; s[0] += v; s[1]++; slots.set(k, s) }
    const vals = [...slots.values()].map(s => s[0] / s[1])
    if (!vals.length) return null
    const lows = []
    for (const [t, v] of pts) {
      if (v >= LOW) continue
      const l = lows[lows.length - 1]
      if (l && t - l.last <= 30 * MIN) { l.last = t; l.min = Math.min(l.min, v) } else lows.push({ at: t, last: t, min: v })
    }
    return {
      hours: vals.length / 4, avg: vals.reduce((a, b) => a + b, 0) / vals.length,
      low: vals.filter(v => v < LOW).length / vals.length, high: vals.filter(v => v > HIGH).length / vals.length,
      lows
    }
  }
  return { LOW, HIGH, WINDOW_MIN, merge, slice, near, follow, outlook, levelDose, median, summary }
})()
if (typeof module !== 'undefined') module.exports = GlucoseLab
