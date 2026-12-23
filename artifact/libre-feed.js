// Reads the feed file that libre/Code.gs writes to Google Drive. No page access,
// so tests/libre.test.js can run it. build.py puts it in front of adapter.js.
const LibreFeed = (() => {
  const FRESH_MIN = 10          // older than this is never offered for a dose
  const TRENDS = {
    'falling-fast': { dir: 'falling', arrow: '↓', text: 'falling fast' },
    falling: { dir: 'falling', arrow: '↘', text: 'falling' },
    steady: { dir: 'steady', arrow: '→', text: 'steady' },
    rising: { dir: 'rising', arrow: '↗', text: 'rising' },
    'rising-fast': { dir: 'rising', arrow: '↑', text: 'rising fast' }
  }
  const okValue = v => typeof v === 'number' && v >= 20 && v <= 600
  const okTime = (t, now) => typeof t === 'number' && isFinite(t) && t <= now + 120000

  // Anything malformed or from the future is dropped, never guessed at.
  function parse(raw, now) {
    if (!raw || raw.v !== 1) return null
    const l = raw.latest
    return {
      latest: l && okValue(l.value) && okTime(l.at, now) ? { value: l.value, at: l.at, trend: TRENDS[l.trend] || null } : null,
      readings: (Array.isArray(raw.readings) ? raw.readings : []).filter(r => Array.isArray(r) && okTime(r[0], now) && okValue(r[1])),
      sensorStart: okTime(raw.sensorStart, now) && raw.sensorStart > now - 40 * 86400000 ? raw.sensorStart : null,
      problem: raw.problem && raw.problem.message ? String(raw.problem.message).slice(0, 200) : ''
    }
  }
  const isFresh = (at, now) => now - at <= FRESH_MIN * 60000
  // The reading closest to `target` between two offsets in minutes, or null.
  function nearest(readings, target, before, after) {
    let best = null
    for (const [at, value] of readings) {
      if (at < target - before * 60000 || at > target + after * 60000) continue
      if (!best || Math.abs(at - target) < Math.abs(best.at - target)) best = { at, value }
    }
    return best
  }
  return { FRESH_MIN, parse, isFresh, nearest }
})()
if (typeof module !== 'undefined') module.exports = LibreFeed
