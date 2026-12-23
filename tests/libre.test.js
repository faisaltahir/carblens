const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const crypto = require('crypto')
const LibreFeed = require('../artifact/libre-feed.js')
const code = fs.readFileSync(path.join(__dirname, '..', 'libre', 'Code.gs'), 'utf8')

const NOW = Date.UTC(2026, 11, 23, 19, 30, 0)
const stamp = ms => { const d = new Date(ms), h = d.getUTCHours(), p = n => String(n).padStart(2, '0'); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${h % 12 || 12}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${h < 12 ? 'AM' : 'PM'}` }
const point = (minAgo, v, extra) => ({ FactoryTimestamp: stamp(NOW - minAgo * 60000), Timestamp: '1/1/2020 1:00:00 AM', ValueInMgPerDl: v, ...extra })

// Google's services, faked. `answer(url, opts)` returns [httpCode, body].
function run(answer, props) {
  const p = { LIBRE_EMAIL: 'a@example.com', LIBRE_PASSWORD: 'pw', ...props }, calls = [], timers = [], file = { text: null }
  class FakeDate extends Date { constructor(...a) { a.length ? super(...a) : super(NOW) } static now() { return NOW } }
  const files = {}
  const folder = { getFilesByName: n => ({ hasNext: () => n in files, next: () => files[n] }), createFile: (n, t) => { files[n] = { text: t, setContent(x) { this.text = x }, getBlob() { return { getDataAsString: () => this.text } } } } }
  const f = { getParents: () => ({ next: () => folder }), getId: () => 'F', isTrashed: () => false, setContent: t => { file.text = t }, getBlob: () => ({ getDataAsString: () => file.text }) }
  const box = {
    Date: FakeDate, console: { log() {}, warn() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => p[k] ?? null, setProperty: (k, v) => { p[k] = String(v) }, deleteProperty: k => { delete p[k] } }) },
    UrlFetchApp: { fetch: (url, o) => { calls.push({ url, ...o }); const [c, b] = answer(url, o, calls.length); return { getResponseCode: () => c, getContentText: () => typeof b === 'string' ? b : JSON.stringify(b) } } },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    HtmlService: { createHtmlOutput: t => t },
    ScriptApp: { getScriptId: () => 'SID', newStateToken: () => ({ withMethod: () => ({ withTimeout: () => ({ createToken: () => 'statetoken' }) }) }), getProjectTriggers: () => [], deleteTrigger() {}, newTrigger: n => ({ timeBased: () => ({ everyMinutes: m => ({ create: () => timers.push([n, m]) }) }) }) },
    DriveApp: { getFileById: () => f, getFoldersByName: () => ({ hasNext: () => true, next: () => ({ createFile: (n, t) => { file.name = n; file.text = t; return f } }) }) },
    Utilities: { DigestAlgorithm: {}, Charset: {}, computeDigest: (a, s) => [...crypto.createHash('sha256').update(s).digest()].map(b => b > 127 ? b - 256 : b) }
  }
  vm.runInNewContext(code, box)
  return { box, p, files, calls, timers, file, feed: () => JSON.parse(file.text) }
}
const loginOK = { status: 0, data: { user: { id: 'u1' }, authTicket: { token: 'T', expires: NOW / 1000 + 86400 } } }
const me = { patientId: 'p1', firstName: 'Test', lastName: 'Person' }
const graph = { status: 0, data: { connection: { sensor: { a: NOW / 1000 - 86400 }, glucoseMeasurement: point(2, 142, { TrendArrow: 2 }) }, graphData: [point(30, 160), point(15, 150)] } }
const good = (url) => url.endsWith('/auth/login') ? [200, loginOK] : url.endsWith('/connections') ? [200, { status: 0, data: [me] }] : [200, graph]

test('setup signs in, follows the region, hashes the account id and writes the feed', () => {
  const r = run((url, o) => url === 'https://api.libreview.io/llu/auth/login' ? [200, { status: 0, data: { redirect: true, region: 'eu' } }] : good(url))
  r.box.setup()
  assert.ok(r.calls.slice(1).every(c => c.url.startsWith('https://api-eu.libreview.io/')))
  const last = r.calls.at(-1)
  assert.equal(last.headers['account-id'], crypto.createHash('sha256').update('u1').digest('hex'))
  const feed = r.feed()
  assert.deepEqual(feed.latest, { value: 142, at: NOW - 120000, trend: 'falling' })
  assert.deepEqual(feed.readings.map(x => x[1]), [160, 150, 142])
  assert.equal(LibreFeed.parse(feed, NOW).sensorStart, NOW - 86400000)
  assert.deepEqual(r.timers, [['syncLibre', 5]])
  assert.ok(!r.file.text.includes('example.com') && !r.file.text.includes('pw'))
})
test('adopts the minimum app version Abbott names', () => {
  const r = run((url, o) => o.headers.version === '4.16.0' ? [403, { status: 920, data: { minimumVersion: '4.18.0' } }] : good(url))
  r.box.setup()
  assert.equal(r.p.LLU_VERSION, '4.18.0')
  assert.equal(r.feed().latest.value, 142)
})
test('a wrong password or new terms stops the feed instead of retrying', () => {
  for (const [body, code] of [[{ status: 2 }, 'bad-login'], [{ status: 4, data: { step: { type: 'tou' } } }, 'terms']]) {
    const r = run(() => [200, body])
    assert.throws(() => r.box.setup())
    assert.equal(r.timers.length, 0)
    r.box.syncLibre()
    assert.equal(r.feed().problem.code, code)
    const n = r.calls.length
    r.box.syncLibre()
    assert.equal(r.calls.length, n)
  }
})
test('never guesses between several people', () => {
  const two = url => url.endsWith('/connections') ? [200, { data: [{ ...me, patientId: 'x', firstName: 'Other' }, me] }] : good(url)
  assert.throws(() => run(two).box.setup(), /more than one person/)
  const r = run(two, { LIBRE_NAME: 'test person' })
  r.box.setup()
  assert.ok(r.calls.at(-1).url.includes('/connections/p1/graph'))
})
test('an expired session signs in once more; throttling waits and keeps the old reading', () => {
  let out = false, busy = false
  const r = run((url, o) => busy ? [429, {}] : out && url.endsWith('/graph') ? (out = false, [401, {}]) : good(url))
  r.box.setup()
  out = true; r.box.syncLibre()
  assert.equal(r.feed().problem, null)
  busy = true; r.box.syncLibre()
  assert.equal(r.feed().problem.code, 'busy')
  assert.equal(r.feed().latest.value, 142)
  const n = r.calls.length
  r.box.syncLibre()
  assert.equal(r.calls.length, n)
})
test('drops readings from the future or outside a sensor range', () => {
  const r = run(url => url.endsWith('/graph') ? [200, { data: { connection: { glucoseMeasurement: point(-30, 100) }, graphData: [point(5, 0), point(5, 7.8)] } }] : good(url))
  r.box.setup()
  assert.equal(r.feed().latest, null)
  assert.equal(r.feed().readings.length, 0)
})

test('the app reads the feed strictly', () => {
  const f = LibreFeed.parse({ v: 1, latest: { value: 142, at: NOW - 60000, trend: 'falling-fast' }, readings: [[NOW - 60000, 142], [NOW, '99'], 'x'] }, NOW)
  assert.equal(f.latest.trend.dir, 'falling')
  assert.equal(f.readings.length, 1)
  assert.equal(LibreFeed.parse({ v: 2 }, NOW), null)
  assert.equal(LibreFeed.parse({ v: 1, latest: { value: '142', at: NOW } }, NOW).latest, null)
  assert.equal(LibreFeed.parse({ v: 1, latest: { value: 142, at: NOW + 3600000 } }, NOW).latest, null)
  assert.ok(LibreFeed.isFresh(NOW - 600000, NOW))
  assert.ok(!LibreFeed.isFresh(NOW - 601000, NOW))
})
test('picks the reading closest to the moment asked for', () => {
  const rs = [[NOW - 60 * 60000, 100], [NOW - 12 * 60000, 110], [NOW + 5 * 60000, 120]]
  assert.equal(LibreFeed.nearest(rs, NOW, 15, 20).value, 120)
  assert.equal(LibreFeed.nearest(rs, NOW - 35 * 60000, 10, 10), null)
})

test('keeps a monthly file, adding to it once a day', () => {
  const r = run(good)
  r.box.setup(); r.box.syncLibre()
  const f = r.files['CarbLens glucose 2026-12.json']
  assert.equal(JSON.parse(f.text).readings.length, 3)
  f.text = JSON.stringify({ v: 1, readings: [[NOW - 9 * 86400000, 99]] })
  r.box.syncLibre()
  assert.equal(JSON.parse(f.text).readings.length, 1)   // already done today
  r.p.ARCHIVED = '2026-12-22'
  r.box.syncLibre()
  assert.deepEqual(JSON.parse(f.text).readings.map(x => x[1]), [99, 160, 150, 142])
})

const SportLab = require('../artifact/sport.js')
const whoop = (url, o) => {
  if (url.endsWith('/oauth2/token')) return [200, { access_token: 'A' + o.payload.grant_type, refresh_token: 'R2', expires_in: 3600 }]
  if (url.includes('/activity/workout')) return url.includes('nextToken') ? [200, { records: [{ id: 'w2', score_state: 'PENDING_SCORE' }] }]
    : [200, { next_token: 'n', records: [{ id: 'w1', score_state: 'SCORED', sport_name: 'golf', start: '2026-12-23T14:00:00.000Z', end: '2026-12-23T16:00:00.000Z', score: { strain: 8.24, average_heart_rate: 104, max_heart_rate: 131, kilojoule: 1500.4, zone_durations: { zone_zero_milli: 600000, zone_one_milli: 60000 } } }] }]
  if (url.includes('/v2/cycle')) return [200, { records: [{ id: 1, step_count: 9000, start: '2026-12-22T19:00:00.000Z', end: null, score_state: 'SCORED', score: { strain: 11.27, kilojoule: 8000.6, average_heart_rate: 70 } }, { id: 2, start: '2026-12-21T19:00:00.000Z', end: '2026-12-22T19:00:00.000Z', score_state: 'PENDING_SCORE' }] }]
  if (url.includes('/measurement/body')) return [200, { height_meter: 1.78, weight_kilogram: 80.04, max_heart_rate: 190 }]
  if (url.includes('/recovery')) return [200, { records: [{ cycle_id: 1, sleep_id: 's1', score_state: 'SCORED', created_at: '2026-12-23T03:00:00.000Z', score: { recovery_score: 66, resting_heart_rate: 55, hrv_rmssd_milli: 48.2 } }] }]
  if (url.includes('/activity/sleep')) return [200, { records: [{ id: 's1', start: '2026-12-22T19:10:00.000Z', end: '2026-12-23T02:30:00.000Z', score: { sleep_performance_percentage: 88, respiratory_rate: 15.23, sleep_needed: { need_from_sleep_debt_milli: 1800000 }, stage_summary: { total_light_sleep_time_milli: 12000000, total_slow_wave_sleep_time_milli: 6000000, total_rem_sleep_time_milli: 6000000 } } }] }]
  return good(url)
}
test('WHOOP connects, saves workouts and days, and keeps its tokens out of the file', () => {
  const r = run(whoop, { WHOOP_CLIENT_ID: 'id', WHOOP_CLIENT_SECRET: 'secret' })
  r.box.connectWhoop()
  assert.match(r.box.whoopConnected({ parameter: { code: 'c' } }), /^WHOOP is connected. You/)
  const f = SportLab.parseWhoop(JSON.parse(r.file.text), NOW)
  assert.deepEqual(f.workouts, [{ id: 'w1', start: Date.UTC(2026, 11, 23, 14), end: Date.UTC(2026, 11, 23, 16), sport: 'golf', strain: 8.2, avg: 104, max: 131, kj: 1500, zones: [10, 1, 0, 0, 0, 0] }])
  assert.deepEqual(f.days[0], { id: '1', at: Date.UTC(2026, 11, 22, 19), end: null, sleepFrom: Date.UTC(2026, 11, 22, 19, 10), sleepTo: Date.UTC(2026, 11, 23, 2, 30), strain: 11.3, kj: 8001, avgHr: 70, steps: 9000, recovery: 66, hrv: 48, rhr: 55, spo2: null, skinTemp: null, sleepMin: 400, deepMin: 100, remMin: 100, sleepScore: 88, breaths: 15.2, debtMin: 30 })
  assert.equal(f.days[1].strain, null)
  assert.deepEqual(f.body, { heightCm: 178, weightKg: 80, maxHr: 190 })
  assert.ok(!r.calls.some(c => c.url.includes('/profile')))
  assert.ok(!/secret|R2|Aauth/.test(r.file.text))
  const n = r.calls.length
  r.box.syncWhoop_(r.box.PropertiesService.getScriptProperties())
  assert.equal(r.calls.length, n)                                 // waits its 15 minutes
})
test('WHOOP trouble never stops the glucose feed', () => {
  const r = run((url, o) => url.includes('whoop.com') ? [400, { error: 'invalid_grant' }] : good(url), { WHOOP_CLIENT_ID: 'id', WHOOP_CLIENT_SECRET: 's', WHOOP_REFRESH: 'old' })
  r.box.setup()
  r.box.syncLibre()
  assert.equal(r.p.WHOOP_REFRESH, undefined)
  assert.ok(r.calls.some(c => c.url.endsWith('/graph')))
  assert.match(r.file.text, /Run connectWhoop again/)
})
test('without WHOOP set up nothing is sent to it', () => {
  const r = run(good)
  r.box.setup(); r.box.syncLibre()
  assert.ok(!r.calls.some(c => c.url.includes('whoop')))
  assert.throws(() => r.box.connectWhoop(), /macros\/d\/SID\/usercallback/)
})

test('workouts still arrive when WHOOP refuses the rest', () => {
  const r = run((url, o) => /cycle|recovery|sleep|body/.test(url) ? [403, {}] : whoop(url, o), { WHOOP_CLIENT_ID: 'id', WHOOP_CLIENT_SECRET: 'secret' })
  assert.match(r.box.whoopConnected({ parameter: { code: 'c' } }), /^WHOOP is connected. You/)
  assert.equal(JSON.parse(r.file.text).workouts.length, 1)
})
