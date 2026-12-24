// What to do with carbs and insulin around sport. Pure: no page, storage or clock access,
// so tests/sport.test.js can run it. build.py puts it before adapter.js.
//
// Sources
//   [M] Moser 2020, EASD/ISPAD position statement on sensors and exercise (adults)
//   [R] Riddell 2017, Lancet Diabetes Endocrinol consensus on exercise in type 1 diabetes
// Effort per sport follows the 2024 Compendium of Physical Activities (METs).
const SportLab = (() => {
  const MIN = 60000
  const SPORTS = {
    golf: { name: 'Golf, walking', effort: 0 },        // 4.5
    golfcart: { name: 'Golf, with a cart', effort: 0 }, // 3.5
    cricket: { name: 'Cricket', effort: 1 },            // 4.8, with bursts
    walk: { name: 'Walking', effort: 0 },
    gym: { name: 'Gym, weights', effort: 1 },
    run: { name: 'Running', effort: 2 },
    cycle: { name: 'Cycling', effort: 1 },
    swim: { name: 'Swimming', effort: 1 },
    football: { name: 'Football', effort: 2 },          // 7 to 9.5
    tennis: { name: 'Tennis', effort: 2 },              // 8 singles
    padel: { name: 'Padel', effort: 1 },
    badminton: { name: 'Badminton', effort: 1 },        // 5.5 social
    other: { name: 'Other sport', effort: 1 }
  }
  const EFFORTS = ['Easy', 'Moderate', 'Hard']
  const WORKING = 1          // units still active that count as "insulin still working"
  const START = 145          // [M] eat below this before starting, moderate risk of a low
  const START_RISKY = 161    // [M] the same with a higher risk
  const DURING = 126         // [M] lower end of the target during longer sport
  const HIGH = 270
  const num = v => typeof v === 'number' && isFinite(v)
  // Grams before starting, or while playing. [M] gives 10 to 15 g with a level arrow, 15 to 25
  // falling and 20 to 35 falling fast, at one glucose level and whatever the sport. This starts
  // from the same amounts and adds what it takes to reach the line (from the person's own carb
  // ratio and correction factor) and half an hour of the sport. It stays within 10 to 35 g.
  const ARROW_G = { steady: 0, falling: 7.5, 'falling-fast': 15 }
  function grams(x, line) {
    const perGram = x.isf > 0 && x.icr > 0 ? x.isf / x.icr : 5
    const lift = Math.min(15, Math.max(0, line - x.glucose) / perGram)
    const first = perHour(x.effort || 0, x.active || 0) * Math.min(60, x.minutes || 60) / 60 / 2
    const g = Math.min(30, Math.max(10, Math.round((lift + first + (ARROW_G[x.trend] || 0)) / 5) * 5))
    return [g, g + 5]
  }

  // One look at the glucose, before or during sport.
  //   x = { phase: 'before'|'during', glucose, trend, active, lowest24, isf, icr, target, increment,
  //         effort, minutes, weights }   effort: of the sport coming first. weights: only weight training
  // trend: falling-fast | falling | steady | rising | rising-fast
  // Returns { action, carbs: [from, to] | null, units, why }
  //   stop: no sport now   treat: low, fix it first   wait: eat and hold off   eat: eat and go
  //   go: nothing needed   high: above 270
  function check(x) {
    const g = x.glucose, t = x.trend, active = x.active > 0 ? x.active : 0
    if (!num(g) || g < 20 || g > 600) return { action: 'ask', carbs: null, units: 0, why: 'glucose' }
    const during = x.phase === 'during', much = active >= WORKING
    const out = (action, carbs, why) => ({ action, carbs: carbs || null, units: 0, why: why || '' })
    if (g < 54) return out('stop', [15, 20], 'very-low')                          // [M] do not restart
    if (g < 70) return out('treat', [15, 20])
    if (!t) return out('ask', null, 'trend')
    if (g < 90) return out('wait', much ? [20, 30] : [10, 20], during ? 'during' : '')   // [R] table 2
    const recentLow = x.lowest24 != null && x.lowest24 < 70
    const line = during ? (much ? START : DURING) : much || recentLow ? START_RISKY : START
    if (g < line) {
      if (t === 'rising' || t === 'rising-fast') return out('go', null, 'rising')
      // [R] table 1: from 90, weights can start without carbs. They tend to raise glucose.
      if (x.weights && t === 'steady' && !much && !recentLow) return out('go', null, 'weights')
      return out('eat', grams(x, line), much ? 'insulin' : recentLow && !during ? 'recent-low' : '')
    }
    // Above the line but dropping towards it: about 20 to 30 minutes away at these speeds.
    if (t === 'falling-fast' && g < line + 60) return out('eat', grams(x, line), 'dropping')
    if (t === 'falling' && g < line + 30) return out('eat', grams(x, line), 'dropping')
    if (g > HIGH) {
      const r = out('high', null, much ? 'insulin' : '')
      // [M] half the usual correction. Only before sport, never with a falling arrow, and
      // only for what earlier insulin will not already cover.
      if (!during && t !== 'falling' && t !== 'falling-fast' && x.isf > 0 && num(x.target)) {
        const inc = x.increment === 0.5 ? 0.5 : 1
        r.units = Math.max(0, Math.floor(((g - x.target) / x.isf - active) / 2 / inc + 1e-9) * inc)
      }
      return r
    }
    return out('go')
  }

  // Carbs an hour while playing. [R]: 15 to 20 g can be enough with little insulin about,
  // 30 to 60 g when a dose is still working. Placed within that by effort.
  const perHour = (effort, active) => active >= WORKING ? [30, 45, 60][effort] : [15, 20, 30][effort]
  // What each sport is likely to need, and the total to have with you.
  //   sports = [{ id, minutes, effort }], leftMin = only the last part still to play
  function carry(sports, active, leftMin = Infinity) {
    const rows = []
    let left = leftMin
    for (const s of [...sports].reverse()) {
      const m = Math.min(s.minutes, left)
      left -= m
      if (m > 0) rows.unshift({ id: s.id, minutes: Math.max(1, Math.round(m)), grams: Math.max(5, Math.round(perHour(s.effort, active) * m / 60 / 5) * 5) })
    }
    return { rows, total: Math.max(20, rows.reduce((t, r) => t + r.grams, 0)) }
  }

  // [R] table 5: how much less insulin for a meal eaten within 90 minutes before sport.
  function cutBefore(minutes, effort) { return minutes < 45 ? [0.25, 0.5, 0.75][effort] : [0.5, 0.75, 0.75][effort] }
  const CUT_AFTER = 0.5      // [R] first meal within 90 minutes after
  const NEAR_MIN = 90

  // How a finished or running session went.
  //   s = { at, until, carbs, active }   carbs: eaten without insulin from 30 min before to the end
  function result(log, s, now, near, slice) {
    const start = near(log, s.at, 20, 15), end = near(log, Math.min(s.until, now), 20, 15)
    const inside = slice(log, s.at, Math.min(s.until, now))
    if (!start || !inside.length) return null
    const lowest = a => a.length ? a.reduce((b, r) => r[1] < b[1] ? r : b) : null
    const later = slice(log, s.until, Math.min(now, s.until + 15 * 60 * MIN))   // [M] lows come 6 to 15 h later
    const l = lowest(inside), a = lowest(later)
    return {
      start: start[1], end: end ? end[1] : inside[inside.length - 1][1], low: l[1], lowAt: l[0],
      after: a ? a[1] : null, afterAt: a ? a[0] : null, done: now >= s.until, carbs: s.carbs || 0
    }
  }
  // Grams an hour that would have kept this session level, from the usual effect of 1 g.
  function neededPerHour(r, minutes, isf, icr) {
    if (!r || !r.done || !(minutes >= 20) || !(isf > 0) || !(icr > 0)) return null
    return (r.carbs + (r.start - r.end) / (isf / icr)) / (minutes / 60)
  }

  // ── WHOOP ──
  const DAY = { strain: [0, 21], steps: [0, 200000], kj: [0, 100000], avgHr: [20, 230], recovery: [0, 100], hrv: [0, 400], rhr: [20, 200], spo2: [50, 100], skinTemp: [10, 45], sleepMin: [0, 1440], deepMin: [0, 1440], remMin: [0, 1440], sleepScore: [0, 100], breaths: [4, 40], debtMin: [0, 1440] }
  // Reads the file libre/Code.gs writes. Anything malformed is dropped.
  function parseWhoop(raw, now) {
    if (!raw || raw.v !== 1) return null
    const time = t => num(t) && t > now - 400 * 86400000 && t <= now + 120000
    const opt = (v, lo, hi) => num(v) && v >= lo && v <= hi ? v : null
    const id = v => typeof v === 'string' && /^[\w-]{1,64}$/.test(v)
    return {
      workouts: (Array.isArray(raw.workouts) ? raw.workouts : []).filter(w => w && id(w.id) && time(w.start) && time(w.end) && w.end > w.start && w.end - w.start < 24 * 3600000).map(w => ({
        id: w.id, start: w.start, end: w.end, sport: String(w.sport || 'activity').slice(0, 40),
        strain: opt(w.strain, 0, 21), avg: opt(w.avg, 30, 240), max: opt(w.max, 30, 250), kj: opt(w.kj, 0, 50000),
        zones: Array.isArray(w.zones) && w.zones.length === 6 && w.zones.every(z => num(z) && z >= 0) ? w.zones : null
      })),
      days: (Array.isArray(raw.days) ? raw.days : []).filter(d => d && id(d.id) && time(d.at)).map(d => {
        const o = { id: d.id, at: d.at, end: time(d.end) ? d.end : null, sleepFrom: time(d.sleepFrom) ? d.sleepFrom : null, sleepTo: time(d.sleepTo) ? d.sleepTo : null }
        for (const k in DAY) o[k] = opt(d[k], ...DAY[k])
        return o
      }),
      body: raw.body ? { heightCm: opt(raw.body.heightCm, 100, 230), weightKg: opt(raw.body.weightKg, 20, 300), maxHr: opt(raw.body.maxHr, 100, 230) } : null,
      problem: raw.problem && raw.problem.message ? String(raw.problem.message).slice(0, 200) : ''
    }
  }
  // Faisal's WHOOP records his cricket as ultimate frisbee.
  function sportOf(name) {
    const n = String(name || '').toLowerCase()
    for (const [k, re] of [['golf', /golf/], ['cricket', /cricket|^ultimate/], ['walk', /walk|hik/], ['run', /run|jog/], ['cycle', /cycl|bik|spin/], ['swim', /swim/], ['football', /soccer|football/], ['tennis', /^tennis/], ['padel', /padel|paddle|pickle/], ['badminton', /badminton/], ['gym', /weight|strength|gym|functional|power/]]) if (re.test(n)) return k
    return 'other'
  }
  // Effort from the average heart rate as a share of the maximum (ACSM: moderate from 64%,
  // vigorous from 77%). Without it, from WHOOP strain, then from the sport.
  function effortOf(w, maxHr, sport) {
    if (w.avg && maxHr) { const p = w.avg / maxHr; return p < 0.64 ? 0 : p < 0.77 ? 1 : 2 }
    if (w.strain != null) return w.strain < 8 ? 0 : w.strain < 14 ? 1 : 2
    return SPORTS[sport].effort
  }
  // Average glucose on days with more and less of something (sleep, recovery, strain).
  //   days = [{ x, y }]   null until there are 5 days on each side of the middle
  const SIDE = 5
  function compare(days) {
    const d = days.filter(o => num(o.x) && num(o.y)), s = d.map(o => o.x).sort((a, b) => a - b)
    if (d.length < SIDE * 2) return null
    const mid = s[Math.ceil(s.length / 2)], more = d.filter(o => o.x >= mid), less = d.filter(o => o.x < mid)
    if (more.length < SIDE || less.length < SIDE) return null
    const avg = a => Math.round(a.reduce((t, o) => t + o.y, 0) / a.length)
    return { mid, more: avg(more), less: avg(less), n: d.length }
  }
  // The last n calendar days, oldest first, each with the WHOOP day that belongs to it or null.
  // A WHOOP day runs from falling asleep to falling asleep, often past midnight, so it is
  // named after the date in its middle.
  function bodyDays(list, now, n) {
    const mid = d => d.end ? (d.at + d.end) / 2 : Math.max(d.at, Math.min(now, d.at + 8 * 3600000)), long = d => (d.end || now) - d.at
    const start = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
    const by = new Map()
    for (const d of list) { const k = start(mid(d)), had = by.get(k); if (!had || long(d) > long(had)) by.set(k, d) }
    const today = new Date(start(now))
    return Array.from({ length: n }, (_, i) => {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (n - 1 - i)).getTime(), d = by.get(day)
      // Strain 0 with no steps means the band was off, not a day of rest.
      return { day, d: d ? (d.end && !d.strain && d.steps == null ? { ...d, strain: null } : d) : null }
    })
  }
  // The session a workout belongs to: the one it overlaps most, give or take 45 minutes.
  function match(w, sessions) {
    let best = null, most = 0
    for (const s of sessions) {
      const both = Math.min(w.end, s.at + (s.amount + 45) * MIN) - Math.max(w.start, s.at - 45 * MIN)
      if (both > most && both > (w.end - w.start) / 2) { best = s; most = both }
    }
    return best
  }

  // Foods for the carbs, with the grams of carbohydrate in a usual portion (standard food-table values:
  // a 118 g banana 27 g, a 24 g Medjool date 18 g, a 7 g date 5 g; sports drink about 6 g and juice about 10 g per 100 ml).
  // FUEL is for playing: easy to carry and eat. FAST is for a low or a quick drop, where only sugar that acts in minutes will do.
  const FUEL = [
    { one: 'medium banana', many: 'medium bananas', g: 27, step: 0.5 },
    { one: 'Medjool date', many: 'Medjool dates', g: 18, step: 1 },
    { ml: 'sports drink', per100: 6 },
    { one: 'small date', many: 'small dates', g: 5, step: 1 },
    { one: 'cereal bar', many: 'cereal bars', g: 20, step: 1 }
  ]
  const FAST = [
    { one: 'glucose tablet', many: 'glucose tablets', g: 4, step: 1 },
    { ml: 'fruit juice', per100: 10 },
    { ml: 'regular (not diet) soft drink', per100: 10.5 }
  ]
  // Up to three portions that come within 30% of the grams asked for. Each says what it really holds.
  function portions(grams, list, max = 3) {
    if (!(grams > 0)) return []
    const all = list.map(f => {
      if (f.ml) { const v = Math.max(100, Math.round(grams / f.per100 * 100 / 50) * 50); return { text: `${v} ml of ${f.ml}`, grams: Math.round(v * f.per100 / 100), ok: v <= 750 } }
      const n = Math.max(f.step, Math.round(grams / f.g / f.step) * f.step), whole = Math.floor(n)
      const count = n === 0.5 ? 'half a' : whole + (n > whole ? '½' : '')
      return { text: `${count} ${n > 1 ? f.many : f.one}`, grams: Math.round(n * f.g), ok: n <= 6 }
    })
    const fit = all.filter(x => x.ok && Math.abs(x.grams - grams) <= grams * 0.3)
    return (fit.length ? fit : all.filter(x => x.ok).sort((a, b) => Math.abs(a.grams - grams) - Math.abs(b.grams - grams)).slice(0, 1)).slice(0, max)
  }

  return { SPORTS, EFFORTS, WORKING, NEAR_MIN, CUT_AFTER, FUEL, FAST, portions, check, carry, cutBefore, result, neededPerHour, parseWhoop, sportOf, effortOf, compare, SIDE, bodyDays, match }
})()
if (typeof module !== 'undefined') module.exports = SportLab
