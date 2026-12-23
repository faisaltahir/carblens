// CarbLens Libre feed (Google Apps Script)
//
// Every 5 minutes this reads your FreeStyle Libre glucose from LibreLinkUp and
// saves it to one small file in your own Google Drive, which CarbLens reads. Once a
// day it also adds the readings to a monthly file, so none are lost.
// It runs in your Google account. Nothing is sent anywhere else.
//
// Before running `setup`, add two script properties (gear icon > Script properties):
//   LIBRE_EMAIL     the email you sign in to LibreLinkUp with
//   LIBRE_PASSWORD  its password
// Never type them into this code. Steps are in libre/README.md.
//
// LibreLinkUp has no official public API, so Abbott can break this at any time.
//
// WHOOP is optional: add WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET, then run `connectWhoop`.

var FEED_NAME = 'CarbLens Libre feed.json'
var EVERY_MIN = 5
var KEEP_HOURS = 48
var ARCHIVE_NAME = 'CarbLens glucose '   // + 2026-12.json, one file a month, kept for good
var DEFAULT_VERSION = '4.16.0'
var TRENDS = { 1: 'falling-fast', 2: 'falling', 3: 'steady', 4: 'rising', 5: 'rising-fast' }

// Run this once by hand. It checks everything, then starts the 5-minute timer.
function setup() {
  var p = PropertiesService.getScriptProperties()
  ;['TOKEN', 'TOKEN_EXPIRES', 'ACCOUNT_ID', 'HOST', 'PATIENT_ID', 'WAIT_UNTIL', 'STOPPED'].forEach(function (k) { p.deleteProperty(k) })
  removeTimer_()
  var feed
  try { feed = fetchFeed_(p, null) } catch (e) { throw new Error(e.message) }
  saveFeed_(p, feed)
  ScriptApp.newTrigger('syncLibre').timeBased().everyMinutes(EVERY_MIN).create()
  if (feed.latest) console.log('Working. Latest reading: ' + feed.latest.value + ' mg/dL at ' + new Date(feed.latest.at) + '. Check it matches your Libre app.')
  else console.log('Signed in, but there is no current reading yet. It will keep checking every ' + EVERY_MIN + ' minutes.')
}

// Run this to stop the feed.
function stop() {
  removeTimer_()
  console.log('Stopped. Run setup to start again.')
}

function removeTimer_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncLibre') ScriptApp.deleteTrigger(t)
  })
}

// The timer runs this.
function syncLibre() {
  var p = PropertiesService.getScriptProperties()
  try { syncReadings_(p) } finally { syncWhoop_(p) }
}

function syncReadings_(p) {
  if (p.getProperty('STOPPED') || Number(p.getProperty('WAIT_UNTIL') || 0) > Date.now()) return
  var old = readFeed_(p)
  try {
    var feed = fetchFeed_(p, old)
    saveFeed_(p, feed)
    try { archive_(p, feed) } catch (e) { console.warn('Monthly file not saved: ' + e.message) }
  } catch (e) {
    // Keep the old readings (CarbLens checks their age) and say what went wrong.
    if (e.stop) p.setProperty('STOPPED', '1')          // needs you: retrying could lock the account
    else p.setProperty('WAIT_UNTIL', String(Date.now() + (e.waitMin || 0) * 60000))
    var problem = { code: e.code || 'unavailable', message: e.message, at: Date.now() }
    if (!old || !old.problem || old.problem.code !== problem.code) {
      saveFeed_(p, { v: 1, latest: old ? old.latest : null, readings: old ? old.readings : [], sensorStart: old ? old.sensorStart : null, problem: problem })
    }
    console.warn(e.message)
  }
}

// ── LibreLinkUp ──────────────────────────────────────────────

function problem_(code, message, extra) {
  var e = new Error(message)
  e.code = code
  for (var k in extra || {}) e[k] = extra[k]
  return e
}

