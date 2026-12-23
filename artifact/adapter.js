// ═══════════════════════════════════════════════════════════════════════════
// CLAUDE ARTIFACT ADAPTER
// This block turns the CarbLens PWA into a Claude artifact:
//   • Meal analysis uses Claude Sonnet on the viewer's own Claude plan (no API key).
//   • Every meal is stored in the artifact database (survives phone changes)
//     and written to Google Drive through the viewer's Drive connector.
//   • A split dose puts its second part in the viewer's Google Calendar, whose
//     app alerts the phone when it is due.
//   • Browser-only features the artifact frame blocks (downloads, confirm(),
//     speech recognition, service worker) are routed through artifact capabilities.
// It runs after the main script, so it overrides functions by reassigning them.
// ═══════════════════════════════════════════════════════════════════════════
{
const CLAUDE_MODEL = 'claude-sonnet-5-5'
const DRIVE = 'Google Drive'
const LIVE_FOLDER = 'CarbLens Live'
const LS_DRIVE = 'cl_drive_state'
const cap = name => (window.claude && window.claude.use) ? window.claude.use(name).catch(() => null) : Promise.resolve(null)

// ── small helpers ────────────────────────────────────────────
const strip = m => {
  const out = {}
  for (const k in m) if (k[0] !== '_' && k !== 'imageB64') out[k] = m[k]
  out.hasImage = !!(m.imageB64 || m.hasImage)
  return out
}
const b64ToBlob = (b64, mime) => {
  const bin = atob(b64), arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return new Blob([arr], { type: mime || 'image/jpeg' })
}
const localStamp = iso => {
  const d = new Date(iso || Date.now()), p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`
}
const today = () => localStamp().slice(0, 10)
const payloadOf = r => {
  let p = r && (r.payload !== undefined ? r.payload : r)
  if (typeof p === 'string') { try { p = JSON.parse(p) } catch (e) {} }
  if (p && p.structuredContent) p = p.structuredContent
  if (p && Array.isArray(p.content) && p.content[0] && typeof p.content[0].text === 'string') {
    try { p = JSON.parse(p.content[0].text) } catch (e) {}
  }
  return p
}

// ── in-page confirm dialog (window.confirm is blocked in artifacts) ──
window.askConfirm = function (msg, okLabel) {
  return new Promise(resolve => {
    const wrap = document.createElement('div')
    wrap.className = 'cl-modal'
    wrap.innerHTML = `<div class="cl-modal-box" role="dialog" aria-modal="true"><p></p><div class="cl-modal-row"><button class="btn-sec" data-v="0">Cancel</button><button class="btn-main" data-v="1"></button></div></div>`
    wrap.querySelector('p').textContent = msg
    wrap.querySelector('[data-v="1"]').textContent = okLabel || 'OK'
    wrap.addEventListener('click', e => {
      const v = e.target.getAttribute && e.target.getAttribute('data-v')
      if (v === null && e.target !== wrap) return
      wrap.remove(); resolve(v === '1')
    })
    document.body.appendChild(wrap)
  })
}
window.confirm = () => false   // never block; callers use askConfirm
window.alert = msg => notify(String(msg), 'err')

// ── Claude in place of Gemini ────────────────────────────────
// Keeps the old callGemini(parts) signature so every prompt in the app works
// unchanged: parts are [{text}] or [{inline_data:{mime_type,data}}, {text}].
window.callGemini = async function (parts) {
  const sample = await cap('sample')
  if (!sample) throw new Error('Claude is not available here. Open CarbLens inside Claude (app or claude.ai) while signed in.')
  const images = [], texts = []
  for (const p of parts) {
    if (p.inline_data) images.push(b64ToBlob(p.inline_data.data, p.inline_data.mime_type))
    else if (p.text) texts.push(p.text)
  }
  const opts = { model: CLAUDE_MODEL, modelTier: 'default', cache: false }
  if (images.length) opts.images = images
  let res
  try { res = await sample(texts.join('\n\n') + '\n\nReply with the JSON or text requested only.', opts) }
  catch (e) {
    if (e && e.code === 'not_granted') throw new Error('CarbLens needs permission to ask Claude. Tap Analyse again and allow it.')
    if (e && e.code === 'rate_limited') throw new Error('You have hit your Claude usage limit for now. Try again later.')
    throw new Error('Claude could not analyse this: ' + ((e && e.message) || e))
  }
  const text = (res && res.text) || ''
  if (!text.trim()) throw new Error('Claude returned an empty answer. Please try again.')
  return text.trim().replace(/```json|```/g, '').trim()
}

// ── Storage: artifact database, mirrored to localStorage for fast start ──
const Cloud = {
  db: null, ready: false, synced: {}, configJSON: '', driveBusy: false, skipDrive: new Set(), hadConfig: false,
  drive: (() => { try { return JSON.parse(localStorage.getItem(LS_DRIVE)) || {} } catch (e) { return {} } })(),
  status: 'Connecting…', statusKind: ''
}
Cloud.drive.mealFiles = Cloud.drive.mealFiles || {}
Cloud.drive.photoFiles = Cloud.drive.photoFiles || {}
Cloud.drive.pending = Cloud.drive.pending || []
window.Cloud = Cloud

function setStatus(txt, kind) {
  Cloud.status = txt; Cloud.statusKind = kind || ''
  const lbl = document.getElementById('syncLbl'), ico = document.getElementById('syncIco'), btn = document.getElementById('syncBtn')
  if (lbl) lbl.textContent = txt
  if (ico) ico.textContent = kind === 'ok' ? '✓' : kind === 'err' ? '!' : '☁'
  if (btn) btn.className = 'sync-btn ' + (kind || '')
  const s = document.getElementById('cloudStatus')
  if (s) s.textContent = statusLine()
}
function statusLine() {
  const n = Cloud.drive.pending.length
  const last = Cloud.drive.lastOk ? new Date(Cloud.drive.lastOk).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'never'
  return `Last saved to Drive: ${last}${n ? ` · ${n} change${n > 1 ? 's' : ''} waiting` : ''}`
}
function saveDriveState() {
  try { localStorage.setItem(LS_DRIVE, JSON.stringify(Cloud.drive)) } catch (e) {}
  if (Cloud.db) Cloud.db.doc('config/drive').set({ json: JSON.stringify(Cloud.drive) }).catch(() => {})
}

async function initCloud() {
  const db = await cap('db')
  if (!db) { setStatus('Offline', 'err'); notify('Could not reach your CarbLens storage. Meals stay on this device until it reconnects.', 'err'); return }
  Cloud.db = db
  const timer = setTimeout(() => { if (!Cloud.ready) setStatus('Slow…', 'err') }, 10000)
  try {
    const [mealsSnap, cfgSnap, drvSnap] = await Promise.all([
      db.collection('meals').get(), db.doc('config/main').get(), db.doc('config/drive').get()
    ])
    clearTimeout(timer)
    if (drvSnap.exists) {
      try { const d = JSON.parse(drvSnap.data().json); Cloud.drive = { ...d, ...Cloud.drive, mealFiles: { ...d.mealFiles, ...Cloud.drive.mealFiles }, photoFiles: { ...d.photoFiles, ...Cloud.drive.photoFiles }, pending: [...new Set([...(d.pending || []), ...Cloud.drive.pending])] } } catch (e) {}
    }
    // Merge: database wins for meals it holds; meals only on this device are uploaded.
    const remote = {}
    mealsSnap.docs.forEach(s => { const d = s.data(); if (d && d.json) { try { remote[s.id] = JSON.parse(d.json) } catch (e) {} } })
    const local = {}
    state.meals.forEach(m => { local[m.id] = m })
    const merged = []
    for (const id in remote) {
      const r = remote[id], l = local[id]
      const keep = (l && (l._updatedAt || '') > (r._updatedAt || '')) ? l : { ...r, imageB64: l && l.imageB64, _imgSaved: l && l._imgSaved }
      merged.push(keep)
      Cloud.synced[id] = JSON.stringify(strip(r))
    }
    for (const id in local) if (!remote[id]) merged.push(local[id])
    merged.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    state.meals = merged
    if (cfgSnap.exists) {
      try {
        const c = JSON.parse(cfgSnap.data().json)
        if (c.settings) state.settings = { ...state.settings, ...c.settings }
        if (c.favourites) state.favourites = c.favourites
        if (c.narrative) state.narrative = c.narrative
        Cloud.configJSON = cfgSnap.data().json
        Cloud.hadConfig = true
      } catch (e) {}
    }
    Cloud.ready = true
    document.getElementById('icrDisplay').textContent = state.settings.icr
    render()
    loadPhotos()
    _saveNow()          // push anything only this device had
    setStatus('Saved', 'ok')
    dailySnapshot()
    pumpDrive()
  } catch (e) {
    clearTimeout(timer)
    console.error('CarbLens: database load failed', e)
    setStatus('Offline', 'err')
    notify('Could not load your history from CarbLens storage: ' + (e.message || e), 'err')
  }
}

async function loadPhotos() {
  const need = state.meals.filter(m => m.hasImage && !m.imageB64)
    .sort((x, y) => new Date(y.timestamp) - new Date(x.timestamp))
  for (let i = 0; i < need.length; i += 6) {
    await Promise.all(need.slice(i, i + 6).map(async m => {
      try {
        const s = await Cloud.db.doc('photos/' + m.id).get()
        if (s.exists && s.data().b64) { m.imageB64 = s.data().b64; m._imgSaved = true; m._cloudImg = true }
        else m._noPhoto = true
      } catch (e) {}
    }))
    if (i === 0 || i + 6 >= need.length) render()
  }
}

const _origSaveNow = window._saveNow
window._saveNow = function () {
  _origSaveNow()                     // localStorage + IndexedDB cache, as before
  if (!Cloud.ready || !Cloud.db) return
  const now = new Date().toISOString()
  const ids = new Set()
  for (const m of state.meals) {
    ids.add(m.id)
    const js = JSON.stringify(strip({ ...m, _updatedAt: undefined }))
    if (Cloud.synced[m.id] === js) continue
    m._updatedAt = now
    const rec = strip(m); rec._updatedAt = now
    Cloud.synced[m.id] = js
    Cloud.db.doc('meals/' + m.id).set({ json: JSON.stringify(rec), ts: m.timestamp }).catch(e => { delete Cloud.synced[m.id]; console.error('db write failed', e); setStatus('Not saved', 'err') })
    if (m.imageB64 && !m._cloudImg) {
      m._cloudImg = true
      Cloud.db.doc('photos/' + m.id).set({ b64: m.imageB64, mime: m.imageMime || 'image/jpeg' }).catch(e => { m._cloudImg = false; console.error('photo write failed', e) })
    }
    if (!Cloud.skipDrive.has(m.id)) queueDrive('meal:' + m.id)
  }
  Cloud.skipDrive.clear()
  for (const id in Cloud.synced) {
    if (ids.has(id)) continue
    delete Cloud.synced[id]
    Cloud.db.doc('meals/' + id).delete().catch(() => {})
    Cloud.db.doc('photos/' + id).delete().catch(() => {})
    queueDrive('del:' + id)
  }
  const cfg = JSON.stringify({ settings: state.settings, favourites: state.favourites, narrative: state.narrative })
  if (cfg !== Cloud.configJSON) {
    Cloud.configJSON = cfg
    Cloud.db.doc('config/main').set({ json: cfg }).catch(e => console.error('config write failed', e))
    queueDrive('snapshot')
  }
  calSync()
}

// ── Google Drive: append-only files in "CarbLens/CarbLens Live" ──
// One JSON file per meal (replaced when the meal changes), one JPEG per photo,
// plus a daily full snapshot and a daily Google Sheet of every meal.
function queueDrive(job) {
  if (!Cloud.drive.pending.includes(job)) Cloud.drive.pending.push(job)
  saveDriveState()
  clearTimeout(Cloud._pumpT)
  Cloud._pumpT = setTimeout(pumpDrive, 2500)
  setStatus(`Saving…`, '')
}

async function driveCall(tool, input) {
  const mcp = await cap('mcp')
  if (!mcp) throw Object.assign(new Error('Google Drive is not connected to Claude.'), { code: 'no_mcp' })
  return payloadOf(await mcp.callTool(DRIVE, tool, input))
}

async function ensureFolder() {
  if (Cloud.drive.folderId) return Cloud.drive.folderId
  const r = await driveCall('search_files', { query: `title = '${LIVE_FOLDER}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`, excludeContentSnippets: true, pageSize: 5 })
  let id = r && r.files && r.files[0] && r.files[0].id
  if (!id) {
    const parent = await driveCall('search_files', { query: `title = 'CarbLens' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`, excludeContentSnippets: true, pageSize: 1 })
    const pid = parent && parent.files && parent.files[0] && parent.files[0].id
    const c = await driveCall('create_file', { title: LIVE_FOLDER, contentMimeType: 'application/vnd.google-apps.folder', ...(pid ? { parentId: pid } : {}) })
    id = c && c.id
  }
  if (!id) throw new Error('Could not find or create the CarbLens Live folder in Drive.')
  Cloud.drive.folderId = id
  saveDriveState()
  return id
}

async function createFile(title, fields) {
  const folder = await ensureFolder()
  const r = await driveCall('create_file', { title, parentId: folder, ...fields })
  if (!r || !r.id) throw new Error('Drive did not confirm the file was saved.')
  return r.id
}
async function trash(id) { if (id && id !== 'legacy') { try { await driveCall('trash_file', { fileId: id }) } catch (e) { console.warn('trash failed', id, e) } } }

async function runJob(job) {
  const [kind, id] = job.split(/:(.+)/)
  if (kind === 'meal') {
    const m = state.meals.find(x => x.id === id)
    if (!m) return
    const old = Cloud.drive.mealFiles[id]
    const fid = await createFile(`meal ${localStamp(m.timestamp)} ${id.slice(0, 8)}.json`,
      { textContent: JSON.stringify(strip(m), null, 2), contentMimeType: 'application/json', disableConversionToGoogleType: true })
    Cloud.drive.mealFiles[id] = fid
    if (old && old !== fid) await trash(old)
    if (m.imageB64 && !Cloud.drive.photoFiles[id]) {
      Cloud.drive.photoFiles[id] = await createFile(`photo ${localStamp(m.timestamp)} ${id.slice(0, 8)}.jpg`,
        { base64Content: m.imageB64, contentMimeType: m.imageMime || 'image/jpeg', disableConversionToGoogleType: true })
    }
  } else if (kind === 'del') {
    await trash(Cloud.drive.mealFiles[id]); delete Cloud.drive.mealFiles[id]
    await trash(Cloud.drive.photoFiles[id]); delete Cloud.drive.photoFiles[id]
  } else if (kind === 'snapshot') {
    await writeSnapshot()
  }
}

async function writeSnapshot() {
  const day = today()
  const data = buildExport()
  delete data.config            // never put keys or device config in Drive
  data.source = 'CarbLens artifact'
  const fid = await createFile(`snapshot ${day}.json`, { textContent: JSON.stringify(data), contentMimeType: 'application/json', disableConversionToGoogleType: true })
  if (Cloud.drive.snapshotDay === day && Cloud.drive.snapshotId) await trash(Cloud.drive.snapshotId)
  Cloud.drive.snapshotId = fid; Cloud.drive.snapshotDay = day
  // Readable sheet of every meal, rebuilt with the snapshot
  const sid = await createFile('CarbLens meal log', { textContent: buildCSV(), contentMimeType: 'text/csv' })
  if (Cloud.drive.sheetId) await trash(Cloud.drive.sheetId)
  Cloud.drive.sheetId = sid
}

function dailySnapshot() { if (Cloud.drive.snapshotDay !== today()) queueDrive('snapshot') }

async function pumpDrive() {
  if (Cloud.driveBusy || !Cloud.ready) return
  if (!Cloud.drive.pending.length) { setStatus('Saved', 'ok'); return }
  Cloud.driveBusy = true
  setStatus('Saving…', '')
  try {
    while (Cloud.drive.pending.length) {
      const job = Cloud.drive.pending[0]
      await runJob(job)
      Cloud.drive.pending.shift()
      Cloud.drive.lastOk = new Date().toISOString()
      saveDriveState()
    }
    setStatus('Saved', 'ok')
  } catch (e) {
    console.error('CarbLens: Drive save failed', e)
    const why = e.code === 'no_mcp' ? 'Connect Google Drive in Claude settings to back up.' : (e.message || String(e))
    setStatus('Drive ✕', 'err')
    notify('Not yet saved to Google Drive: ' + why + ' It will retry automatically.', 'err')
    clearTimeout(Cloud._retryT)
    Cloud._retryT = setTimeout(pumpDrive, 60000)
  } finally {
    Cloud.driveBusy = false
  }
}
window.pumpDrive = pumpDrive

// ── Second dose reminder: an event in the viewer's Google Calendar ──
// The page can't notify the phone once it is closed, so the Calendar app does.
// Each event carries a ref made from the meal id. Every change looks that ref up
// first, so repeating a failed or half-finished call never leaves two reminders.
const CALENDAR = 'Google Calendar'
const LS_CAL = 'cl_calendar_state'
const CAL_TEST = 'test'
const CAL_NEEDS_PERSON = ['no_mcp', 'needs_reauth', 'server_not_connected', 'server_not_found', 'selection_required', 'not_in_manifest',
  'blocked_by_policy', 'approval_required', 'consent_required', 'not_granted', 'capability_disabled', 'held_export']
const Cal = {
  // meal id -> { key, due }: what the calendar holds now. key '' means no event.
  done: (() => { try { return JSON.parse(localStorage.getItem(LS_CAL)) || {} } catch (e) { return {} } })(),
  errors: {}, busy: false, again: false, retries: 0, timer: null
}
const calRef = id => 'cl' + id.replace(/[^a-z0-9]/gi, '')
const calWanted = m => !!(m.dose && m.dose.split && m.splitDueAt && !m.splitTaken && m.dose.taken !== 0)
const calKey = m => calWanted(m) ? JSON.stringify([m.splitDueAt, m.dose.later, m.description || '']) : ''
const calWall = ms => {
  const d = new Date(ms), p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00`
}
const calMinute = ms => Math.ceil(ms / 60000) * 60000   // events start on a whole minute, never early
const calZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

async function calCall(tool, input) {
  const mcp = await cap('mcp')
  if (!mcp) throw Object.assign(new Error('Google Calendar is not available here.'), { code: 'no_mcp' })
  return payloadOf(await mcp.callTool(CALENDAR, tool, input, { cache: false }))
}
async function calFind(id, due) {
  const r = await calCall('list_events', { startTime: calWall(due - 6 * 3600000), endTime: calWall(due + 6 * 3600000), timeZone: calZone(), fullText: calRef(id), pageSize: 10 })
  return ((r && r.events) || []).filter(e => e.id && e.status !== 'cancelled' && String(e.description || '').includes(calRef(id)))
}
async function calPut(id, due, summary, text) {
  const start = calMinute(due)
  const ev = {
    summary, description: `${text} CarbLens ref ${calRef(id)}`,
    startTime: calWall(start), endTime: calWall(start + 15 * 60000), timeZone: calZone(),
    overrideReminders: [{ method: 'popup', minutes: 0 }], availability: 'AVAILABILITY_FREE', visibility: 'private'
  }
  const [old, ...extra] = await calFind(id, due)
  if (old) await calCall('update_event', { eventId: old.id, ...ev })
  else await calCall('create_event', ev)
  for (const e of extra) await calCall('delete_event', { eventId: e.id })
}
async function calRemove(id, due) {
  for (const e of await calFind(id, due)) await calCall('delete_event', { eventId: e.id })
}
function calSave() { try { localStorage.setItem(LS_CAL, JSON.stringify(Cal.done)) } catch (e) {} }

// The next change the calendar needs, or null when it matches the meals.
function calNext() {
  const now = Date.now()
  for (const m of state.meals) {
    if (!m.splitDueAt) continue
    const due = new Date(m.splitDueAt).getTime(), key = calKey(m), was = Cal.done[m.id]
    if (now >= calMinute(due) || (was && was.key === key) || (Cal.errors[m.id] && Cal.errors[m.id].key === key)) continue
    // A changed due time leaves the old event outside the search window: clear it first.
    if (was && was.key && was.due !== due && Math.abs(was.due - due) > 5 * 3600000) return { id: m.id, key: '', due: was.due }
    return { id: m.id, key, due, meal: key ? m : null }
  }
  for (const id in Cal.done) {
    const was = Cal.done[id], m = state.meals.find(x => x.id === id)
    if (id === CAL_TEST) { if (now > was.due + 600000 && !Cal.errors[id]) return { id, key: '', due: was.due, drop: true }; continue }
    if (now > was.due + 86400000) { delete Cal.done[id]; calSave(); continue }
    if (was.key && !(m && calWanted(m)) && !(Cal.errors[id] && Cal.errors[id].key === '')) return { id, key: '', due: was.due }
  }
  return null
}

async function calSync() {
  if (!Cloud.ready) return
  if (Cal.busy) { Cal.again = true; return }
  Cal.busy = true
  try {
    for (let job; (job = calNext());) {
      try {
        if (job.meal) {
          calPaint(job.id)
          const name = String(job.meal.description || 'your meal').replace(/[<>&]/g, ' ').slice(0, 80)
          await calPut(job.id, job.due, `Second dose check: up to ${job.meal.dose.later}u`,
            `For: ${name}. Do not dose from this reminder alone. Open CarbLens, enter your glucose, and it will suggest how much to take, or to hold.`)
        } else await calRemove(job.id, job.due)
        if (job.drop) delete Cal.done[job.id]
        else Cal.done[job.id] = { key: job.key, due: job.due }
        delete Cal.errors[job.id]
        Cal.retries = 0
        calSave()
      } catch (e) {
        console.error('CarbLens: calendar reminder failed', e)
        Cal.errors[job.id] = { key: job.key, code: (e && e.code) || '', message: (e && e.message) || String(e) }
        if (!job.meal && job.id !== CAL_TEST) notify('Could not remove the second dose reminder from Google Calendar. It may still go off.', 'err')
        if (!CAL_NEEDS_PERSON.includes(e && e.code) && Cal.retries < 5) {
          clearTimeout(Cal.timer)
          Cal.timer = setTimeout(calRetry, 15000 * 2 ** Cal.retries++)
        }
      }
      calPaint(job.id)
    }
  } finally {
    Cal.busy = false
    if (Cal.again) { Cal.again = false; calSync() }
  }
}
function calRetry() { Cal.errors = {}; calSync(); document.querySelectorAll('[data-cal]').forEach(el => calPaint(el.dataset.cal)) }
// Back in the app: try again, except where the person already said no to the connector.
function calReturn() {
  for (const id in Cal.errors) if (!['approval_required', 'consent_required', 'not_in_manifest'].includes(Cal.errors[id].code)) delete Cal.errors[id]
  Cal.retries = 0
  calSync()
}
window.retryPhoneReminder = () => { Cal.retries = 0; calRetry() }

function calWhy(err) {
  switch (err.code) {
    case 'needs_reauth': return 'Reconnect Google Calendar in Claude settings, under Connectors.'
    case 'server_not_connected': case 'server_not_found': return 'Add Google Calendar in Claude settings, under Connectors.'
    case 'selection_required': return 'Choose which Google Calendar to use when Claude asks.'
    case 'approval_required': case 'consent_required': case 'not_in_manifest': case 'not_granted': return 'Allow CarbLens to use Google Calendar.'
    case 'no_mcp': case 'capability_disabled': case 'held_export': return 'Open CarbLens inside Claude while signed in.'
    case 'blocked_by_policy': return 'Google Calendar is not available to CarbLens.'
    default: return 'Google Calendar did not answer.'
  }
}
function calLine(m) {
  if (!calWanted(m)) return ''
  const due = new Date(m.splitDueAt).getTime(), was = Cal.done[m.id], err = Cal.errors[m.id], key = calKey(m)
  if (was && was.key === key) return Date.now() < due ? `Phone reminder set for ${fmtTime(new Date(calMinute(due)).toISOString())}` : ''
  if (Date.now() >= due) return ''
  if (err && err.key === key) return `<b>${was && was.key ? 'Phone reminder not updated.' : 'No phone reminder.'}</b> ${escapeHTML(calWhy(err))} <button class="btn-link" onclick="retryPhoneReminder()">Try again</button>`
  if (!Cloud.ready && Cloud.statusKind === 'err') return '<b>No phone reminder yet.</b> CarbLens could not reach its storage. Reopen it to try again.'
  return 'Setting phone reminder…'
}
function calPaint(id) {
  const m = state.meals.find(x => x.id === id)
  document.querySelectorAll('[data-cal]').forEach(el => { if (el.dataset.cal === id) el.innerHTML = m ? calLine(m) : '' })
}
window.phoneReminderHTML = m => `<div class="cal-line" role="status" data-cal="${escapeHTML(m.id)}">${calLine(m)}</div>`

window.testPhoneReminder = async function () {
  const btn = document.getElementById('calTestBtn'), out = document.getElementById('calTestOut')
  btn.disabled = true
  out.textContent = 'Setting a test…'
  const due = calMinute(Date.now() + 120000)
  try {
    if (Cal.done[CAL_TEST]) await calRemove(CAL_TEST, Cal.done[CAL_TEST].due)
    await calPut(CAL_TEST, due, 'CarbLens test reminder', 'Test only, no dose is due.')
    Cal.done[CAL_TEST] = { key: CAL_TEST, due }
    delete Cal.errors[CAL_TEST]
    calSave()
    out.textContent = `Test set for ${fmtTime(new Date(due).toISOString())}. Close CarbLens and lock your phone to check that it goes off.`
  } catch (e) {
    console.error('CarbLens: test reminder failed', e)
    out.textContent = 'Test not set. ' + calWhy({ code: e && e.code })
  }
  btn.disabled = false
}

// ── FreeStyle Libre readings, from the feed file in Drive ────
// libre/Code.gs writes the file every 5 minutes. A reading only ever fills a glucose
// box, with its age beside it. It never runs a check or logs anything by itself.
const LIBRE_FILE = 'CarbLens Libre feed.json'
const LS_LIBRE = 'cl_libre_file'
const LIBRE_STACK_MIN = 180   // after a dose this recent, a reading above target is offered, not filled in
const Libre = { fileId: localStorage.getItem(LS_LIBRE) || '', feed: null, busy: false, triedAt: 0, error: '' }
window.Libre = Libre

function toolFileText(res) {
  let b64 = ''
  for (const c of (res.content || [])) {
    const r = c.resource || c
    if (typeof r.blob === 'string') { b64 = r.blob; break }
    if (typeof r.data === 'string' && c.type !== 'text') { b64 = r.data; break }
  }
  if (!b64 || b64 === '(file sent separately)') { const p = payloadOf(res); b64 = p && (p.content || p.base64Content) }
  if (!b64) throw new Error('Drive returned no content')
  const bin = atob(b64), bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}
async function libreFetch() {
  if (Libre.busy) return
  Libre.busy = true; Libre.triedAt = Date.now()
  try {
    const mcp = await cap('mcp')
    if (!mcp) throw new Error('Google Drive is not connected to Claude.')
    if (!Libre.fileId) {
      const r = payloadOf(await mcp.callTool(DRIVE, 'search_files', { query: `title = '${LIBRE_FILE}' and owner = 'me' and trashed = false`, orderBy: 'modifiedTime desc', excludeContentSnippets: true, pageSize: 1 }, { cache: false }))
      Libre.fileId = (r && r.files && r.files[0] && r.files[0].id) || ''
      if (!Libre.fileId) { Libre.error = ''; return }
    }
    let text
    try { text = toolFileText(await mcp.callTool(DRIVE, 'download_file_content', { fileId: Libre.fileId }, { cache: false })) }
    catch (e) { if (e && e.code === 'tool_error') { Libre.fileId = ''; localStorage.removeItem(LS_LIBRE) } throw e }   // look it up again next time
    const feed = LibreFeed.parse(JSON.parse(text), Date.now())
    if (!feed) throw new Error('The Libre file could not be read.')
    Libre.feed = feed; Libre.error = ''
    try { localStorage.setItem(LS_LIBRE, Libre.fileId) } catch (e) {}
  } catch (e) {
    console.error('CarbLens: Libre feed failed', e)
    Libre.error = 'CarbLens could not get your Libre reading from Google Drive.'
  } finally {
    Libre.busy = false
    libreApply()
    if (state.page === 'settings') { const el = document.getElementById('libreSet'); if (el) el.innerHTML = libreSetBody() }
  }
}
const libreOn = window.libreOn = () => !!Libre.fileId
const libreFresh = () => { const l = Libre.feed && Libre.feed.latest; return l && LibreFeed.isFresh(l.at, Date.now()) ? l : null }
const libreAge = at => { const m = Math.max(0, Math.round((Date.now() - at) / 60000)); return m < 1 ? 'just now' : `${m} min ago` }
// The dose still working that makes filling in a high reading risky, or null.
function libreHold(l) {
  if (!(calcCorrectionDose(l.value) > 0)) return null
  return recentDoses().filter(d => Date.now() - d.at < LIBRE_STACK_MIN * 60000).pop() || null
}

// Bring the open boxes in line with the feed. A number the person typed is never replaced.
function libreApply() {
  const L = state.log, l = libreFresh()
  if ((L.phase === 'input' || L.phase === 'clarifying') && !L.loading && (L.libreAt || !L.currentGlucose)) {
    const inp = document.getElementById('currentGluInput')
    const typing = inp && document.activeElement === inp
    const use = l && (L.libreUse || !libreHold(l)) ? l : null
    if (!typing || (L.libreAt && !use)) {
      const v = use ? use.value : null
      if (v !== L.currentGlucose) { _setGlucose(v); if (inp) inp.value = v || '' }
      L.libreAt = use ? use.at : null
      if (!use) L.libreUse = false
    }
  }
  const line = document.getElementById('libreLine')
  if (line) line.innerHTML = libreLine()
  const c = state.splitCheck
  if (c && !c.at && !c.typed) {
    const was = c.glucose + '|' + c.trend + '|' + c.sensorAt
    libreFillSplit(c)
    const f = document.activeElement, busy = f && /^(INPUT|TEXTAREA)$/.test(f.tagName) && f.id !== 'scGlu'
    if (was !== c.glucose + '|' + c.trend + '|' + c.sensorAt && state.page === 'log' && !busy) render()
  }
}
function libreFillSplit(c) {
  const l = libreFresh()
  c.glucose = l ? String(l.value) : ''
  c.sensorAt = l ? l.at : null
  if (!c.trendPicked) c.trend = l && l.trend ? l.trend.dir : null
}
const _setGlucose = window.setCurrentGlucose
window.setCurrentGlucose = function (v) {
  state.log.libreAt = null; state.log.libreUse = false
  _setGlucose(v)
  const line = document.getElementById('libreLine')
  if (line) line.innerHTML = libreLine()
}
const _openSplit = window.openSplitCheck
window.openSplitCheck = function (id) {
  _openSplit(id)
  if (!libreOn()) return
  libreFillSplit(state.splitCheck)
  if (state.splitCheck.sensorAt) render()
  libreFetch()
}
const _editSplit = window.editSplitGlucose
window.editSplitGlucose = function (v) {
  state.splitCheck.typed = true
  _editSplit(v)
  const el = document.getElementById('libreSplit')
  if (el) el.remove()
}
// A new meal starts from a new reading, not the last meal's.
const _reset = window.resetLog
window.resetLog = function () {
  _reset()
  if (!libreOn()) return
  state.log.currentGlucose = null
  libreApply(); render()
}
// Never dose on a sensor reading that went stale while the page was open.
for (const fn of ['doAnalyze', 'useFavourite']) {
  const orig = window[fn]
  window[fn] = function (...a) {
    const L = state.log
    if (L.libreAt && !LibreFeed.isFresh(L.libreAt, Date.now())) {
      libreApply(); libreFetch()
      if (!L.libreAt) { notify('Your Libre reading is too old now. Check your glucose, then try again.', 'err'); return }
    }
    return orig.apply(this, a)
  }
}

const libreTrend = l => l.trend ? ` <span aria-hidden="true">${l.trend.arrow}</span> ${l.trend.text}` : ''
const librePrick = l => l.value < 70 || (l.trend && /fast/.test(l.trend.text)) ? ' Do a finger-prick to confirm.' : ''
function libreLine() {
  if (!libreOn()) return ''
  const L = state.log, l = libreFresh(), last = Libre.feed && Libre.feed.latest
  if (!l) {
    if (!Libre.feed && !Libre.error) return 'Getting your Libre reading…'
    const why = (Libre.feed && Libre.feed.problem) || Libre.error
    return `<b>No current Libre reading.</b> ${last ? `The last was ${last.value} at ${localStamp(new Date(last.at).toISOString()).slice(0, 10) === today() ? '' : 'an earlier day, '}${fmtTime(new Date(last.at).toISOString())}. ` : ''}${escapeHTML(why)} Enter your glucose yourself. <button class="btn-link" onclick="libreRefresh()">Try again</button>`
  }
  if (L.libreAt) return `From your Libre, ${libreAge(l.at)}${libreTrend(l)}.${librePrick(l)}`
  const hold = !L.currentGlucose && libreHold(l)
  return `Libre: <strong>${l.value}</strong>${libreTrend(l)}, ${libreAge(l.at)}. ${hold ? `Not filled in, because insulin from ${fmtTime(new Date(hold.at).toISOString())} is still working and a correction could stack on it.` : ''}${librePrick(l)} <button class="btn-link" onclick="libreUse()">Use it</button>`
}
window.libreLineHTML = () => `<div class="libre-line" id="libreLine" role="status">${libreLine()}</div>`
window.libreSplitHTML = () => {
  const c = state.splitCheck, l = Libre.feed && Libre.feed.latest
  return c && c.sensorAt && l ? `<p class="set-note" id="libreSplit" style="margin:0">From your Libre, ${libreAge(c.sensorAt)}. Check it matches your Libre app.</p>` : ''
}
window.libreRefresh = () => libreFetch()
window.libreUse = function () {
  const l = libreFresh(), L = state.log
  if (!l) { libreApply(); return }
  L.currentGlucose = null; L.libreUse = true
  if (document.activeElement) document.activeElement.blur()
  libreApply()
}

// History: offer the sensor's own reading from the right moment. One tap, never automatic,
// because these readings feed the suggested carb ratio.
function libreForMeal(m, type) {
  if (!Libre.feed) return null
  const at = new Date(m.timestamp).getTime()
  if (type === 'pre') return LibreFeed.nearest(Libre.feed.readings, at, 15, 5)
  const from = m.splitTakenAt ? new Date(m.splitTakenAt).getTime() : at
  return LibreFeed.nearest(Libre.feed.readings, from + 120 * 60000, 10, 20)
}
window.libreMealHTML = (m, type) => {
  const r = !m[type + 'Glucose'] && libreForMeal(m, type)
  return r ? `<div class="libre-line" onclick="event.stopPropagation()">Libre at ${fmtTime(new Date(r.at).toISOString())}: <strong>${r.value}</strong> <button class="btn-link" onclick="libreSaveMeal('${escapeHTML(m.id)}','${type}')">Use it</button></div>` : ''
}
window.libreSaveMeal = function (id, type) {
  const m = state.meals.find(x => x.id === id), r = m && libreForMeal(m, type)
  if (!r) return
  m[type + 'Glucose'] = { value: r.value, ts: new Date(r.at).toISOString(), source: 'libre' }
  if (type === 'pre') m._editingPre = false; else m._editingPost = false
  computeEffectiveICR(m)
  save(); render()
}
function libreSetBody() {
  const l = Libre.feed && Libre.feed.latest
  const txt = !libreOn() ? 'Not connected yet. CarbLens looks for the Libre file in your Google Drive.'
    : (Libre.feed && Libre.feed.problem) || Libre.error || (l ? `Connected. Last reading ${l.value} mg/dL, ${libreFresh() ? libreAge(l.at) : 'at ' + localStamp(new Date(l.at).toISOString()).replace(/(\d\d)(\d\d)$/, '$1:$2')}.` : 'Connected, waiting for a first reading.')
  return `<p class="set-note" style="margin:0"><b>FreeStyle Libre.</b> ${escapeHTML(txt)}</p><button class="btn-sec" onclick="this.disabled=true;libreRefresh()">Check for a reading</button>`
}
window.libreSettingsHTML = () => `<div id="libreSet" style="display:grid;gap:10px">${libreSetBody()}</div>`

function libreTick(back) {
  if (document.hidden) return
  const l = Libre.feed && Libre.feed.latest, since = Date.now() - Libre.triedAt
  // Not set up: look only when the app is opened. Set up: ask when a newer reading should exist.
  if (back ? since > 20000 : libreOn() && since > 60000 && (!l || Date.now() - l.at > 5 * 60000)) libreFetch()
  libreApply()
}
setInterval(libreTick, 20000)

// Header button: save now
window.syncToDrive = function () {
  if (!Cloud.drive.pending.length) queueDrive('snapshot')
  pumpDrive()
}
window.uploadToDrive = window.syncToDrive
window.maybeAutoBackup = () => {}
window.showiOSHint = () => {}
window.showInstallBanner = () => {}

// ── CSV (shared by export and the Drive sheet) ───────────────
function buildCSV() {
  const esc = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s }
  const header = ['Date', 'Time', 'Meal', 'Carbs (g)', 'Protein (g)', 'Fat (g)', 'Calories', 'Suggested (u)', 'Taken (u)', 'Split', 'Pre-glucose', 'Post-glucose', 'Change', 'ICR']
  const rows = state.meals.map(m => {
    const d = new Date(m.timestamp)
    const delta = (m.preGlucose && m.postGlucose) ? m.postGlucose.value - m.preGlucose.value : ''
    return [d.toLocaleDateString('en-GB'), d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
      m.description || m.nutrition?.mealDescription || '', m.nutrition?.carbs ?? '', m.nutrition?.protein ?? '', m.nutrition?.fat ?? '',
      m.nutrition?.calories ?? '', m.dose?.total ?? '', m.dose?.taken ?? '', m.dose?.split ? 'yes' : 'no',
      m.preGlucose?.value ?? '', m.postGlucose?.value ?? '', delta, '1:' + (m.icr ?? state.settings.icr)].map(esc).join(',')
  })
  return header.map(esc).join(',') + '\n' + rows.join('\n')
}

// ── Downloads: page-started downloads are blocked, so use the capability ──
const _blobs = new Map()
const _cou = URL.createObjectURL.bind(URL)
URL.createObjectURL = o => { const u = _cou(o); if (o instanceof Blob) _blobs.set(u, o); return u }
const _anchorClick = HTMLAnchorElement.prototype.click
HTMLAnchorElement.prototype.click = function () {
  if (!this.download || !/^blob:/.test(this.href)) return _anchorClick.call(this)
  const filename = this.download, href = this.href
  ;(async () => {
    const dl = await cap('downloads')
    if (!dl) { notify('Downloads are not available here. Your data is saved in Google Drive instead.', 'err'); return }
    const blob = _blobs.get(href)
    _blobs.delete(href)
    if (!blob) { notify('Download failed.', 'err'); return }
    const data = /json|csv|html|text/.test(blob.type) ? await blob.text() : blob
    try { await dl.save({ filename, data }) } catch (e) { if (e && e.code !== 'dismissed') notify('Download was not saved.', 'err') }
  })()
}
window.open = () => null   // exportPDF falls back to an HTML file download

// ── Delete with an in-page confirm ───────────────────────────
window.deleteMeal = async function (id) {
  const m = state.meals.find(x => x.id === id)
  if (!m) return
  if (!(await askConfirm('Delete this meal permanently? Its Drive copy is moved to the Drive bin.', 'Delete'))) return
  try { ImageStore.del(id).catch(() => {}) } catch (e) {}
  state.meals = state.meals.filter(x => x.id !== id)
  save(); render(); notify('Meal deleted', 'ok')
}

// ── Import history: old CarbLens backups in Drive, or a JSON file ──
window.importFromDrive = async function () {
  const btn = document.getElementById('importDriveBtn')
  const set = t => { if (btn) btn.textContent = t }
  try {
    set('Looking for your latest backup…')
    const r = await driveCall('search_files', { query: `title contains 'carblens-backup' and trashed = false`, orderBy: 'modifiedTime desc', excludeContentSnippets: true, pageSize: 5 })
    const f = r && r.files && r.files[0]
    if (!f) { notify('No CarbLens backup found in your Drive.', 'err'); set('Import history from Drive'); return }
    const mb = f.fileSize ? (f.fileSize / 1048576).toFixed(1) + ' MB' : ''
    if (!(await askConfirm(`Import "${f.title}" ${mb ? '(' + mb + ')' : ''}? Meals already here are kept; new ones are added.`, 'Import'))) { set('Import history from Drive'); return }
    set('Downloading… this can take a minute')
    const mcp = await cap('mcp')
    const json = JSON.parse(toolFileText(await mcp.callTool(DRIVE, 'download_file_content', { fileId: f.id })))
    await mergeBackup(json, true)
  } catch (e) {
    console.error(e)
    if (e && e.code === 'response_too_large') { notify('That backup is too big to fetch here. Tap "Import from a backup file" and pick it from Google Drive in the file picker.', 'err'); set('Import history from Drive'); return }
    notify('Import from Drive failed: ' + (e.message || e) + '. You can pick the backup file instead.', 'err')
  }
  set('Import history from Drive')
}

async function mergeBackup(d, legacyPhotos) {
  if (!d || !Array.isArray(d.meals)) throw new Error('That file is not a CarbLens backup')
  const existing = new Set(state.meals.map(m => m.id))
  const fresh = d.meals.filter(m => m && m.id && !existing.has(m.id)).map(m => {
    const c = { ...m }
    if (typeof c.imageB64 !== 'string' || c.imageB64.length < 100 || !/^[A-Za-z0-9+/=]+$/.test(c.imageB64.slice(0, 200))) { c.imageB64 = null; c.hasImage = false }
    else c.hasImage = true
    // Photos from the old backups are already in Drive; don't upload them twice.
    if (legacyPhotos && c.imageB64) Cloud.drive.photoFiles[c.id] = 'legacy'
    return c
  })
  state.meals = [...state.meals, ...fresh].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
  if (d.settings && (!Cloud.hadConfig || existing.size === 0)) state.settings = { ...state.settings, ...d.settings }
  if (Array.isArray(d.favourites)) {
    const ids = new Set(state.favourites.map(f => f.id))
    state.favourites = [...state.favourites, ...d.favourites.filter(f => f && !ids.has(f.id))]
  }
  fresh.forEach(m => Cloud.skipDrive.add(m.id))   // covered by the snapshot; no file per old meal
  saveDriveState()
  clearTimeout(_saveTimer); _saveNow(); render()
  queueDrive('snapshot')
  notify(`Imported ${fresh.length} meals${fresh.length ? '' : ' (everything was already here)'}.`, 'ok')
}

window.restoreBackup = function (input) {
  const file = input.files[0]
  if (!file) return
  const reader = new FileReader()
  reader.onload = async e => {
    try {
      const d = JSON.parse(e.target.result)
      if (!(await askConfirm(`Import ${(d.meals || []).length} meals from this file? Meals already here are kept.`, 'Import'))) return
      await mergeBackup(d, false)
    } catch (err) { notify('Could not import: ' + err.message, 'err') }
  }
  reader.readAsText(file)
}

// ── Dictation (SpeechRecognition is blocked in the frame) ────
let _dict = null
cap('dictation').then(d => {
  _dict = d
  if (!d) { document.documentElement.classList.add('no-dictation'); return }
  d.onFinal(({ text }) => {
    const ta = document.getElementById('mealDesc')
    const base = (ta ? ta.value : state.log.description).trim()
    state.log.description = base ? base + ' ' + text : text
    if (ta) ta.value = state.log.description
    updateAnalyzeBtn()
  })
  d.onState(({ state: st }) => {
    _sttListening = st === 'listening'
    const btn = document.getElementById('sttBtn'), icon = document.getElementById('sttIcon')
    if (btn) btn.classList.toggle('listening', _sttListening)
    if (icon) icon.innerHTML = _sttListening ? ICONS.stop : ICONS.mic
  })
})
window.toggleSpeech = function () {
  if (!_dict) { notify('Use the microphone on your keyboard to dictate here.'); return }
  if (_sttListening) { _dict.stop().catch(() => {}); return }
  _dict.start().catch(e => { if (e && e.code === 'not_granted') notify('Microphone permission was declined.', 'err') })
}

// ── Settings panel for AI + backup ───────────────────────────
window.cloudSettingsHTML = function () {
  return `
    <div class="set-sec">
      <div class="set-ttl">Google Drive backup</div>
      <div class="group pad">
        <p class="set-note" style="margin:0">Every meal saves itself to <b>CarbLens › CarbLens Live</b> in your Drive, with its photo, a daily snapshot and a meal log sheet. A copy also stays in your CarbLens storage in Claude.</p>
        <p class="set-note" style="margin:0" id="cloudStatus">${escapeHTML(statusLine())}</p>
        <button class="btn-sec" onclick="syncToDrive()">Save to Drive now</button>
        <button class="btn-sec" id="importDriveBtn" onclick="importFromDrive()">Import history from Drive</button>
        <div class="photo-btn-wrap btn-sec" style="display:flex;align-items:center;justify-content:center">Import from a backup file<input type="file" accept=".json,application/json" onchange="restoreBackup(this)" class="ph-file-inp"></div>
        <div class="row2"><button class="btn-sec" onclick="exportCSV()">CSV</button><button class="btn-sec" onclick="exportPDF()">Report</button></div>
      </div>
    </div>
    <div class="set-sec">
      <div class="set-ttl">Second dose reminder</div>
      <div class="group pad">
        <p class="set-note" style="margin:0">When a dose is split, CarbLens adds a glucose check to your Google Calendar and your phone alerts you when it is due, even with CarbLens closed. Logging or skipping the second dose removes it.</p>
        <button class="btn-sec" id="calTestBtn" onclick="testPhoneReminder()">Send a test reminder</button>
        <p class="set-note" style="margin:0" id="calTestOut" role="status"></p>
      </div>
    </div>
    <div class="set-sec">
      <div class="set-ttl">Meal analysis</div>
      <div class="group pad"><p class="set-note" style="margin:0">Claude Sonnet reads your photos and descriptions using your Claude plan. No API key needed.</p></div>
    </div>`
}

// ── Styles for the additions ─────────────────────────────────
const st = document.createElement('style')
st.textContent = `.cl-modal{position:fixed;inset:0;z-index:500;background:rgba(0,0,0,.55);display:flex;align-items:flex-end;justify-content:center;padding:16px 16px calc(16px + env(safe-area-inset-bottom,0px))}
.cl-modal-box{width:100%;max-width:440px;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:18px}
.cl-modal{animation:fade .2s ease both}.cl-modal-box{animation:sheetUp .32s cubic-bezier(.32,.72,0,1) both}
@keyframes sheetUp{from{transform:translateY(24px);opacity:.4}}
@media (prefers-reduced-motion:reduce){.cl-modal-box{animation:fade .2s ease both}}
.cl-modal-box p{margin:0 0 14px;font-size:16px;line-height:1.45;color:var(--text)}
.cl-modal-row{display:flex;gap:10px}.cl-modal-row .btn-main{flex:1}
.cal-line{font-size:14px;line-height:1.45;color:var(--muted);margin-top:6px}
.cal-line:empty{display:none}.cal-line b{color:var(--danger)}.cal-line .btn-link{display:block}
.libre-line{font-size:14px;line-height:1.45;color:var(--muted);margin-top:-4px}
.libre-line:empty{display:none}.libre-line strong{color:var(--text)}.libre-line b{color:var(--danger)}
.libre-line .btn-link{min-height:40px;padding:0 6px}
.no-dictation #sttBtn{display:none}
.hdr{padding-top:calc(10px + env(safe-area-inset-top,0px))}
.sync-btn{min-width:44px;min-height:40px}
.sync-btn.ok{display:none!important}
@media(max-width:430px){.tagline{display:none}}`
document.head.appendChild(st)

// ── Start ────────────────────────────────────────────────────
setStatus('Connecting…', '')
initCloud()
libreFetch()
document.addEventListener('visibilitychange', () => { if (!document.hidden) { pumpDrive(); calReturn(); libreTick(true) } })
}
