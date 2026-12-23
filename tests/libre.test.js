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
    ScriptApp: { getProjectTriggers: () => [], deleteTrigger() {}, newTrigger: n => ({ timeBased: () => ({ everyMinutes: m => ({ create: () => timers.push([n, m]) }) }) }) },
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