function request_(p, method, path, body, retried) {
  var headers = {
    product: 'llu.android',
    version: p.getProperty('LLU_VERSION') || DEFAULT_VERSION,
    'cache-control': 'no-cache'
  }
  if (p.getProperty('TOKEN')) {
    headers.authorization = 'Bearer ' + p.getProperty('TOKEN')
    headers['account-id'] = p.getProperty('ACCOUNT_ID')
  }
  var opts = { method: method, headers: headers, contentType: 'application/json', muteHttpExceptions: true, followRedirects: false }
  if (body) opts.payload = JSON.stringify(body)
  var res = UrlFetchApp.fetch('https://' + (p.getProperty('HOST') || 'api.libreview.io') + path, opts)
  var code = res.getResponseCode(), json = null
  try { json = JSON.parse(res.getContentText()) } catch (e) {}
  // Abbott raises the lowest app version it accepts now and then, and names it in the refusal.
  var min = json && json.data && json.data.minimumVersion
  if (code === 403 && !retried && /^\d+(\.\d+){1,3}$/.test(min || '') && min !== headers.version) {
    p.setProperty('LLU_VERSION', min)
    return request_(p, method, path, body, true)
  }
  if (code === 429 || code === 430 || (json && json.status === 429)) throw problem_('busy', 'LibreLinkUp is refusing requests for now. Trying again in 20 minutes.', { waitMin: 20 })
  if (code === 401) throw problem_('signed-out', 'LibreLinkUp signed the feed out.')
  if (code !== 200 || !json) throw problem_('unavailable', 'LibreLinkUp did not answer properly (' + code + ').', { waitMin: 5 })
  return json
}

function signIn_(p) {
  var email = p.getProperty('LIBRE_EMAIL'), password = p.getProperty('LIBRE_PASSWORD')
  if (!email || !password) throw problem_('no-login', 'Add LIBRE_EMAIL and LIBRE_PASSWORD under Project Settings > Script properties, then run setup.', { stop: true })
  ;['TOKEN', 'TOKEN_EXPIRES', 'ACCOUNT_ID', 'PATIENT_ID'].forEach(function (k) { p.deleteProperty(k) })
  for (var hop = 0; hop < 3; hop++) {
    var r
    try { r = request_(p, 'post', '/llu/auth/login', { email: email, password: password }) } catch (e) {
      if (e.code !== 'signed-out') throw e
      r = { status: 2 }
    }
    var d = r.data || {}
    if (d.redirect && /^[a-z0-9]{2,6}$/.test(d.region || '')) { p.setProperty('HOST', 'api-' + d.region + '.libreview.io'); continue }
    if (d.step) throw problem_('terms', 'Open the LibreLinkUp app, sign in and accept the updated terms. Then run setup again.', { stop: true })
    if (r.status === 2) throw problem_('bad-login', 'LibreLinkUp did not accept the email or password. Check both script properties, then run setup again.', { stop: true })
    if (r.status !== 0 || !d.authTicket || !d.authTicket.token || !d.user) throw problem_('unavailable', 'LibreLinkUp sign-in gave an unexpected answer.', { waitMin: 20 })
    p.setProperty('TOKEN', d.authTicket.token)
    p.setProperty('TOKEN_EXPIRES', String(Number(d.authTicket.expires || 0) * 1000))
    p.setProperty('ACCOUNT_ID', sha256_(d.user.id))
    return
  }
  throw problem_('unavailable', 'LibreLinkUp kept changing region.', { waitMin: 60 })
}

// Someone else's glucose must never reach the dose, so only a single, clear match is used.
function pickPatient_(p) {
  var list = request_(p, 'get', '/llu/connections').data || []
  var want = String(p.getProperty('LIBRE_NAME') || '').trim().toLowerCase()
  if (want) list = list.filter(function (c) { return (c.firstName + ' ' + c.lastName).trim().toLowerCase() === want })
  if (!list.length) {
    throw problem_('no-connection', want ? 'Nobody called "' + want + '" is shared with this LibreLinkUp account.' : 'No sensor is shared with this LibreLinkUp account. Accept the invitation in the LibreLinkUp app, then run setup again.', { stop: true })
  }
  if (list.length > 1) throw problem_('many-connections', 'This LibreLinkUp account follows more than one person. Add a script property LIBRE_NAME with your full name as LibreLinkUp shows it, then run setup again.', { stop: true })
  p.setProperty('PATIENT_ID', list[0].patientId)
}

function fetchFeed_(p, old) {
  for (var attempt = 0; ; attempt++) {
    try {
      if (!p.getProperty('TOKEN') || Number(p.getProperty('TOKEN_EXPIRES')) < Date.now() + 60000) signIn_(p)
      if (!p.getProperty('PATIENT_ID')) pickPatient_(p)
      var data = request_(p, 'get', '/llu/connections/' + encodeURIComponent(p.getProperty('PATIENT_ID')) + '/graph').data || {}
      return buildFeed_(data, old, Date.now())
    } catch (e) {
      if (e.code !== 'signed-out' || attempt) throw e
      p.deleteProperty('TOKEN')
    }
  }
}

// ── The feed file ────────────────────────────────────────────

function buildFeed_(data, old, now) {
  var byTime = {}
  ;((old && old.readings) || []).forEach(function (r) { byTime[r[0]] = r[1] })
  ;(data.graphData || []).forEach(function (g) { var r = reading_(g, now); if (r) byTime[r.at] = r.value })
  var latest = reading_((data.connection || {}).glucoseMeasurement, now)
  if (latest) {
    latest.trend = TRENDS[data.connection.glucoseMeasurement.TrendArrow] || null
    byTime[latest.at] = latest.value
  }
  if (old && old.latest && (!latest || old.latest.at > latest.at)) latest = old.latest
  var readings = Object.keys(byTime).map(Number).filter(function (t) { return t > now - KEEP_HOURS * 3600000 })
    .sort(function (a, b) { return a - b }).map(function (t) { return [t, byTime[t]] })
  // When the current sensor was put on (seconds): readings are less exact on the first day.
  var sensor = (data.connection || {}).sensor || ((data.activeSensors || [])[0] || {}).sensor || {}
  var started = Number(sensor.a) * 1000 || (old && old.sensorStart) || null
  return { v: 1, latest: latest, readings: readings, sensorStart: started, problem: null }
}

// FactoryTimestamp is UTC. Timestamp is the phone's local time, so it is not used.
function reading_(g, now) {
  if (!g) return null
  var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/.exec(g.FactoryTimestamp || '')
  var value = Number(g.ValueInMgPerDl)
  if (!m || !(value >= 20 && value <= 600)) return null
  var at = Date.UTC(+m[3], m[1] - 1, +m[2], (m[4] % 12) + (m[7] === 'PM' ? 12 : 0), +m[5], +m[6])
  return at > now + 120000 ? null : { value: Math.round(value), at: at }
}

function feedFile_(p) {
  var id = p.getProperty('FILE_ID')
  if (id) { try { var f = DriveApp.getFileById(id); if (!f.isTrashed()) return f } catch (e) {} }
  return null
}
function readFeed_(p) {
  var f = feedFile_(p)
  if (!f) return null
  try { return JSON.parse(f.getBlob().getDataAsString()) } catch (e) { return null }
}
function saveFeed_(p, feed) {
  var text = JSON.stringify(feed), f = feedFile_(p)
  if (f) { f.setContent(text); return }
  var folders = DriveApp.getFoldersByName('CarbLens')
  f = (folders.hasNext() ? folders.next() : DriveApp.getRootFolder()).createFile(FEED_NAME, text, 'application/json')
  p.setProperty('FILE_ID', f.getId())
}

// Once a day, add the last two days to this month's file. Overlap is harmless: each
// reading is stored under its own time.
function archive_(p, feed) {
  var day = new Date().toISOString().slice(0, 10)
  if (p.getProperty('ARCHIVED') === day || !feed.readings.length) return
  var months = {}
  feed.readings.forEach(function (r) { var m = new Date(r[0]).toISOString().slice(0, 7); (months[m] = months[m] || []).push(r) })
  var folder = feedFile_(p).getParents().next()
  for (var m in months) {
    var name = ARCHIVE_NAME + m + '.json', found = folder.getFilesByName(name), file = found.hasNext() ? found.next() : null
    var all = file ? JSON.parse(file.getBlob().getDataAsString()).readings : [], byTime = {}
    all.concat(months[m]).forEach(function (r) { byTime[r[0]] = r[1] })
    var text = JSON.stringify({ v: 1, latest: null, readings: Object.keys(byTime).map(Number).sort(function (a, b) { return a - b }).map(function (t) { return [t, byTime[t]] }) })
    if (file) file.setContent(text); else folder.createFile(name, text, 'application/json')
  }
  p.setProperty('ARCHIVED', day)
}

// ── WHOOP (optional) ─────────────────────────────────────────
// Uses WHOOP's official API, which is free with a membership. Every 15 minutes it saves the
// last 30 days of workouts, recovery, sleep and day strain, plus height, weight and maximum
// heart rate, to a second file. Your WHOOP name and email are never read or saved. WHOOP's API has no
// minute-by-minute heart rate, only averages and time in each zone.

var WHOOP_FEED = 'CarbLens WHOOP feed.json'
var WHOOP_API = 'https://api.prod.whoop.com'
var WHOOP_DAYS = 30

// Run this once by hand, then open the link it logs.
function connectWhoop() {
  var p = PropertiesService.getScriptProperties(), id = p.getProperty('WHOOP_CLIENT_ID')
  var back = 'https://script.google.com/macros/d/' + ScriptApp.getScriptId() + '/usercallback'
  if (!id || !p.getProperty('WHOOP_CLIENT_SECRET')) {
    throw new Error('In WHOOP\'s developer dashboard create an app with this redirect URL: ' + back + ' . Then add WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET under Project Settings > Script properties and run this again.')
  }
  var state = ScriptApp.newStateToken().withMethod('whoopConnected').withTimeout(3600).createToken()
  p.setProperty('WHOOP_REDIRECT', back)
  console.log('Open this link and allow access:\n' + WHOOP_API + '/oauth/oauth2/auth?response_type=code&client_id=' + encodeURIComponent(id) +
    '&redirect_uri=' + encodeURIComponent(back) + '&scope=' + encodeURIComponent('offline read:workout read:recovery read:sleep read:cycles read:body_measurement read:profile') + '&state=' + encodeURIComponent(state))
}

// WHOOP sends you back here. Google checks the state token before calling it.
function whoopConnected(e) {
  var p = PropertiesService.getScriptProperties(), text
  try {
    if (!e.parameter.code) throw new Error('WHOOP did not give access.')
    whoopToken_(p, { grant_type: 'authorization_code', code: e.parameter.code, redirect_uri: p.getProperty('WHOOP_REDIRECT') })
    p.deleteProperty('WHOOP_NEXT')
    text = 'WHOOP is connected. You can close this page.'
    var problem = syncWhoop_(p)
    if (problem) text = 'WHOOP is connected, but the first sync failed: ' + problem
  } catch (err) { text = 'Not connected. ' + err.message }
  return HtmlService.createHtmlOutput(text.replace(/&/g, '&amp;').replace(/</g, '&lt;'))
}

function stopWhoop() {
  var p = PropertiesService.getScriptProperties()
  ;['WHOOP_ACCESS', 'WHOOP_EXPIRES', 'WHOOP_REFRESH', 'WHOOP_NEXT'].forEach(function (k) { p.deleteProperty(k) })
  console.log('WHOOP sync stopped. To remove access fully, also delete the app in WHOOP\'s developer dashboard.')
}

function whoopToken_(p, body) {
  body.client_id = p.getProperty('WHOOP_CLIENT_ID')
  body.client_secret = p.getProperty('WHOOP_CLIENT_SECRET')
  var res = UrlFetchApp.fetch(WHOOP_API + '/oauth/oauth2/token', { method: 'post', payload: body, muteHttpExceptions: true })
  var code = res.getResponseCode(), json = null
  try { json = JSON.parse(res.getContentText()) } catch (e) {}
  if (code !== 200 || !json || !json.access_token) {
    throw problem_(code === 400 || code === 401 ? 'whoop-signed-out' : 'unavailable', code === 400 || code === 401 ? 'WHOOP signed out. Run connectWhoop again.' : 'WHOOP did not answer properly (' + code + ').')
  }
  // Each refresh token works once, so the new one is saved straight away.
  if (json.refresh_token) p.setProperty('WHOOP_REFRESH', json.refresh_token)
  p.setProperty('WHOOP_ACCESS', json.access_token)
  p.setProperty('WHOOP_EXPIRES', String(Date.now() + Number(json.expires_in || 3600) * 1000))
}

function whoopGet_(p, path) {
  var res = UrlFetchApp.fetch(WHOOP_API + '/developer/v2/' + path, { headers: { Authorization: 'Bearer ' + p.getProperty('WHOOP_ACCESS') }, muteHttpExceptions: true })
  if (res.getResponseCode() === 401) p.deleteProperty('WHOOP_EXPIRES')   // ask for a new one next time
  if (res.getResponseCode() !== 200) throw problem_('unavailable', 'WHOOP did not answer properly (' + res.getResponseCode() + ').')
  return JSON.parse(res.getContentText())
}

function whoopList_(p, path) {
  var out = [], next = ''
  for (var page = 0; page < 8; page++) {
    var j = whoopGet_(p, path + '?limit=25&start=' + new Date(Date.now() - WHOOP_DAYS * 86400000).toISOString() + (next ? '&nextToken=' + encodeURIComponent(next) : ''))
    out = out.concat(j.records || [])
    next = j.next_token
    if (!next) break
  }
  return out
}

// Returns what went wrong, or ''. It never stops the glucose feed.
function syncWhoop_(p) {
  if (!p.getProperty('WHOOP_REFRESH') || Number(p.getProperty('WHOOP_NEXT') || 0) > Date.now()) return ''
  var lock = LockService.getScriptLock()
  if (!lock.tryLock(1000)) return ''       // two refreshes at once would sign WHOOP out
  try {
    p.setProperty('WHOOP_NEXT', String(Date.now() + 14 * 60000))
    if (Number(p.getProperty('WHOOP_EXPIRES') || 0) < Date.now() + 120000) whoopToken_(p, { grant_type: 'refresh_token', refresh_token: p.getProperty('WHOOP_REFRESH'), scope: 'offline' })
    // Workouts matter most, so trouble with anything else doesn't hold them back.
    var also = function (get, none) { try { return get() } catch (e) { console.warn('WHOOP: ' + e.message); return none } }
    saveWhoop_(p, buildWhoop_({
      workouts: whoopList_(p, 'activity/workout'),
      cycles: also(function () { return whoopList_(p, 'cycle') }, []),
      recoveries: also(function () { return whoopList_(p, 'recovery') }, []),
      sleeps: also(function () { return whoopList_(p, 'activity/sleep') }, []),
      body: also(function () { return whoopGet_(p, 'user/measurement/body') }, null)
    }))
    return ''
  } catch (e) {
    console.warn('WHOOP: ' + e.message)
    if (e.code === 'whoop-signed-out') {
      p.deleteProperty('WHOOP_REFRESH')
      try { var old = readWhoop_(p) || { v: 1, workouts: [], days: [] }; old.problem = { message: e.message }; saveWhoop_(p, old) } catch (err) {}
    }
    return e.message
  } finally { lock.releaseLock() }
}

function buildWhoop_(d) {
  var t = function (s) { return new Date(s).getTime() }, slept = {}, recovered = {}
  var mins = function (ms) { return ms == null ? null : Math.round(ms / 60000) }
  var round = function (v) { return v == null ? null : Math.round(v * 10) / 10 }
  d.sleeps.forEach(function (s) { if (s.score && s.score.stage_summary) slept[s.id] = s })
  d.recoveries.forEach(function (r) { if (r.score_state === 'SCORED' && r.score) recovered[r.cycle_id] = r })
  return {
    v: 1, problem: null,
    body: d.body ? { heightCm: d.body.height_meter ? Math.round(d.body.height_meter * 100) : null, weightKg: round(d.body.weight_kilogram), maxHr: d.body.max_heart_rate || null } : null,
    workouts: d.workouts.filter(function (w) { return w.score_state === 'SCORED' && w.score }).map(function (w) {
      var z = w.score.zone_durations || {}
      return {
        id: String(w.id), start: t(w.start), end: t(w.end), sport: w.sport_name, strain: Math.round(w.score.strain * 10) / 10,
        avg: w.score.average_heart_rate, max: w.score.max_heart_rate, kj: Math.round(w.score.kilojoule),
        zones: ['zero', 'one', 'two', 'three', 'four', 'five'].map(function (k) { return Math.round((z['zone_' + k + '_milli'] || 0) / 60000) })
      }
    }),
    // One WHOOP day runs from one night's sleep to the next. Today's strain is still growing.
    days: d.cycles.map(function (c) {
      var r = recovered[c.id], s = r && slept[r.sleep_id], g = s && s.score.stage_summary, n = s && s.score.sleep_needed, x = r && r.score, k = c.score_state === 'SCORED' && c.score
      return {
        id: String(c.id), at: t(c.start), end: c.end ? t(c.end) : null,
        strain: k ? round(k.strain) : null, kj: k ? Math.round(k.kilojoule) : null, avgHr: k ? k.average_heart_rate : null, steps: c.step_count == null ? null : c.step_count,
        recovery: x ? x.recovery_score : null, hrv: x ? Math.round(x.hrv_rmssd_milli) : null, rhr: x ? x.resting_heart_rate : null,
        spo2: x ? round(x.spo2_percentage) : null, skinTemp: x ? round(x.skin_temp_celsius) : null,
        sleepMin: g ? mins(g.total_light_sleep_time_milli + g.total_slow_wave_sleep_time_milli + g.total_rem_sleep_time_milli) : null,
        deepMin: g ? mins(g.total_slow_wave_sleep_time_milli) : null, remMin: g ? mins(g.total_rem_sleep_time_milli) : null,
        sleepScore: s ? round(s.score.sleep_performance_percentage) : null, breaths: s ? round(s.score.respiratory_rate) : null,
        sleepFrom: s ? t(s.start) : null, sleepTo: s ? t(s.end) : null,
        debtMin: n ? mins(n.need_from_sleep_debt_milli) : null
      }
    })
  }
}
function whoopFile_(p) {
  try { var f = DriveApp.getFileById(p.getProperty('WHOOP_FILE_ID')); return f.isTrashed() ? null : f } catch (e) { return null }
}
function readWhoop_(p) { var f = whoopFile_(p); return f ? JSON.parse(f.getBlob().getDataAsString()) : null }
function saveWhoop_(p, feed) {
  var text = JSON.stringify(feed), f = p.getProperty('WHOOP_FILE_ID') ? whoopFile_(p) : null
  if (f) { f.setContent(text); return }
  var folders = DriveApp.getFoldersByName('CarbLens')
  p.setProperty('WHOOP_FILE_ID', (folders.hasNext() ? folders.next() : DriveApp.getRootFolder()).createFile(WHOOP_FEED, text, 'application/json').getId())
}

function sha256_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2) }).join('')
}
