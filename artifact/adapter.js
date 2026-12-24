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
// The newest Sonnet, then the one before it. Asking for a model this account can't use is not an
// error: Claude's standard model answers instead. So after that happens, the next calls today ask for the second.
const CLAUDE_MODELS = ['claude-sonnet-5-6', 'claude-sonnet-5-5']
const LS_MODEL_MISS = 'cl_model_miss'
const claudeModel = () => { let miss = 0; try { miss = +localStorage.getItem(LS_MODEL_MISS) || 0 } catch (e) {} return CLAUDE_MODELS[Date.now() - miss < 12 * 3600000 ? 1 : 0] }
const modelName = id => id.replace(/^claude-(\w)(\w*)-(\d+)-(\d+)$/, (_, a, b, x, y) => `${a.toUpperCase()}${b} ${x}.${y}`)
// Says which model counted a meal. Meals from before this was kept show nothing.
window.modelLineHTML = m => m.model ? `<p class="set-note" style="margin:0">${m.model === 'standard' ? "Counted by Claude's standard model, because the chosen Sonnet wasn't available." : `Counted by Claude ${escapeHTML(modelName(String(m.model)))}.`}</p>` : ''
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
// Opens a sheet and resolves the value picked, or `none` on Cancel, Escape or a tap outside.
function askSheet(msg, buttons, none, column) {
  return new Promise(resolve => {
    const wrap = document.createElement('div'), before = document.activeElement
    wrap.className = 'cl-modal'
    wrap.innerHTML = `<div class="cl-modal-box" role="dialog" aria-modal="true" aria-label="Please confirm" tabindex="-1"><p></p><div class="cl-modal-row${column ? ' col' : ''}">${buttons.map(([, , cls]) => `<button class="${cls}"></button>`).join('')}</div></div>`
    const box = wrap.firstChild, btns = [...wrap.querySelectorAll('button')]
    wrap.querySelector('p').textContent = msg
    btns.forEach((b, i) => { b.textContent = buttons[i][1] })
    let done = false
    const close = v => {
      if (done) return
      done = true
      document.removeEventListener('keydown', key, true)
      wrap.classList.add('out'); setTimeout(() => wrap.remove(), 160)
      if (before && before.isConnected && before.focus) before.focus({ preventScroll: true })
      resolve(v)
    }
    const key = e => {
      if (e.key === 'Escape') { e.preventDefault(); close(none); return }
      if (e.key !== 'Tab') return
      const at = btns.indexOf(document.activeElement), next = e.shiftKey ? (at <= 0 ? btns.length - 1 : at - 1) : (at + 1) % btns.length
      e.preventDefault(); btns[next].focus()
    }
    btns.forEach((b, i) => { b.onclick = () => close(buttons[i][0]) })
    wrap.addEventListener('click', e => { if (e.target === wrap) close(none) })
    document.addEventListener('keydown', key, true)
    document.body.appendChild(wrap)
    box.focus({ preventScroll: true })      // the sheet itself, so Enter can't confirm by accident
  })
}
window.askConfirm = (msg, okLabel) => askSheet(msg, [[false, 'Cancel', 'btn-sec'], [true, okLabel || 'OK', 'btn-main' + (/^(Delete|Remove)/.test(okLabel || '') ? ' danger-b' : '')]], false)
// A question with more than one answer. Resolves the value picked, or null on Cancel.
window.askChoice = (msg, choices) => askSheet(msg, [...choices, [null, 'Cancel', 'btn-sec']], null, true)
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
  const model = claudeModel(), opts = { model, modelTier: 'default', cache: false }
  if (images.length) opts.images = images
  let res
  try { res = await sample(texts.join('\n\n') + '\n\nReply with the JSON or text requested only.', opts) }
  catch (e) {
    if (e && e.code === 'not_granted') throw new Error('CarbLens needs permission to ask Claude. Tap Analyse again and allow it.')
    if (e && e.code === 'rate_limited') throw new Error('You have hit your Claude usage limit for now. Try again later.')
    throw new Error('Claude could not analyse this: ' + ((e && e.message) || e))
  }
  window.answeredBy = (res && res.modelApplied) || 'standard'
  if (window.answeredBy === 'standard' && model === CLAUDE_MODELS[0]) try { localStorage.setItem(LS_MODEL_MISS, Date.now()) } catch (e) {}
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
  settingsPaint()
}
function statusLine() {
  const n = Cloud.drive.pending.length
  const last = Cloud.drive.lastOk ? new Date(Cloud.drive.lastOk).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'never'
  return `Last saved to Drive: ${last}${n ? ` · ${n} change${n > 1 ? 's' : ''} waiting` : ''}${Cloud.statusKind === 'err' ? `. Not saving right now: ${Cloud.status === 'Drive error' ? Cloud.why : 'CarbLens could not reach its storage. Reopen it to try again.'}` : ''}`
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
    Glu.loading = Promise.all([glucoseLoad(), eventsLoad()])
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
  stampContext()
  logSettings()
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
    Cloud.db.doc('config/main').set({ json: cfg }).catch(e => { if (Cloud.configJSON === cfg) Cloud.configJSON = ''; console.error('config write failed', e); setStatus('Not saved', 'err'); notify('Your settings were not saved to CarbLens storage. Check your connection, then change something or reopen CarbLens to try again.', 'err') })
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
  await Glu.loading            // a snapshot taken at start-up waits for the stored readings
  data.glucose = GlucoseLab.slice(Glu.log, Date.now() - 30 * 86400000, Date.now())
  data.events = Ev.list.slice()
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
    Cloud.why = why
    setStatus('Drive error', 'err')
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
    glucoseAdd(feed.readings)
    sensorSeen(feed.sensorStart)
    glucoseCatchUp(feed.readings)
    try { localStorage.setItem(LS_LIBRE, Libre.fileId) } catch (e) {}
  } catch (e) {
    console.error('CarbLens: Libre feed failed', e)
    Libre.error = 'CarbLens could not get your Libre reading from Google Drive.'
  } finally {
    Libre.busy = false
    libreApply()
    settingsPaint()
  }
}
const libreOn = window.libreOn = () => !!Libre.fileId
const libreFresh = () => { const l = Libre.feed && Libre.feed.latest; return l && LibreFeed.isFresh(l.at, Date.now()) ? l : null }
const TYPED_FRESH_MS = LibreFeed.FRESH_MIN * 60000
const typedOld = L => !!(L.currentGlucose && !L.libreAt && L.typedAt && Date.now() - L.typedAt > TYPED_FRESH_MS)
const libreAge = at => { const m = Math.max(0, Math.round((Date.now() - at) / 60000)); return m < 1 ? 'just now' : `${m} min ago` }
// Bring the open boxes in line with the feed. A number the person typed is never replaced.
function libreApply() {
  const L = state.log, l = libreFresh()
  // A number typed a while ago is not a reading for the next meal.
  if (L.phase === 'input' && !L.loading && typedOld(L) && !/^(currentGluInput)$/.test(document.activeElement?.id || '')) {
    const inp = document.getElementById('currentGluInput')
    _setGlucose(null); if (inp) inp.value = ''
  }
  if ((L.phase === 'input' || L.phase === 'clarifying') && !L.loading && (L.libreAt || !L.currentGlucose)) {
    const inp = document.getElementById('currentGluInput')
    const typing = inp && document.activeElement === inp
    const use = l
    if (!typing || (L.libreAt && !use)) {
      const v = use ? use.value : null
      if (v !== L.currentGlucose) { _setGlucose(v); if (inp) inp.value = v || '' }
      L.libreAt = use ? use.at : null
    }
  }
  const line = document.getElementById('libreLine')
  if (line) line.innerHTML = libreLine()
  foodGluPaint()
  doseGluPaint()
  sportPaint()
  // A reading that arrives, or goes stale, changes what the top of Now shows.
  const day = document.getElementById('day')
  if (day && day.dataset.at !== String(l ? l.at : '')) dayPaint()
  const c = state.splitCheck
  if (c && !c.at && !c.typed) {
    const was = c.glucose + '|' + c.trend + '|' + c.sensorAt
    libreFillSplit(c)
    const f = document.activeElement, busy = f && /^(INPUT|TEXTAREA)$/.test(f.tagName) && f.id !== 'scGlu'
    if (was !== c.glucose + '|' + c.trend + '|' + c.sensorAt && (state.page === 'now' || state.page === 'log') && !busy) render()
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
  state.log.libreAt = null
  state.log.typedAt = Date.now()
  _setGlucose(v)
  sportPaint()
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
      const asked = L.phase === 'clarifying'
      libreApply(); libreFetch()
      // The questions screen has no box to type in. The dose then says it has no reading, and takes one there.
      if (!L.libreAt && !asked) { notify('Your Libre reading is too old now. Check your glucose, then try again.', 'err'); return }
    }
    return orig.apply(this, a)
  }
}

const libreTrend = l => l.trend ? ` <span aria-hidden="true">${l.trend.arrow}</span> ${l.trend.text}` : ''
function libreLine() {
  if (!libreOn()) return ''
  const L = state.log, l = libreFresh(), last = Libre.feed && Libre.feed.latest
  if (!l) {
    if (!Libre.feed && !Libre.error) return 'Getting your Libre reading…'
    const why = (Libre.feed && Libre.feed.problem) || Libre.error
    return `<b>No current Libre reading.</b> ${last ? `The last was ${last.value} at ${localStamp(new Date(last.at).toISOString()).slice(0, 10) === today() ? '' : 'an earlier day, '}${fmtTime(new Date(last.at).toISOString())}. ` : ''}${escapeHTML(why)} Enter your glucose yourself. <button class="btn-link" onclick="libreRefresh()">Try again</button>`
  }
  if (L.libreAt) return `From your Libre, ${libreAge(l.at)}${libreTrend(l)}.`
  return `Libre: <strong>${l.value}</strong>${libreTrend(l)}, ${libreAge(l.at)}. <button class="btn-link" onclick="libreUse()">Use it</button>`
}
window.libreLineHTML = () => `<div class="libre-line" id="libreLine" role="status">${libreLine()}</div>`
// Food uses the sensor reading without showing it here: Now and the dose do. The box to
// type one appears only when there is no fresh sensor reading, or a typed number is in use.
const foodGluMode = () => {
  const L = state.log
  if (L.libreAt && LibreFeed.isFresh(L.libreAt, Date.now())) return 'sensor'
  return !L.currentGlucose && libreOn() && !Libre.feed && !Libre.error ? 'waiting' : 'box'
}
const foodGluInner = m => m === 'sensor' ? '' : (m === 'box' ? glucoseCardHTML() : '') + libreLineHTML()
window.foodGlucoseHTML = () => { const m = foodGluMode(); return `<div class="food-glu" id="foodGlu" data-mode="${m}">${foodGluInner(m)}</div>` }
function foodGluPaint() {
  const el = document.getElementById('foodGlu'), m = foodGluMode()
  if (!el || el.dataset.mode === m || el.contains(document.activeElement)) return
  el.dataset.mode = m; el.innerHTML = foodGluInner(m)
}
// Where the glucose behind the dose on screen came from, how old it is, and whether a newer one is in.
window.glucoseSource = function () {
  const L = state.log, at = L.libreAt || L.typedAt, l = libreFresh()
  if (!at) return { text: 'The number you entered.' }
  const old = Date.now() - at > TYPED_FRESH_MS, mins = Math.round((Date.now() - at) / 60000)
  const age = mins < 60 ? libreAge(at) : `at ${fmtTime(new Date(at).toISOString())}`
  return { text: `${L.libreAt ? 'From your Libre' : 'Entered by you'}, ${age}.`, old, newer: old && l && l.at > at ? l.value : null }
}
function doseGluPaint() {
  const el = document.getElementById('doseGlu'), L = state.log
  const meal = el && !L.editGlucose && state.meals.find(m => m.id === L.currentMealId)
  if (!meal) return
  const html = doseGlucoseHTML(meal)
  if (el._html !== html) { el.outerHTML = html; document.getElementById('doseGlu')._html = html }
}
window.useNewerGlucose = function () {
  const L = state.log, l = libreFresh()
  if (!l) { render(); return }
  _setGlucose(l.value); L.libreAt = l.at
  redoseForGlucose()
}
window.libreSplitHTML = () => {
  const c = state.splitCheck, l = Libre.feed && Libre.feed.latest
  return c && c.sensorAt && l ? `<p class="set-note" id="libreSplit" style="margin:0">From your Libre, ${libreAge(c.sensorAt)}. Check it matches your Libre app.</p>` : ''
}
window.libreRefresh = () => libreFetch()
window.libreUse = function () {
  const l = libreFresh(), L = state.log
  if (!l) { libreApply(); return }
  L.currentGlucose = null
  if (document.activeElement) document.activeElement.blur()
  libreApply()
}

function libreSetBody() {
  const l = Libre.feed && Libre.feed.latest
  const txt = !libreOn() ? 'Not connected yet. CarbLens looks for the Libre file in your Google Drive.'
    : (Libre.feed && Libre.feed.problem) || Libre.error || (l ? `Connected. Last reading ${l.value} mg/dL, ${libreFresh() ? libreAge(l.at) : 'at ' + localStamp(new Date(l.at).toISOString()).replace(/(\d\d)(\d\d)$/, '$1:$2')}.` : 'Connected, waiting for a first reading.')
  return `<p class="set-note" style="margin:0">${escapeHTML(txt)}</p><button class="btn-sec" onclick="this.disabled=true;libreRefresh()">Check for a reading</button>`
}

function libreTick(back) {
  if (document.hidden) return
  const l = Libre.feed && Libre.feed.latest, since = Date.now() - Libre.triedAt
  if (Date.now() - Whoop.triedAt > (back || Whoop.fileId ? 10 : 600) * 60000) whoopFetch()
  // Not set up: look only when the app is opened. Set up: ask when a newer reading should exist.
  if (back ? since > 20000 : libreOn() && since > 60000 && (!l || Date.now() - l.at > 5 * 60000)) libreFetch()
  libreApply()
}
setInterval(libreTick, 20000)

// ── Glucose log: every sensor reading, kept for good ─────────
// One database document per UTC day under glucose/. Drive gets it in the daily snapshot,
// and libre/Code.gs keeps monthly files there that fill any days the app wasn't opened.
// ── Sport: plan it, check on it, see what it did ─────────────
// A session is an `exercise` event: { at, amount (minutes), sports: [{id, minutes}], level,
// active, whoop: [...], hr: [[ms, bpm]] }. The advice comes from SportLab.check. It is shown,
// never acted on: carbs and insulin count only once the person logs them.
const Whoop = { fileId: '', feed: null, busy: false, triedAt: 0 }
const sportSelect = (v, on) => `<select aria-label="Sport" onchange="${on}">${Object.entries(SportLab.SPORTS).map(([k, s]) => `<option value="${k}"${k === v ? ' selected' : ''}>${s.name}</option>`).join('')}</select>`
const sportActive = t => DoseMath.activeInsulin(state.meals.flatMap(m => DoseMath.dosesOf(m)).filter(d => d.units > 0 && d.at <= t), t)
const sessions = () => Ev.list.filter(e => e.kind === 'exercise')
const endOf = e => e.at + e.amount * 60000
// The session to show on Now: running or next first, then one that just ended.
const currentSession = () => {
  const now = Date.now(), all = sessions()
  return all.filter(e => endOf(e) > now).sort((a, b) => a.at - b.at)[0] || all.filter(e => now - endOf(e) < 12 * 3600000)[0] || null
}

// The glucose to judge by: a fresh sensor reading, or a number typed in the last 10 minutes.
function sportReading() {
  const L = state.log, l = libreFresh(), now = Date.now()
  if (L.currentGlucose && !L.libreAt && L.typedAt && now - L.typedAt < 10 * 60000) return { value: Number(L.currentGlucose), trend: state.sportTrend || null, typed: true }
  if (l) return { value: l.value, trend: trendKey(l) || state.sportTrend || null, at: l.at, typed: !l.trend }
  return { value: null, trend: null, typed: true }
}
const trendKey = l => l.trend ? l.trend.text.replace(' ', '-') : null

function sportAdvice(s) {
  const now = Date.now(), r = sportReading(), set = state.settings
  const phase = now < s.at ? 'before' : now < endOf(s) ? 'during' : 'after'
  const effort = Math.max(0, SportLab.EFFORTS.indexOf(s.level)), sports = (s.sports || [{ id: 'other', minutes: s.amount }]).map(x => ({ ...x, effort: x.effort == null ? effort : x.effort })), active = sportActive(Math.max(now, s.at)), activeNow = sportActive(now)
  const last = GlucoseLab.slice(Glu.log, now - 86400000, now)
  const lowest24 = last.length ? Math.min(...last.map(p => p[1])) : null
  if (phase === 'after') return { phase, effort, s, active }
  const left = (endOf(s) - Math.max(now, s.at)) / 60000, carry = SportLab.carry(sports, active, left), first = carry.rows[0] ? sports.find(x => x.id === carry.rows[0].id) : sports[0]
  // Insulin working now counts, even if less will be left at the start.
  const c = SportLab.check({ phase, glucose: r.value, trend: r.trend, active: activeNow, lowest24, isf: clampNum(set.isf, 5, 300, 40), icr: clampNum(set.icr, 1, 150, 10), effort: first.effort, minutes: left, weights: sports.every(x => x.id === 'gym'), target: clampNum(set.targetGlucose, 40, 400, 100), increment: Number(set.doseIncrement) === 0.5 ? 0.5 : 1 })
  return { phase, effort, s, r, c, active, activeNow, lowest24, carry, early: s.at - now > 25 * 60000, far: s.at - now > 2 * 3600000 }
}
const g2 = c => `${c[0]} to ${c[1]} g`
function sportAdviceHTML(s) {
  const a = sportAdvice(s)
  if (a.phase === 'after') return afterHTML(s, a)
  const { c, r } = a, during = a.phase === 'during', li = [], why = []
  let head = '', bad = false
  const when = a.early ? 'just before you start' : 'now'
  if (a.far && !(r.value && r.value < 70)) {
    head = `Check here from ${hhmm(s.at - 45 * 60000)}`
    li.push('It is too early to say what you will need. A normal meal more than 90 minutes before the start leaves less insulin working while you play.')
  } else if (c.action === 'ask') {
    head = c.why === 'glucose' ? state.log.phase === 'input' ? 'Enter your glucose above' : 'No fresh reading. Finish logging your meal, then enter your glucose' : 'Which way is your arrow?'
  } else if (c.action === 'stop') {
    head = during ? 'Stop. You are very low' : 'Treat the low. Skip this one'; bad = true
    li.push(`Take <b>${g2(c.carbs)} of fast carbs</b> now and check again in 15 minutes. Repeat if you are still under 70.`, 'After a reading under 54, guidance is not to go back to sport in this session.')
  } else if (c.action === 'treat') {
    head = during ? 'Stop and treat the low' : 'Treat the low first'; bad = true
    li.push(`Take <b>${g2(c.carbs)} of fast carbs</b> now and check again in 15 minutes.`, `${during ? 'Go back' : 'Start'} only once you are 90 or above with a level or rising arrow.`)
  } else if (c.action === 'wait') {
    head = `Take ${g2(c.carbs)} of fast carbs, then wait`
    li.push(`${during ? 'Pause until' : 'Start once'} you are 90 or above with a level or rising arrow. Check in 15 minutes.`)
  } else if (c.action === 'eat') {
    const later = a.carry.rows.reduce((t, x) => t + x.grams, 0)
    head = `Take ${g2(c.carbs)} of carbs ${during ? 'now' : when}, then about ${later} g ${during ? 'over the rest' : 'as you play'}`
    li.push('No insulin for these carbs.')
    why.push({ insulin: `About ${Math.round(a.activeNow * 10) / 10} u of insulin is still working, and sport makes it act harder.`, 'recent-low': `You were at ${a.lowest24} in the last 24 hours, which makes another low during sport more likely.`, dropping: `You are at ${r.value} but dropping.` }[c.why] || `${r.value} leaves little room for the drop that sport brings.`)
  } else if (c.action === 'high') {
    head = during ? 'High. No insulin while you play' : c.units ? `High. Consider ${c.units} u, half a usual correction` : 'High. No extra insulin'
    li.push('<b>First:</b> if you can\'t explain the high, or you feel unwell, check your ketones. At 1.5 or above, don\'t play.')
    li.push(during ? 'Drink water, keep it gentle and check again in 30 minutes.' : c.units ? 'No carbs. Sport will make this insulin act harder, so don\'t round it up. Log it if you take it.' : c.why === 'insulin' ? 'The insulin still working, plus the sport, should bring you down. No carbs.' : 'You are already coming down, or too close for half a correction. No carbs.')
  } else {
    head = during ? 'You are fine to carry on' : 'No carbs and no insulin needed'
    li.push(c.why === 'weights' ? 'Weights often push glucose up, so you can start from here. Check again in 30 minutes.' : c.why === 'rising' ? `You are at ${r.value} and rising. Check again in 15 to 20 minutes.` : during ? `You are at ${r.value}. Look again in 30 minutes.` : r.value > 180 ? 'Sport should bring this down, so don\'t correct it first.' : 'You are in a good place to start.')
  }
  const needTrend = !a.far && r.value && r.typed && r.value >= 70
  // What to eat for it. Playing can run on a banana or dates. A low or a quick drop needs sugar that acts in minutes.
  const foods = (g, list) => SportLab.portions(g, list).map(o => `${o.text} (${o.grams} g)`).join(', ').replace(/, ([^,]*)$/, ' or $1')
  const low = c.action === 'stop' || c.action === 'treat' || c.action === 'wait', quick = low || c.why === 'dropping' || r.trend === 'falling-fast'
  const food = []
  if (c.carbs && !a.far && c.action !== 'ask') food.push(quick ? `<b>Fast sugar only:</b> ${foods((c.carbs[0] + c.carbs[1]) / 2, SportLab.FAST)}. A banana or a bar acts too slowly ${low ? 'for a low' : 'when you are dropping'}.` : `<b>Now:</b> ${foods((c.carbs[0] + c.carbs[1]) / 2, SportLab.FUEL)}.`)
  let nums = ''
  if (a.far || (c.action !== 'ask' && c.action !== 'stop')) {
    if (!during && a.early && !a.far) li.push(`Check again at <b>${hhmm(s.at - 15 * 60000)}</b>. This updates with your reading.`)
    const parts = a.carry.rows.map(x => `<b>${x.grams} g</b> over ${span(x.minutes)} of ${SportLab.SPORTS[x.id].name.split(',')[0].toLowerCase()}`).join(', then ')
    const mins = a.carry.rows.reduce((t, x) => t + x.minutes, 0), cell = (k, v, sub) => `<div><span>${k}</span><b>${v}</b><small>${sub}</small></div>`
    // The three numbers to act on. The reasons sit underneath for when they are wanted.
    const hourly = mins >= 20 ? Math.round(a.carry.rows.reduce((t, x) => t + x.grams, 0) / (mins / 60) / 5) * 5 : 0
    if (hourly >= 10 && c.action !== 'treat') food.push(`<b>Each hour:</b> ${foods(hourly, SportLab.FUEL)}.`)
    if (a.carry.total > 0) why.push(`To carry ${a.carry.total} g: ${foods(a.carry.total, SportLab.FUEL)}. Keep glucose tablets or juice on you as well, because for a low only fast sugar acts in time.`, 'The grams are typical values. Check the label on drinks and bars.')
    if (a.carry.total > 0 && c.action !== 'treat') nums = `<div class="imp-n sp-n">${a.far ? '' : cell('Now', c.carbs ? `${c.carbs[0]}–${c.carbs[1]} g` : '0 g', c.carbs ? 'of carbs' : 'no carbs needed')}${mins >= 20 ? cell('Each hour', `${hourly} g`, during ? 'for the rest' : 'while you play') : ''}${cell(during ? 'Still to take' : 'Take with you', `${a.carry.total} g`, 'of fast carbs')}</div>`
    why.push(during ? `For the rest, plan on about ${parts}.` : `While you play, plan on about ${parts}.`, 'That is a starting point. Look at your arrow every 20 to 30 minutes and open this again: skip the carbs if you are rising or above 180.')
    const own = ownNeed(s)
    if (own) why.push(`In your last ${own.n} sessions of this, you needed about <b>${own.g} g an hour</b> to stay level.`)
  }
  return `${needTrend ? `<div class="seg" role="group" aria-label="Arrow">${[['falling', '↘ ↓'], ['steady', '→'], ['rising', '↗ ↑']].map(([k, t]) => `<button class="${state.sportTrend === k ? 'on' : ''}" aria-pressed="${state.sportTrend === k}" aria-label="${k}" onclick="pickSportTrend('${k}')">${t}</button>`).join('')}</div>` : ''}
    <h4${bad ? ' class="bad"' : ''}>${head}</h4>
    ${nums}
    ${li.length || food.length ? `<ul>${[...li, ...food].map(x => `<li>${x}</li>`).join('')}</ul>` : ''}
    ${why.length ? `<details class="notes"><summary>Why, and what to watch</summary><ul style="padding-bottom:12px">${why.map(x => `<li>${x}</li>`).join('')}</ul></details>` : ''}
    ${r.value ? `<span class="sp-src">${r.value} mg/dL${r.trend ? ', ' + r.trend.replace('-', ' ') : ''}${r.at ? ', ' + libreAge(r.at) : ', typed'}</span>` : ''}
    ${c.carbs && !s.draft && !(a.far && r.value >= 70) ? `<button class="btn-sec" onclick="logSportCarbs(${c.carbs[0]})">Log carbs taken</button>` : ''}`
}
function afterHTML(s, a) {
  const since = (Date.now() - endOf(s)) / 60000, li = []
  if (since < SportLab.NEAR_MIN) li.push(`For a meal before <b>${hhmm(endOf(s) + SportLab.NEAR_MIN * 60000)}</b>, guidance is to take about half the usual dose.`)
  li.push(`Lows can come 6 to 15 hours later. Set your Libre low alarm to <b>80</b> tonight.`)
  return `${sessionResultHTML(s)}<ul>${li.map(x => `<li>${x}</li>`).join('')}</ul>`
}
window.pickSportTrend = k => { state.sportTrend = k; sportPaint() }
window.logSportCarbs = g => { openEvent('carbs'); state.ev.amount = g; render(); const el = document.getElementById('evAmount'); if (el) { el.scrollIntoView({ block: 'center' }); el.focus() } }

// Repaint the advice only, so a form being filled in is never disturbed.
const drafting = () => state.sport && state.page === 'log' && state.logTab === 'sport'
function sportPaint() {
  const el = document.getElementById('sportAdvice'), s = drafting() ? draftSession() : currentSession()
  if (!el || !s) return
  const open = !!el.querySelector('details[open]')      // keep the reasons open across a repaint
  el.innerHTML = sportAdviceHTML(s)
  if (open) { const d = el.querySelector('details'); if (d) d.open = true }
}

// The form
const draftSession = () => {
  const c = state.sport, mins = c.sports.reduce((t, s) => t + (parseFloat(s.minutes) || 0), 0)
  return { at: startOf(c), amount: Math.max(1, mins), sports: c.sports.map(s => ({ id: s.id, minutes: parseFloat(s.minutes) || 0, effort: c.picked ? SportLab.EFFORTS.indexOf(c.level) : SportLab.SPORTS[s.id].effort })), level: c.level, draft: true }
}
function startOf(c) {
  const m = /^(\d\d):(\d\d)/.exec(c.time || ''), now = Date.now()
  if (!m || !c.touched) return now + 60000
  const d = new Date(now); d.setHours(+m[1], +m[2], 0, 0)
  if (d.getTime() < now - 3 * 3600000) d.setDate(d.getDate() + 1)      // well past: they mean tomorrow
  return d.getTime()
}
const usualEffort = c => SportLab.EFFORTS[Math.max(...c.sports.map(s => SportLab.SPORTS[s.id].effort))]
const PAST = `<button class="btn-link" style="justify-self:start" onclick="openEvent('exercise')">Log a sport you already played</button>`
// The session being played, coming up or just finished: shown on Now.
window.sportNowHTML = function () {
  const s = currentSession()
  if (!s) return ''
  const now = Date.now(), phase = now < s.at ? 'before' : now < endOf(s) ? 'during' : 'after'
  return `<section class="card sc" aria-label="Sport">
      <div class="ins-row-h" style="margin:0"><b>${escapeHTML(evName(s))}</b><span class="lbl">${phase === 'before' ? 'at ' + hhmm(s.at) : phase === 'during' ? 'until ' + hhmm(endOf(s)) : 'ended ' + hhmm(endOf(s))}</span></div>
      <div class="sp-adv" id="sportAdvice">${sportAdviceHTML(s)}</div>
      <div class="row2">${phase === 'before' ? `<button class="btn-sec" onclick="moveSession('${escapeHTML(s.id)}','start')">Starting now</button>` : phase === 'during' ? `<button class="btn-sec" onclick="moveSession('${escapeHTML(s.id)}','end')">Finished</button>` : `<button class="btn-sec" onclick="openSport()">Plan another</button>`}<button class="btn-sec" onclick="removeEvent('${escapeHTML(s.id)}')">Remove</button></div>
    </section>`
}
// The Sport tab: the plan form, or the session it would clash with first.
window.sportHTML = function () {
  const c = state.sport
  if (!c) return `${sportNowHTML()}<button class="btn-sec" style="min-height:48px" onclick="openSport()">Plan another sport</button>${PAST}`
  return `<section class="card sc enter" aria-label="Plan sport">
      <div class="ins-row-h" style="margin:0"><b>Plan sport</b><button class="btn-link" onclick="closeSport()">Close</button></div>
      <div class="sp-list">${c.sports.map((s, i) => `<div class="sp-row">${sportSelect(s.id, `setSport(${i},this.value)`)}<span class="sp-unit"><input type="number" inputmode="numeric" min="5" max="600" aria-label="Minutes" value="${escapeHTML(String(s.minutes))}" oninput="state.sport.sports[${i}].minutes=this.value;sportPaint()"><i>min</i></span>${c.sports.length > 1 ? `<button class="btn-link" onclick="dropSport(${i})" aria-label="Remove this sport">${ICONS.x}</button>` : '<span></span>'}</div>`).join('')}</div>
      <button class="btn-link" style="justify-self:start" onclick="addSport()">Add another sport</button>
      <label class="io-time"><span>Starts at</span><input id="spTime" type="time" value="${escapeHTML(c.time)}" oninput="state.sport.time=this.value;state.sport.touched=true;sportPaint()"></label>
      <div class="seg" role="group" aria-label="How hard">${SportLab.EFFORTS.map(l => `<button class="${c.level === l ? 'on' : ''}" aria-pressed="${c.level === l}" onclick="state.sport.level='${l}';state.sport.picked=true;render()">${l}</button>`).join('')}</div>
      <div class="sp-adv" id="sportAdvice" aria-live="polite">${sportAdviceHTML(draftSession())}</div>
      <button class="btn-main" onclick="saveSport()">Save plan</button>
      <details class="notes"><summary>Where this comes from</summary><p class="set-note">Glucose limits and carbs by arrow follow the EASD and ISPAD position statement on sensors and exercise (Moser, 2020). Carbs per hour and meal dose cuts follow the Lancet consensus on exercise in type 1 diabetes (Riddell, 2017). CarbLens then adjusts the first amount for the sport, its length and your own carb ratio and correction factor, and keeps it between 10 and 35 g. These are averages. Your own sessions show what fits you, so go through them with your diabetes team.</p></details>
    </section>${PAST}`
}
// Opening the Sport tab starts a plan, unless one is already coming up or running.
window.prepSport = function () {
  const s = currentSession()
  if (state.sport) { if (!state.sport.touched) state.sport.time = hhmm(Date.now()) } else if (!s || endOf(s) < Date.now()) openSport()
}
window.openSport = function () {
  const last = sessions().find(e => e.sports && !String(e.id).startsWith('whoop-'))
  state.sport = { sports: last ? last.sports.map(s => ({ ...s })) : [{ id: 'golf', minutes: 60 }], time: hhmm(Date.now()), touched: false, level: last ? last.level : null }
  if (!state.sport.level) state.sport.level = usualEffort(state.sport)
  render(); libreFetch()
}
window.closeSport = () => { state.sport = null; nav('now') }
const sportChanged = () => { if (!state.sport.picked) state.sport.level = usualEffort(state.sport); render() }
window.setSport = (i, id) => { state.sport.sports[i].id = id; sportChanged() }
window.addSport = () => { state.sport.sports.push({ id: 'cricket', minutes: 60 }); sportChanged() }
window.dropSport = i => { state.sport.sports.splice(i, 1); sportChanged() }
window.saveSport = function () {
  const c = state.sport, d = draftSession()
  if (d.sports.some(s => !(s.minutes >= 5 && s.minutes <= 600))) { notify('Enter how many minutes for each sport.', 'err'); return }
  const a = sportAdvice(d), now = Date.now()
  const at = c.touched ? d.at : now
  const e = {
    id: crypto.randomUUID(), kind: 'exercise', at, amount: d.amount, sports: d.sports, level: d.level, loggedAt: new Date(now).toISOString(),
    active: Math.round(sportActive(Math.min(at, now)) * 10) / 10,
    plan: { at, minutes: d.amount, glucose: a.r ? a.r.value : null, trend: a.r ? a.r.trend : null, action: a.c ? a.c.action : null, carbs: a.c ? a.c.carbs : null, units: a.c ? a.c.units : 0 }
  }
  state.sport = null
  state.just = { id: e.id, at: now }
  putEvent(e).then(() => { queueDrive('snapshot'); notify('Sport saved', 'ok') }, err => {
    console.error('sport write failed', err)
    Ev.list = Ev.list.filter(x => x.id !== e.id); Ev.rev++
    if (!state.sport) state.sport = c
    openLog('sport'); notify('Not saved. Check your connection and try again.', 'err')
  })
  nav('now')
}
function changeSession(e, x) {
  const next = { ...e, ...x }
  return putEvent(next).then(() => { queueDrive('snapshot'); return next }, err => {
    console.error('session write failed', err)
    Ev.list = Ev.list.map(o => o.id === e.id ? e : o); Ev.rev++
    render(); notify('Not saved. Check your connection and try again.', 'err'); return null
  })
}
window.moveSession = function (id, what) {
  const e = Ev.list.find(x => x.id === id), now = Date.now()
  if (!e) return
  changeSession(e, what === 'start' ? { at: now, active: Math.round(sportActive(now) * 10) / 10 } : { amount: Math.max(1, Math.round((now - e.at) / 60000)) })
  render()
}

// ── How a session went ──
function sessionOutcome(e) {
  if (!Glu.log.length) return null
  const from = e.at - 30 * 60000, end = endOf(e)
  const carbs = Ev.list.reduce((t, x) => t + ((x.kind === 'carbs' || x.kind === 'low') && x.at >= from && x.at <= end ? x.amount || 0 : 0), 0)
  return SportLab.result(Glu.log, { at: e.at, until: end, carbs }, Date.now(), GlucoseLab.near, GlucoseLab.slice)
}
// What this mix of sports has needed before. A meal or injection close to it would hide the answer.
function ownNeed(s) {
  const key = e => (e.sports || []).map(x => x.id).sort().join('+'), all = []
  for (const e of sessions()) {
    if (e.id === s.id || key(e) !== key(s) || endOf(e) > Date.now()) continue
    if (state.meals.some(m => eventAt(m) > e.at - 2 * 3600000 && eventAt(m) < endOf(e))) continue
    const g = SportLab.neededPerHour(sessionOutcome(e), e.amount, isfNow(), clampNum(state.settings.icr, 1, 150, 10))
    if (g != null) all.push(g)
    if (all.length === 6) break
  }
  return all.length >= 3 ? { n: all.length, g: Math.max(0, Math.round(GlucoseLab.median(all))) } : null
}
function sessionResultHTML(e) {
  const r = sessionOutcome(e), w = e.whoop || []
  const cell = (k, v, sub, low) => `<div><span>${k}</span><b${low ? ' class="lo"' : ''}>${v}</b><small>${sub}</small></div>`
  const from = e.at - 30 * 60000, to = Math.max(endOf(e) + 30 * 60000, Math.min(Date.now(), endOf(e) + 2 * 3600000)), play = [e.at, endOf(e)]
  const strain = w.length ? Math.max(...w.map(x => x.strain || 0)) : 0, avgs = w.filter(x => x.avg), hardest = Math.max(0, ...w.map(x => x.max || 0))
  const mins = avgs.reduce((t, x) => t + x.end - x.start, 0), avg = mins ? Math.round(avgs.reduce((t, x) => t + x.avg * (x.end - x.start), 0) / mins) : 0
  return `<div class="imp">
      ${r ? `<div class="imp-n">${cell('Start', r.start, 'mg/dL', r.start < 70)}${cell('End', r.end, 'after ' + span(e.amount), r.end < 70)}${cell('Lowest', r.low, 'at ' + hhmm(r.lowAt), r.low < 70)}${cell('Since', r.after == null ? '–' : r.after, r.after == null ? 'no readings' : 'lowest', r.after != null && r.after < 70)}</div>` : '<p>No sensor readings for this one yet.</p>'}
      ${gluChart(from, to, 'Glucose around this session', play)}
      ${hrChart(e, from, to, play)}
      ${w.length ? `<div class="wh">${strain ? `<span>Strain <b>${strain}</b></span>` : ''}${avg ? `<span>Average <b>${avg} bpm</b></span>` : ''}${hardest ? `<span>Highest <b>${hardest} bpm</b></span>` : ''}</div>` : ''}
      ${zonesHTML(w)}
      ${r && r.done ? `<p>${sessionText(e, r)}</p>` : ''}
    </div>`
}
function sessionText(e, r) {
  const d = r.start - r.end
  return `${Math.abs(d) <= 20 ? 'You stayed level' : d > 0 ? `You dropped ${d}` : `You rose ${-d}`} over ${span(e.amount)}${r.carbs ? ` with ${r.carbs} g of carbs` : ', with no carbs logged'}${e.active >= SportLab.WORKING ? ` and about ${e.active} u of insulin still working at the start` : ''}.`
}
// Heart rate under the glucose chart on the same time axis. Two charts, because the scales differ.
function hrChart(e, from, to, play) {
  const pts = (e.hr || []).filter(p => p[0] >= from && p[0] <= to)
  if (pts.length < 4) return ''
  const W = 320, H = 70, vs = pts.map(p => p[1]), hi = Math.ceil((Math.max(...vs) + 5) / 10) * 10, lo = Math.floor((Math.min(...vs) - 5) / 10) * 10
  const x = t => (t - from) / (to - from) * W, y = v => H - (v - lo) / (hi - lo) * H
  return `<div class="hr-c"><div class="lbl" style="margin-bottom:6px">Heart rate, from a WHOOP screenshot</div>
    <div class="hr-p" role="img" aria-label="Heart rate from ${Math.min(...vs)} to ${Math.max(...vs)} beats a minute"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><rect x="${x(play[0]).toFixed(1)}" width="${(x(play[1]) - x(play[0])).toFixed(1)}" y="0" height="${H}"/><path d="${pts.map((p, i) => (i ? 'L' : 'M') + x(p[0]).toFixed(1) + ' ' + y(p[1]).toFixed(1)).join('')}"/></svg><i style="top:0">${hi}</i><i style="top:100%">${lo}</i></div></div>`
}
// Insights: the latest WHOOP day, and what glucose does on days with more or less sleep,
// recovery and strain.
function whoopInsightsHTML() {
  const days = Ev.list.filter(e => e.kind === 'body')
  if (!days.length) return ''
  const full = days.filter(d => d.end && d.end - d.at > 12 * 3600000).map(d => ({ d, g: GlucoseLab.summary(Glu.log, d.at, d.end) })).filter(o => o.g && o.g.hours > (o.d.end - o.d.at) / 3600000 * .7)
  const rows = [['sleepMin', 'Sleep', span], ['recovery', 'Recovery', v => v + '%'], ['strain', 'Strain', v => v]].map(([k, name, f]) => {
    const c = SportLab.compare(full.map(o => ({ x: o.d[k], y: o.g.avg })))
    return c ? `<li><b>${name}:</b> average glucose ${c.more} on days with ${f(c.mid)} or more, ${c.less} on days with less.</li>` : ''
  }).join('')
  return bodyChartsHTML() + `<div class="card"><div class="ins-row-h"><b>WHOOP and your glucose</b><span class="lbl">${full.length} full days</span></div>
      <div class="sp-adv">${rows ? `<ul>${rows}</ul><span class="sp-src">A pattern, not proof of a cause.</span>` : `<p class="set-note" style="margin:0">${full.length} of ${SportLab.SIDE * 2} full days needed to compare your glucose with sleep, recovery and strain.</p>`}</div></div>`
}

// ── WHOOP day by day: one small chart per measure, all on the same days ──
// Every measure has its own scale, so they are stacked, never drawn over each other. Touching one
// picks that day in all of them.
const BODY_SPANS = [14, 30, 90]
const bodyWhoop = () => Ev.list.filter(e => e.kind === 'body')
const bodySpan = () => BODY_SPANS.includes(state.bodySpan) ? state.bodySpan : 30
window.setBodySpan = n => { state.bodySpan = n; state.bodyDay = null; render() }
const shortDay = t => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
const zoneOf = v => v >= 67 ? 'hi' : v >= 34 ? 'md' : 'lo'
const thousands = v => Math.round(v).toLocaleString('en-GB')
// Glucose over the same hours as the WHOOP day. Under 6 hours of readings says too little.
function bodyGlucose(s) {
  const to = s.d ? s.d.end || Date.now() : s.day + DAY_MS, from = s.d ? s.d.at : s.day
  const g = GlucoseLab.summary(Glu.log, from, to)
  if (!g || g.hours < 6) return null
  const v = GlucoseLab.slice(Glu.log, from, to).map(p => p[1])
  return { avg: Math.round(g.avg), lo: Math.min(...v), hi: Math.max(...v) }
}
const BODY_ROWS = [
  { k: 'glucose', name: 'Glucose', kind: 'range', get: o => o.g && o.g.avg, say: v => `${v} mg/dL`, more: o => `${o.g.lo} to ${o.g.hi}` },
  { k: 'recovery', name: 'Recovery', kind: 'bar', get: o => o.d && o.d.recovery, say: v => v + '%', max: () => 100, cls: o => zoneOf(o.d.recovery) },
  { k: 'hrv', name: 'Heart rate variability', kind: 'line', get: o => o.d && o.d.hrv, say: v => v + ' ms' },
  { k: 'rhr', name: 'Resting heart rate', kind: 'line', get: o => o.d && o.d.rhr, say: v => v + ' bpm' },
  { k: 'sleep', name: 'Sleep', kind: 'bar', get: o => o.d && o.d.sleepMin, say: v => span(v), max: m => Math.ceil(m / 120) * 120, tick: v => v / 60 + ' h', parts: o => o.d.deepMin == null || o.d.remMin == null ? null : [['p1', o.d.sleepMin - o.d.deepMin - o.d.remMin], ['p2', o.d.remMin], ['p3', o.d.deepMin]] },
  { k: 'strain', name: 'Strain', kind: 'bar', get: o => o.d && o.d.strain, say: v => String(v), max: () => 21, cls: o => o.sport ? 'sp' : '', more: o => o.sport },
  { k: 'steps', name: 'Steps', kind: 'bar', get: o => o.d && o.d.steps, say: thousands, max: m => Math.ceil(m / 5000) * 5000, tick: v => v / 1000 + 'k' }
]
const BODY_KEYS = {
  recovery: [['hi', '67% and up'], ['md', '34 to 66%'], ['lo', 'under 34%']],
  sleep: [['p3', 'Deep'], ['p2', 'REM'], ['p1', 'Light']],
  strain: [['sp', 'Day with sport'], ['', 'Other day']]
}
const has = v => typeof v === 'number' && isFinite(v)
// What each chart says on its right: the picked day, or the latest day beside the usual one.
function bodySay(row, slots, i) {
  const one = o => { const v = row.get(o), m = row.more && row.more(o); return `<b>${row.say(v)}</b>${m ? `, ${escapeHTML(m)}` : ''}` }
  if (i != null) return `${shortDay(slots[i].day)}: ${has(row.get(slots[i])) ? one(slots[i]) : 'nothing recorded'}`
  const all = slots.filter(o => has(row.get(o))), last = all[all.length - 1]
  // Today's strain and steps are still growing, so they stay out of the usual day.
  const past = all.filter(o => !['strain', 'steps'].includes(row.k) || (o.d && o.d.end)), usual = past.length >= 5 ? GlucoseLab.median(past.map(row.get)) : null
  const now = last.day === slots[slots.length - 1].day
  return `${now ? 'Today' : shortDay(last.day)} <b>${row.say(row.get(last))}</b>${usual == null ? '' : `, usually ${row.say(row.k === 'strain' ? Math.round(usual * 10) / 10 : Math.round(usual))}`}`
}
function bodyRowHTML(row, slots) {
  const vals = slots.map(row.get).filter(has)
  if (!vals.length) return ''
  const n = slots.length, at = i => (i + .5) / n * 100
  let plot, ticks
  if (row.kind === 'bar') {
    const max = Math.max(1, row.max(Math.max(...vals))), h = v => (v / max * 100).toFixed(1)
    plot = `<div class="bc-b">${slots.map(o => {
      const v = row.get(o), parts = has(v) && row.parts && row.parts(o)
      return `<span>${!has(v) ? '' : parts ? `<i class="st" style="height:${h(v)}%">${parts.filter(p => p[1] > 0).map(p => `<u class="${p[0]}" style="flex:${p[1]}"></u>`).join('')}</i>` : `<i class="${row.cls ? row.cls(o) : ''}" style="height:${h(v)}%"></i>`}</span>`
    }).join('')}</div>`
    ticks = [[0, (row.tick || String)(max)]]
  } else {
    const range = row.kind === 'range', all = range ? slots.filter(o => o.g).flatMap(o => [o.g.lo, o.g.hi]).concat(70, 180) : vals
    const lo = Math.floor((Math.min(...all) - 2) / 10) * 10, hi = Math.ceil((Math.max(...all) + 2) / 10) * 10, y = v => 100 - (v - lo) / (hi - lo) * 100
    if (range) {
      plot = `<div class="bc-z" style="top:${y(180).toFixed(1)}%;height:${(y(70) - y(180)).toFixed(1)}%"></div>` + slots.map((o, i) => o.g ? `<i class="bc-r" style="left:${at(i).toFixed(2)}%;top:${y(o.g.hi).toFixed(1)}%;height:${(y(o.g.lo) - y(o.g.hi)).toFixed(1)}%"></i><i class="bc-d" style="left:${at(i).toFixed(2)}%;top:${y(o.g.avg).toFixed(1)}%"></i>` : '').join('')
      ticks = [[y(180), 180], [y(70), 70]]
    } else {
      let d = '', pen = false
      slots.forEach((o, i) => { const v = row.get(o); if (!has(v)) { pen = false; return } d += `${pen ? 'L' : 'M'}${at(i).toFixed(2)} ${y(v).toFixed(1)}`; pen = true })
      const alone = slots.map((o, i) => has(row.get(o)) && !(i && has(row.get(slots[i - 1]))) && !(i < n - 1 && has(row.get(slots[i + 1]))) ? i : -1).filter(i => i >= 0)   // a day with gaps on both sides has no line
      let end = n - 1; while (!has(row.get(slots[end]))) end--
      plot = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>${[...new Set([...alone, end])].map(i => `<i class="bc-d" style="left:${at(i).toFixed(2)}%;top:${y(row.get(slots[i])).toFixed(1)}%"></i>`).join('')}`
      ticks = [[0, hi], [100, lo]]
    }
  }
  const key = BODY_KEYS[row.k], sel = slots.findIndex(o => o.day === state.bodyDay)
  return `<div class="bc" data-k="${row.k}"><div class="bc-h"><span>${row.name}</span><small>${bodySay(row, slots, sel < 0 ? null : sel)}</small></div>
      <div class="bc-p" role="img" aria-label="${row.name} over ${n} days, from ${escapeHTML(row.say(Math.min(...vals)))} to ${escapeHTML(row.say(Math.max(...vals)))}">${plot}<em class="bc-x" style="left:${at(Math.max(0, sel)).toFixed(2)}%"${sel < 0 ? ' hidden' : ''}></em>${ticks.map(t => `<i class="gc-y" style="top:${t[0].toFixed ? t[0].toFixed(1) : t[0]}%">${t[1]}</i>`).join('')}</div>
      ${key ? `<div class="bc-k">${key.map(([c, t]) => `<span><i class="${c}"></i>${t}</span>`).join('')}</div>` : ''}</div>`
}
function bodySlots(n) {
  const sport = new Map()
  for (const e of sessions()) if (e.at < Date.now()) { const k = localMidnight(e.at); sport.set(k, [...(sport.get(k) || []), evName(e).split(',')[0]]) }
  return SportLab.bodyDays(bodyWhoop(), Date.now(), n).map(s => {
    // Late sport belongs to the WHOOP day it counted towards, not to the date after midnight.
    const names = s.d ? sessions().filter(e => e.at < Date.now() && e.at >= s.d.at && e.at < (s.d.end || Infinity)).map(e => evName(e).split(',')[0]) : sport.get(s.day) || []
    return { ...s, g: bodyGlucose(s), sport: [...new Set(names)].join(', ') }
  })
}
function bodyChartsHTML() {
  const days = bodyWhoop(), age = days.length ? (Date.now() - days[days.length - 1].at) / DAY_MS : 0
  const n = bodySpan(), slots = bodySlots(n), rows = BODY_ROWS.map(r => bodyRowHTML(r, slots)).join('')
  const first = slots.findIndex(o => o.g), spans = BODY_SPANS.filter(x => x < 90 || age > 35)
  return `<div class="card bcs"><div class="day-h"><b>Day by day</b><div class="day-s" role="group" aria-label="Days shown">${spans.map(x => `<button class="${x === n ? 'on' : ''}" aria-pressed="${x === n}" onclick="setBodySpan(${x})">${x} days</button>`).join('')}</div></div>
      ${rows ? `<p class="set-note" style="margin:0">Touch a day to read every chart for it.${first > n / 2 ? ` Your Libre readings start on ${shortDay(slots[first].day)}, so glucose fills in from there.` : ''}</p>
      <div class="bc-all" tabindex="0" role="group" aria-label="Charts by day. Use the left and right arrow keys to pick a day." onpointerdown="bodyPoint(this,event)" onpointermove="bodyPoint(this,event)" onkeydown="bodyKey(event)">${rows}
      <div class="gc-a"><span>${shortDay(slots[0].day)}</span><span>${shortDay(slots[Math.floor(n / 2)].day)}</span><span>Today</span></div></div>
      ${bodyTableHTML(slots)}` : '<p class="set-note" style="margin:0">Nothing from WHOOP in these days.</p>'}</div>`
}
function bodyTableHTML(slots) {
  const cell = (r, o) => has(r.get(o)) ? r.k === 'sleep' ? (r.get(o) / 60).toFixed(1) : r.k === 'steps' ? thousands(r.get(o)) : r.get(o) : '–'
  return `<details class="notes" ontoggle="state.bodyTable=this.open"${state.bodyTable ? ' open' : ''}><summary>See the numbers</summary><div class="bc-t" tabindex="0" role="region" aria-label="WHOOP numbers by day"><table><thead><tr><th scope="col">Day</th>${['Glucose', 'Recovery %', 'HRV ms', 'Resting HR', 'Sleep h', 'Strain', 'Steps'].map(t => `<th scope="col">${t}</th>`).join('')}</tr></thead><tbody>${slots.filter(o => o.d || o.g).reverse().map(o => `<tr><th scope="row">${shortDay(o.day)}</th>${BODY_ROWS.map(r => `<td>${cell(r, o)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`
}
function bodyPick(i) {
  const slots = bodySlots(bodySpan()), all = document.querySelector('.bc-all')
  if (!all || !slots[i] || state.bodyDay === slots[i].day) return
  state.bodyDay = slots[i].day
  for (const el of all.querySelectorAll('.bc')) {
    const x = el.querySelector('.bc-x')
    x.hidden = false; x.style.left = (i + .5) / slots.length * 100 + '%'
    el.querySelector('.bc-h small').innerHTML = bodySay(BODY_ROWS.find(r => r.k === el.dataset.k), slots, i)
  }
}
window.bodyPoint = function (el, e) {
  if (e.type === 'pointermove' && e.pointerType === 'mouse' && !e.buttons && e.target.closest('.bc-p') == null) return
  const b = el.querySelector('.bc-p').getBoundingClientRect(), n = bodySpan()
  bodyPick(Math.min(n - 1, Math.max(0, Math.floor((e.clientX - b.left) / b.width * n))))
}
window.bodyKey = function (e) {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  e.preventDefault()
  const n = bodySpan(), i = SportLab.bodyDays(bodyWhoop(), Date.now(), n).findIndex(s => s.day === state.bodyDay)
  bodyPick(i < 0 ? n - 1 : Math.min(n - 1, Math.max(0, i + (e.key === 'ArrowLeft' ? -1 : 1))))
}
window.openBody = () => { state.insTab = 'body'; state.bodyDay = null; nav('stats') }
// Now: the last two weeks of recovery, sleep and strain in small. The day on show is the dark bar.
function bodyMiniHTML(shown) {
  const last = bodyWhoop()[0], slots = shown ? SportLab.bodyDays(bodyWhoop(), last.end || last.at + 8 * HOUR_MS, 14) : [], on = shown ? slots.findIndex(s => s.d && s.d.id === shown.id) : -1
  if (!shown || slots.filter(s => s.d).length < 3) return ''
  const one = (name, k, max, say) => {
    const top = max || Math.max(1, ...slots.map(s => (s.d && s.d[k]) || 0))
    return shown[k] == null ? '' : `<button onclick="openBody()" aria-label="${name} ${say(shown[k])}. See it day by day."><span>${name}</span><b>${say(shown[k])}</b><span class="bm-b" aria-hidden="true">${slots.map((s, i) => `<i class="${i === on ? 'on' : ''}" style="height:${s.d && s.d[k] != null ? Math.max(4, s.d[k] / top * 100).toFixed(0) : 0}%"></i>`).join('')}</span></button>`
  }
  const all = one('Recovery', 'recovery', 100, v => v + '%') + one('Slept', 'sleepMin', 0, span) + one('Strain', 'strain', 21, String)
  return all && `<div class="bm">${all}</div>`
}
// Minutes in each heart rate zone. WHOOP gives the totals, not when they happened.
function zonesHTML(w) {
  const with_ = w.filter(x => x.zones)
  if (!with_.length) return ''
  const z = [0, 1, 2, 3, 4, 5].map(i => with_.reduce((t, x) => t + x.zones[i], 0)), top = Math.max(1, ...z)
  if (!z.some(Boolean)) return ''
  return `<div class="zn"><div class="lbl">Time in each heart rate zone</div>${[5, 4, 3, 2, 1, 0].map(i => `<div class="zn-r"><span>${i ? 'Zone ' + i : 'Below 1'}</span><span class="zn-b"><i style="width:${(z[i] / top * 100).toFixed(1)}%"></i></span><b>${Math.round(z[i])} min</b></div>`).join('')}</div>`
}
function sportInsightsHTML() {
  const done = sessions().filter(e => e.sports && endOf(e) < Date.now()).slice(0, 8)
  if (!done.length) return ''
  return `<div class="card"><div class="ins-row-h"><b>Sport</b><span class="lbl">last ${done.length}</span></div>
      <div class="note-list">${done.map(e => { const r = sessionOutcome(e); return `<details class="notes"><summary>${escapeHTML(evName(e))}, ${new Date(e.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}${r ? `: ${r.start} to ${r.end}` : ''}</summary><div style="display:grid;gap:10px;padding:10px 0">${sportPicker(e)}${sessionResultHTML(e)}</div></details>` }).join('')}</div></div>`
}

// ── A meal close to sport ──
// Shown beside the dose. The suggested dose and the dose maths stay as they are.
window.sportDoseHTML = function (m) {
  const at = eventAt(m), d = m.dose
  if (!d || !(d.total > 0) || typeof d.taken === 'number' || Date.now() - at > 30 * 60000) return ''
  const near = SportLab.NEAR_MIN * 60000, all = sessions()
  const next = all.filter(e => endOf(e) > at && e.at - at < near).sort((a, b) => a.at - b.at)[0], last = !next && all.find(e => at >= endOf(e) && at - endOf(e) < near)
  const s = next || last
  if (!s) return ''
  const cut = next ? SportLab.cutBefore(s.amount, Math.max(0, SportLab.EFFORTS.indexOf(s.level))) : SportLab.CUT_AFTER
  const inc = d.increment === 0.5 ? 0.5 : 1, base = d.split ? d.now : d.total, units = Math.floor(base * (1 - cut) / inc + 1e-9) * inc
  const start = Math.round((s.at - at) / 60000)
  return `<div class="card sc"><b>${escapeHTML(evName(s))} ${next ? (start > 1 ? `starts in ${span(start)}` : 'has started') : `ended ${span(Math.max(1, (at - endOf(s)) / 60000))} ago`}</b>
      <p>For a meal this close to sport, guidance is to take about ${Math.round(cut * 100)}% less. That would be <b>${units} u</b> instead of ${base} u${d.split ? ' for the first part' : ''}.${next && cut > .5 ? ' That is a big cut. If your glucose tends to run high in sport like this, take a little more.' : ''}</p>
      <button class="btn-sec" onclick="useSportDose(${units})">Fill in ${units} u</button></div>`
}
window.useSportDose = function (u) {
  const el = document.getElementById('takenInput')
  if (!el) return
  el.value = u; el.dispatchEvent(new Event('input'))
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

// ── WHOOP: the file libre/Code.gs writes ────
async function whoopFetch() {
  if (Whoop.busy) return
  Whoop.busy = true; Whoop.triedAt = Date.now()
  try {
    const mcp = await cap('mcp')
    if (!mcp) return
    if (!Whoop.fileId) {
      const r = payloadOf(await mcp.callTool(DRIVE, 'search_files', { query: `title = 'CarbLens WHOOP feed.json' and owner = 'me' and trashed = false`, orderBy: 'modifiedTime desc', excludeContentSnippets: true, pageSize: 1 }, { cache: false }))
      Whoop.fileId = (r && r.files && r.files[0] && r.files[0].title === 'CarbLens WHOOP feed.json' && r.files[0].id) || ''
      if (!Whoop.fileId) return
    }
    Whoop.feed = SportLab.parseWhoop(JSON.parse(toolFileText(await mcp.callTool(DRIVE, 'download_file_content', { fileId: Whoop.fileId }, { cache: false }))), Date.now())
    whoopApply()
  } catch (e) { console.error('CarbLens: WHOOP file failed', e); if (e && e.code === 'tool_error') Whoop.fileId = '' } finally { Whoop.busy = false; Whoop.looked = true; settingsPaint() }
}
window.whoopRefresh = whoopFetch
const whoopStatus = () => Whoop.feed ? Whoop.feed.problem || `Connected. ${Whoop.feed.workouts.length} workouts in the last 30 days.` : Whoop.looked ? 'Not connected.' : 'Looking for your WHOOP file…'
// WHOOP's own name for a sport can be wrong or vague, so the person can say what it is.
// The answer is kept in the settings and used for every workout with that name.
const whoopSport = name => { const own = (state.settings.whoopSports || {})[String(name).toLowerCase()]; return SportLab.SPORTS[own] ? own : SportLab.sportOf(name) }
const whoopName = e => { const w = (e.whoop || [])[0]; return String(e.id).startsWith('whoop-') && w ? w.sport : '' }
const sportPicker = e => whoopName(e) ? `<label class="io-time"><span>Sport${e.sports[0].id === 'other' || SportLab.sportOf(whoopName(e)) !== e.sports[0].id ? `<small class="sp-src" style="display:block;font-weight:400">WHOOP says ${escapeHTML(whoopName(e).replace(/-/g, ' '))}</small>` : ''}</span>${sportSelect(e.sports[0].id, `setWhoopSport('${escapeHTML(e.id)}',this.value)`)}</label>` : ''
window.setWhoopSport = function (id, sport) {
  const e = Ev.list.find(x => x.id === id)
  if (e) setWhoopName(whoopName(e).toLowerCase(), sport)
}
window.setWhoopName = function (name, sport) {
  if (!name || !SportLab.SPORTS[sport]) return
  state.settings.whoopSports = { ...state.settings.whoopSports, [name]: sport }
  save()
  const same = sessions().filter(x => whoopName(x).toLowerCase() === name && x.sports[0].id !== sport)
  Promise.all(same.map(x => putEvent({ ...x, sports: [{ ...x.sports[0], id: sport }] }))).then(() => { queueDrive('snapshot'); notify(`${same.length} ${same.length === 1 ? 'workout' : 'workouts'} updated`, 'ok') },
    err => { console.error('sport change failed', err); notify('Not everything was saved. Try again.', 'err') })
  render()
}
// Add each workout to the session it belongs to, or keep it as a session of its own.
function whoopApply() {
  if (!Whoop.feed || !Ev.ready || !Cloud.ready) return
  const put = e => putEvent(e).catch(err => console.error('WHOOP event not saved', err))
  let changed = false
  for (const w of Whoop.feed.workouts) {
    const own = 'whoop-' + w.id
    if (Ev.hidden.has(own) || w.end - w.start < 10 * 60000) continue
    const had = sessions().find(e => (e.whoop || []).some(x => x.id === w.id))
    if (had) {
      const was = had.whoop.find(x => x.id === w.id)
      const id = whoopSport(w.sport), named = had.id === own && had.sports[0].id === 'other' && id !== 'other'
      if (named || JSON.stringify(was) !== JSON.stringify(w)) { put({ ...had, ...(named ? { sports: [{ ...had.sports[0], id }] } : {}), whoop: had.whoop.map(x => x.id === w.id ? w : x) }); changed = true }
      continue
    }
    const s = SportLab.match(w, sessions().filter(e => !String(e.id).startsWith('whoop-')))
    changed = true
    if (s) {
      // WHOOP knows when it really started and ended.
      const whoop = [...(s.whoop || []).filter(x => x.id !== 'shot'), w], at = Math.min(...whoop.map(x => x.start)), end = Math.max(...whoop.map(x => x.end))
      const covers = whoop.length >= (s.sports || []).length
      put({ ...s, whoop, ...(covers ? { at, amount: Math.round((end - at) / 60000), active: Math.round(sportActive(at) * 10) / 10 } : {}) })
    } else {
      const id = whoopSport(w.sport), minutes = Math.round((w.end - w.start) / 60000)
      put({ id: own, kind: 'exercise', at: w.start, amount: minutes, sports: [{ id, minutes }], level: SportLab.EFFORTS[SportLab.effortOf(w, (Whoop.feed.body || {}).maxHr, id)], note: w.sport, active: Math.round(sportActive(w.start) * 10) / 10, whoop: [w], loggedAt: new Date().toISOString() })
    }
  }
  // The first script named a day after its sleep. The newer one uses WHOOP's day, so drop the old copies.
  const isOld = id => /^whoop-day-[0-9a-f]{8}-/.test(id)      // a sleep's UUID; WHOOP day ids are numbers, often negative
  if (Whoop.feed.days.some(d => !isOld('whoop-day-' + d.id))) {
    for (const e of Ev.list.filter(e => e.kind === 'body' && isOld(e.id))) {
      Cloud.db.doc('events/' + e.id).delete().catch(err => console.error('old WHOOP day not removed', err))
      Ev.list = Ev.list.filter(x => x.id !== e.id); Ev.rev++
    }
  }
  for (const d of Whoop.feed.days) {
    const id = 'whoop-day-' + d.id, x = {}
    for (const k in d) if (k !== 'id' && d[k] != null) x[k] = d[k]      // a part WHOOP left out this time keeps its old value
    const was = Ev.list.find(e => e.id === id)
    if (was && Object.keys(x).every(k => was[k] === x[k])) continue
    put({ ...was, id, kind: 'body', ...x })
    if (d.end) changed = true
  }
  // Fill weight and height only where the profile is empty. They feed reference numbers, never a dose.
  const b = Whoop.feed.body, p = state.settings.profile || {}
  if (b && ((b.weightKg && !p.weight) || (b.heightCm && !p.height))) {
    state.settings.profile = { ...p, weight: p.weight || b.weightKg, height: p.height || b.heightCm }
    save()
  }
  if (changed) { queueDrive('snapshot'); glucoseRepaint(); sportPaint() } else dayPaint()
}

const GLU_DAYS = 90            // how far back the app loads
const Glu = { log: [], ready: false, saved: {}, caught: false, cache: new Map() }
window.Glu = Glu
const dayKey = t => new Date(t).toISOString().slice(0, 10)

async function glucoseLoad() {
  try {
    const snap = await Cloud.db.collection('glucose').where('day', '>=', dayKey(Date.now() - GLU_DAYS * 86400000)).get()
    let old = []
    snap.docs.forEach(s => { try { const r = JSON.parse(s.data().json); Glu.saved[s.id] = r.length; old = old.concat(r) } catch (e) {} })
    Glu.log = GlucoseLab.merge(Glu.log, old)
    Glu.ready = true
    Glu.cache.clear()
    glucoseSave()
    if (state.page !== 'log' || state.log.phase === 'input') glucoseRepaint()
    if (Libre.feed) glucoseCatchUp(Libre.feed.readings)
  } catch (e) { console.error('CarbLens: glucose log failed to load', e) }
}
function glucoseAdd(readings) {
  const next = GlucoseLab.merge(Glu.log, readings)
  if (next === Glu.log) return
  Glu.log = next
  Glu.cache.clear()
  glucoseSave()
  glucoseRepaint()
}
// Only after loading, so a day that is already stored is never replaced by part of it.
function glucoseSave() {
  if (!Glu.ready) return
  const days = {}
  for (const r of Glu.log) (days[dayKey(r[0])] = days[dayKey(r[0])] || []).push(r)
  for (const d in days) {
    if (Glu.saved[d] === days[d].length) continue
    Glu.saved[d] = days[d].length
    Cloud.db.doc('glucose/' + d).set({ day: d, json: JSON.stringify(days[d]) }).catch(e => { delete Glu.saved[d]; console.error('glucose write failed', e) })
  }
  keepResults()
}
// The feed holds two days. If the app was closed for longer, read the script's monthly files.
async function glucoseCatchUp(readings) {
  if (Glu.caught || !Glu.ready || !readings.length) return
  Glu.caught = true
  const first = readings[0][0], before = GlucoseLab.slice(Glu.log, 0, first - 1).pop()
  if (before && first - before[0] < 60 * 60000) return
  try {
    const mcp = await cap('mcp')
    const since = before ? before[0] : Date.now() - GLU_DAYS * 86400000
    const r = payloadOf(await mcp.callTool(DRIVE, 'search_files', { query: `title contains 'CarbLens glucose' and owner = 'me' and trashed = false`, excludeContentSnippets: true, pageSize: 24 }))
    for (const f of (r && r.files) || []) {
      const m = /^CarbLens glucose (\d{4})-(\d\d)\.json$/.exec(f.title || '')
      if (!m || Date.UTC(+m[1], +m[2], 1) < since) continue
      const j = LibreFeed.parse(JSON.parse(toolFileText(await mcp.callTool(DRIVE, 'download_file_content', { fileId: f.id }))), Date.now())
      if (j) glucoseAdd(j.readings.filter(x => x[0] > since))
    }
  } catch (e) { console.error('CarbLens: could not fill the glucose log from Drive', e) }
}
function glucoseRepaint() {
  const f = document.activeElement
  if (f && /^(INPUT|TEXTAREA)$/.test(f.tagName)) return
  if (state.page === 'history' || state.page === 'stats' || (state.page === 'now' && !state.splitCheck)) { render(); return }
  const el = document.getElementById('tracking')
  if (el) el.outerHTML = trackingHTML()
  dayPaint()
}

// ── What each meal and dose did ──────────────────────────────
const eventAt = m => new Date(m.timestamp).getTime()
function followEvent(m) {
  const at = eventAt(m), doses = DoseMath.dosesOf(m)
  let nextAt = null
  const before = []
  for (const e of Ev.list) if ((e.kind === 'low' || e.kind === 'carbs') && e.at > at && (!nextAt || e.at < nextAt)) nextAt = e.at   // carbs without insulin end the comparison
  for (const o of state.meals) {
    if (o.id === m.id) continue
    const t = eventAt(o), given = DoseMath.dosesOf(o)
    if (!isInsulinOnly(o) && o.nutrition.carbs < 5 && !given.some(d => d.units > 0)) continue   // black coffee changes nothing
    if (t < at || (t === at && o.id < m.id)) before.push(...given.filter(d => d.at < at))
    for (const x of [t, ...given.filter(d => d.units > 0).map(d => d.at)]) if (x > at && (!nextAt || x < nextAt)) nextAt = x
  }
  return {
    at, doses, nextAt,
    confirmed: typeof (m.dose && m.dose.taken) === 'number' && !(m.dose.split && !m.splitTaken && Date.now() - at < 6 * 3600000),
    disturbed: Ev.list.some(e => (e.kind === 'exercise' && e.at + e.amount * 60000 > at - 12 * 3600000 && e.at < at + 4 * 3600000) || (e.kind === 'alcohol' && e.at > at - 12 * 3600000 && e.at < at + 4 * 3600000) || (e.kind === 'unwell' && Math.abs(e.at - at) < 24 * 3600000)),
    activeBefore: DoseMath.activeInsulin(before, at),
    foodBefore: isInsulinOnly(m) && state.meals.some(o => !isInsulinOnly(o) && at - eventAt(o) >= 0 && at - eventAt(o) < 4 * 3600000)
  }
}
// The sensor's record of a meal: worked out from the log, or as stored once the log is gone.
window.sensorFollow = function (m) {
  if (!Glu.log.length) return m.sensor || null
  const key = m.id + '|' + m.timestamp + '|' + JSON.stringify([m.dose && m.dose.taken, m.dose && m.dose.takenLater, m.splitTakenAt, m.splitTaken, state.meals.length, Ev.rev, Math.floor(Date.now() / 60000)])
  const hit = Glu.cache.get(m.id)
  if (hit && hit.key === key) return hit.r
  const at = eventAt(m)
  const r = (at > Glu.log[0][0] - 20 * 60000 ? GlucoseLab.follow(Glu.log, followEvent(m), Date.now()) : null) || m.sensor || null
  Glu.cache.set(m.id, { key, r })
  return r
}
// Store finished results with the meal, so they reach Drive and outlive the loaded log.
function keepResults() {
  if (!Cloud.ready) return
  let changed = false
  for (const m of state.meals) {
    if (Date.now() - eventAt(m) > 3 * 86400000 && m.sensor) continue
    const r = sensorFollow(m)
    if (r && r.finished && JSON.stringify(r) !== JSON.stringify(m.sensor)) { m.sensor = r; changed = true }
  }
  if (changed) save()
}
const isfNow = () => clampNum(state.settings.isf, 5, 300, 40)
window.sensorRatio = function (m) {
  const r = sensorFollow(m), carbs = m.nutrition && m.nutrition.carbs
  const level = r && GlucoseLab.levelDose(r, DoseMath.insulinGiven(m.dose), isfNow())
  return level > 0.5 && carbs > 0 ? Math.round(carbs / level * 10) / 10 : null
}

const span = min => { const h = Math.floor(min / 60), m = Math.round(min % 60); return h ? `${h} h${m ? ' ' + m : ''}` : `${m} min` }
const SPOILED = {
  overlap: 'More food or insulin came before this finished, so it isn\'t used to judge your ratio.',
  gap: 'Some readings are missing, so it isn\'t used to judge your ratio.',
  unconfirmed: 'You didn\'t log the dose you took, so it isn\'t used to judge your ratio.',
  earlier: 'Earlier insulin was still working, so it isn\'t used to judge your ratio.',
  food: 'You had eaten in the 4 hours before, so it isn\'t used to judge your correction factor.',
  disturbed: 'You logged exercise, alcohol or feeling unwell around it, so it isn\'t used to judge your ratio.',
  low: 'Anything you ate for the low would hide the rest, so it isn\'t used to judge your ratio.'
}
function impactText(m, r) {
  const units = DoseMath.insulinGiven(m.dose), diff = r.end - r.start, out = []
  if (!r.finished) return `Still following this. ${r.low < 70 ? `It reached ${r.low} after ${span(r.lowMin)}.` : `Now ${Math.abs(diff)} ${diff >= 0 ? 'above' : 'below'} where you started.`}`
  if (r.low < 70) out.push(`You went low: ${r.low} after ${span(r.lowMin)}.`)
  else out.push(Math.abs(diff) <= 30 ? `You ended within 30 of where you started.` : `You ended ${Math.abs(diff)} ${diff > 0 ? 'above' : 'below'} where you started.`)
  if (r.spoiled) out.push(isInsulinOnly(m) ? SPOILED[r.spoiled].replace('your ratio', 'your correction factor') : SPOILED[r.spoiled])
  else if (isInsulinOnly(m)) out.push(diff < 0 ? `That is about ${Math.round(-diff / units)} mg/dL for each unit. Your setting is ${isfNow()}.` : 'The insulin did not bring you down.')
  else {
    const target = clampNum(state.settings.targetGlucose, 40, 400, 100), fit = units + (r.end - target) / isfNow()
    out.push(`You took ${units} u. By your correction factor, about ${Math.max(0, Math.round(fit * 10) / 10)} u would have landed on your target of ${target}.`)
  }
  return out.join(' ')
}
window.impactHTML = function (m, short) {
  const r = sensorFollow(m)
  if (!r) return ''
  const cell = (k, v, sub, low) => `<div><span>${k}</span><b${low ? ' class="lo"' : ''}>${v}</b><small>${sub}</small></div>`
  return `<div class="imp">
    <div class="imp-n">${cell('Start', r.start, 'mg/dL', r.start < 70)}${cell('Peak', r.peak, r.peakMin ? 'after ' + span(r.peakMin) : 'at the start')}${cell('Lowest', r.low, r.lowMin ? 'after ' + span(r.lowMin) : 'at the start', r.low < 70)}${cell(r.finished ? 'End' : 'Now', r.end, 'after ' + span(Math.max(0, r.endMin)), r.end < 70)}</div>
    ${short ? '' : gluChart(r.at - 30 * 60000, r.finished ? r.until : Math.max(Date.now(), r.at + 60 * 60000), 'Glucose after this ' + (isInsulinOnly(m) ? 'dose' : 'meal'))}
    <p>${escapeHTML(impactText(m, r))}</p>
  </div>`
}

// ── Main screen: Libre and WHOOP on one time axis ────────────
// Glucose on top with meals and doses, then insulin still working, then sleep and sport.
// Three lanes that share the time axis, because their units don't mix.
const DAY_SPANS = [6, 12, 24]
window.setDaySpan = h => { try { localStorage.setItem('cl_day_span', h) } catch (e) {} state.daySpan = h; dayPaint() }
const daySpan = () => state.daySpan || (DAY_SPANS.includes(+localStorage.getItem('cl_day_span')) ? +localStorage.getItem('cl_day_span') : 12)
function dayPaint() {
  const el = document.getElementById('day'), f = document.activeElement
  if (!el || (f && f.tagName === 'INPUT' && el.contains(f))) return
  const was = el.dataset.at
  el.outerHTML = dayHTML()
  // A new reading fades in, so the change is seen without the card jumping.
  const next = document.getElementById('day'), v = next && was && next.dataset.at && next.dataset.at !== was && next.querySelector('.now-v')
  if (v) v.classList.add('tick')
}
window.dayStep = d => { state.dayBack = d ? Math.max(0, (state.dayBack || 0) + d) : 0; dayPaint() }
setInterval(() => { const el = document.getElementById('day'); if (el && !document.hidden && !el.matches(':hover')) dayPaint() }, 60000)

function dayLanes(from, to) {
  const pc = t => Math.max(0, Math.min(100, (t - from) / (to - from) * 100))
  const doses = state.meals.flatMap(m => DoseMath.dosesOf(m)).filter(d => d.units > 0 && d.at <= to && d.at > from - 6 * 3600000)
  const at = t => DoseMath.activeInsulin(doses.filter(d => d.at <= t), t), N = 96, v = Array.from({ length: N + 1 }, (_, i) => at(from + (to - from) * i / N))
  const top = Math.max(1, ...v), H = 32, now = Math.round(at(Math.min(to, Date.now())) * 10) / 10
  const insulin = Math.max(...v) >= 0.05 ? `<div class="day-l"><span class="day-k">Insulin still working</span>
      <div class="day-i" role="img" aria-label="Insulin still working, now ${now} units, highest ${Math.round(top * 10) / 10}"><svg viewBox="0 0 ${N} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="M0 ${H}${v.map((u, i) => `L${i} ${(H - u / top * (H - 2)).toFixed(1)}`).join('')}L${N} ${H}Z"/></svg><i style="top:4px">${Math.round(top * 10) / 10} u</i></div></div>` : '<div class="day-l" hidden></div>'
  const blocks = []
  for (const d of Ev.list) if (d.kind === 'body' && d.sleepMin) {
    const a = d.sleepFrom || d.at, b = d.sleepTo || a + d.sleepMin * 60000       // without exact times: WHOOP's day starts when you fall asleep
    if (b > from && a < to) blocks.push({ a, b, name: 'Sleep', cls: 'sl', full: `Slept ${span(d.sleepMin)}` })
  }
  for (const e of sessions()) if (endOf(e) > from && e.at < to) blocks.push({ a: e.at, b: Math.min(to, endOf(e)), name: evName(e).split(',')[0], cls: 'sp', full: `${evName(e)}, ${span(e.amount)}` })
  const row = blocks.length ? `<div class="day-b">${blocks.map(b => { const w = pc(b.b) - pc(b.a); return `<span class="${b.cls}" style="left:${pc(b.a).toFixed(1)}%;width:${Math.max(1.5, w).toFixed(1)}%" title="${escapeHTML(b.full)}">${w > 13 ? escapeHTML(b.name) : ''}</span>` }).join('')}</div>` : ''
  // A block too narrow for its name is named underneath.
  const small = blocks.filter(b => pc(b.b) - pc(b.a) <= 13).sort((x, y) => x.a - y.a)
  return { html: insulin + row, names: small.map(b => `${b.full} at ${hhmm(b.a)}`), now }
}
function dayOutlook(l) {
  const now = Date.now(), last = sessions().find(e => endOf(e) <= now)
  const fed = Math.max(0, ...foodMeals().filter(m => m.nutrition.carbs >= 5).map(eventAt), ...Ev.list.filter(e => e.kind === 'carbs' || e.kind === 'low').map(e => e.at))
  const active = sportActive(now)
  const o = GlucoseLab.outlook({ value: l && l.value, dir: l && l.trend ? l.trend.dir : null, active, isf: isfNow(), foodMin: (now - fed) / 60000, sport: last ? { agoMin: (now - endOf(last)) / 60000 } : null })
  if (!o) return ''
  const units = Math.round(active * 10) / 10
  return {
    low: ['You are low. Take 15 g of fast carbs and check again in 15 minutes.', 1, 1],
    'heading-low': [`${units} u is still working and you haven't logged food for 3 hours. That could take you under 70, so keep fast carbs close.`, 1],
    falling: ['You are dropping. Look again in 15 minutes.', 1],
    'after-sport': [last && `${evName(last).split(',')[0]} ended ${span((now - endOf(last)) / 60000)} ago. Lows are more likely until about ${hhmm(endOf(last) + 15 * 3600000)}.`, 0]
  }[o.kind]
}
window.dayHTML = function () {
  const now = Date.now(), h = daySpan(), first = Glu.log.length ? Glu.log[0][0] : now
  // Today runs up to now. An earlier day is shown whole, midnight to midnight.
  const back = Math.min(state.dayBack || 0, Math.max(0, Math.ceil((localMidnight(now) - first) / DAY_MS)))
  const to = back ? localMidnight(now) - (back - 1) * DAY_MS : now, from = back ? to - DAY_MS : now - h * 3600000
  const l = libreFresh(), ahead = back ? null : forecastAt(FC_PATH), until = ahead ? ahead[ahead.length - 1].at : to
  const lanes = dayLanes(from, until), note = dayOutlook(l), active = Math.round(sportActive(now) * 10) / 10
  const chart = gluChart(from, until, back ? `Glucose on ${dayName(from)}` : `Glucose over the last ${h} hours`, null, lanes.html, ahead)
  const s = GlucoseLab.summary(Glu.log, from, to), w = Ev.list.find(e => e.kind === 'body' && (back ? e.at < to && e.at > from - 12 * HOUR_MS : e.at > now - 36 * HOUR_MS))
  // While the first Libre reading is on its way, hold its place instead of showing the box to type one.
  const waiting = !l && Libre.fileId && !Libre.feed && !Libre.error && (Libre.busy || !Libre.triedAt)
  const fact = (k, v) => `<span>${k} <b>${v}</b></span>`
  const mini = bodyMiniHTML(w)
  const facts = [s && fact('In range', Math.round((1 - s.low - s.high) * 100) + '%'), !mini && w && w.recovery != null && fact('Recovery', w.recovery + '%'), !mini && w && w.sleepMin && fact('Slept', span(w.sleepMin)), !mini && w && w.strain != null && fact('Strain', w.strain)].filter(Boolean)
  const gs = l && gluState(l.value)
  // With no fresh reading the box to type one takes the place of the number.
  const head = l ? `<div class="now-h"><div><div class="now-v"><b>${l.value}</b><span>mg/dL</span></div><small>${l.trend ? `<span aria-hidden="true">${l.trend.arrow}</span> ${l.trend.text}, ` : ''}${libreAge(l.at)}</small></div>
      <div class="now-r">${gs ? `<span class="state ${gs.cls}">${gs.txt}</span>` : ''}<small>${active >= .1 ? `<b>${active} u</b> insulin working` : 'No insulin working'}</small></div></div>`
    : waiting ? '<div class="now-h" aria-busy="true"><div><div class="now-v"><b class="sk">000</b><span>mg/dL</span></div><small>Getting your Libre reading…</small></div></div>' : ''
  const body = Glu.log.length < 2 ? '' : `<div class="day-h"><b>${back ? dayName(from) : `Last ${h} h`}</b><div class="day-s" role="group" aria-label="Time shown"><button aria-label="The day before" onclick="dayStep(1)"${first < from ? '' : ' disabled'}>‹</button>${back ? `<button aria-label="The day after" onclick="dayStep(-1)">›</button><button onclick="dayStep(0)">Now</button>` : DAY_SPANS.map(n => `<button class="${n === h ? 'on' : ''}" aria-pressed="${n === h}" onclick="setDaySpan(${n})">${n} h</button>`).join('')}</div></div>
      ${chart || '<p class="set-note" style="margin:0">No Libre readings in this time.</p>'}
      ${lanes.names.length ? `<p class="day-w">${escapeHTML(lanes.names.join('. '))}.</p>` : ''}`
  return `<div id="day" data-at="${l ? l.at : ''}">${l || waiting ? '' : glucoseCardHTML() + libreLineHTML()}
    ${head || body || note || facts.length || mini ? `<section class="card day" aria-label="Your day">
      ${head}
      ${note ? `<p class="day-n${note[1] ? ' bad' : ''}">${escapeHTML(note[0])}</p>${note[2] ? '<button class="btn-sec" onclick="openEvent(\'low\')">Log what you take</button>' : ''}` : ''}
      ${l ? forecastHTML() : ''}
      ${body}
      ${facts.length ? `<div class="wh">${facts.join('')}</div>` : ''}
      ${mini}
    </section>` : ''}</div>`
}

// ── Glucose chart: one line, the 70 to 180 band, and what was eaten or injected ──
function gluChart(from, to, label, play, lanes = '', ahead = null) {
  const pts = GlucoseLab.slice(Glu.log, from, to)
  if (pts.length < 2) return ''
  const W = 320, H = 110, fc = ahead ? ahead.map(p => ({ ...p, lo: Math.max(40, p.value - p.band), hi: Math.min(400, p.value + p.band) })) : []
  const max = Math.max(220, ...pts.map(p => p[1] + 15), ...fc.map(p => p.hi + 5)), min = Math.min(50, ...pts.map(p => p[1] - 10), ...fc.map(p => p.lo - 5))
  const x = t => (t - from) / (to - from) * W, y = v => H - (v - min) / (max - min) * H
  // Break the line where readings are missing instead of drawing through the hole.
  const path = pts.map((p, i) => `${!i || p[0] - pts[i - 1][0] > 45 * 60000 ? 'M' : 'L'}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join('')
  const end = pts[pts.length - 1], xy = (t, v) => `${x(t).toFixed(1)} ${y(v).toFixed(1)}`
  const next = fc.length ? `<path class="fb" d="M${xy(...end)}${fc.map(p => 'L' + xy(p.at, p.hi)).join('')}${[...fc].reverse().map(p => 'L' + xy(p.at, p.lo)).join('')}Z"/><path class="fl" d="M${xy(...end)}${fc.map(p => 'L' + xy(p.at, p.value)).join('')}"/>` : ''
  if (fc.length) Glu.ahead = fc
  const marks = []
  for (const o of state.meals) {
    if (!isInsulinOnly(o) && eventAt(o) >= from && eventAt(o) <= to) marks.push({ t: eventAt(o), carbs: Math.round(o.nutrition.carbs) })
    for (const d of DoseMath.dosesOf(o)) if (d.units > 0 && d.at >= from && d.at <= to) marks.push({ t: d.at, units: d.units })
  }
  for (const e of Ev.list) if ((e.kind === 'low' || e.kind === 'carbs') && e.at >= from && e.at <= to) marks.push({ t: e.at, carbs: e.amount || 0 })
  // Labels that would touch share one line of text. A label starts at its line in the left half and ends at it in the right half.
  const LABEL = 76, room = t => x(t) > W / 2 ? [x(t) - LABEL, x(t)] : [x(t), x(t) + LABEL]
  const groups = []
  for (const k of marks.sort((a, b) => a.t - b.t)) {
    const g = groups[groups.length - 1]
    if (g && room(k.t)[0] < room(g.t)[1]) { g.carbs += k.carbs || 0; g.units += k.units || 0 } else groups.push({ t: k.t, carbs: k.carbs || 0, units: k.units || 0 })
  }
  // Labels in the right half end at their line, so they stay on the card.
  const mx = t => { const f = x(t) / W * 100; return f > 50 ? `right:${(100 - f).toFixed(1)}%` : `left:${f.toFixed(1)}%` }
  return `<div class="gc" tabindex="0" role="img" aria-label="${escapeHTML(label)}: from ${pts[0][1]} to ${pts[pts.length - 1][1]} mg/dL, highest ${Math.max(...pts.map(p => p[1]))}, lowest ${Math.min(...pts.map(p => p[1]))}${fc.length ? `. Forecast in 2 hours about ${fc[fc.length - 1].value}, likely ${fc[fc.length - 1].lo} to ${fc[fc.length - 1].hi}` : ''}"${fc.length ? ' data-ahead="1"' : ''} data-from="${from}" data-to="${to}" data-min="${min}" data-max="${max}" onpointermove="gluPoint(this,event)" onpointerdown="gluPoint(this,event)" onpointerleave="gluPoint(this)" onblur="gluPoint(this)" onkeydown="gluKey(this,event)" onclick="event.stopPropagation()">
    <div class="gc-m">${groups.map(g => `<span style="${mx(g.t)}">${[g.carbs ? g.carbs + ' g' : '', g.units ? Math.round(g.units * 10) / 10 + ' u' : ''].filter(Boolean).join(' · ')}</span>`).join('')}</div>
    <div class="gc-p"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <rect x="0" width="${W}" y="${y(180).toFixed(1)}" height="${(y(70) - y(180)).toFixed(1)}" class="band"/>
      ${play ? `<rect x="${x(play[0]).toFixed(1)}" width="${(x(play[1]) - x(play[0])).toFixed(1)}" y="0" height="${H}" class="play"/>` : ''}
      ${marks.map(k => `<line x1="${x(k.t).toFixed(1)}" x2="${x(k.t).toFixed(1)}" y1="0" y2="${H}" class="mk"/>`).join('')}
      ${next}<path d="${path}" class="ln"/></svg>
      <i class="gc-y" style="top:${(y(180) / H * 100).toFixed(1)}%">180</i><i class="gc-y" style="top:${(y(70) / H * 100).toFixed(1)}%">70</i>
      <i class="gc-x" hidden></i><i class="gc-d" hidden></i><span class="gc-t" hidden></span></div>
    ${lanes}
    <div class="gc-a"><span>${hhmm(from)}</span>${fc.length ? `<span class="gc-n" style="left:${(x(end[0]) / W * 100).toFixed(1)}%">Now</span>` : ''}${fc.length && x(end[0]) / W > .8 ? '' : `<span>${hhmm(to)}</span>`}</div>
  </div>`
}
// The readings on a chart, then its forecast points as [time, value, low, high].
const gluPoints = el => [...GlucoseLab.slice(Glu.log, +el.dataset.from, +el.dataset.to), ...(el.dataset.ahead ? (Glu.ahead || []).map(p => [p.at, p.value, p.lo, p.hi]) : [])]
function gluShow(el, t) {
  const [from, to, min, max] = ['from', 'to', 'min', 'max'].map(k => +el.dataset[k])
  const p = t == null ? null : gluPoints(el).reduce((b, r) => !b || Math.abs(r[0] - t) < Math.abs(b[0] - t) ? r : b, null)
  const [hair, dot, tip] = ['.gc-x', '.gc-d', '.gc-t'].map(q => el.querySelector(q))
  hair.hidden = dot.hidden = tip.hidden = !p
  el._t = p ? p[0] : null
  if (!p) return
  const left = (p[0] - from) / (to - from) * 100
  hair.style.left = dot.style.left = left + '%'
  dot.style.top = (max - p[1]) / (max - min) * 100 + '%'
  const units = el.querySelector('.day-l') ? Math.round(sportActive(p[0]) * 10) / 10 : 0
  tip.textContent = p.length > 2 ? `About ${p[1]} at ${hhmm(p[0])}, likely ${p[2]} to ${p[3]}` : `${p[1]} at ${hhmm(p[0])}${units ? `, ${units} u active` : ''}`
  const side = p.length > 2 ? 34 : 18
  tip.style.left = Math.min(100 - side, Math.max(side, left)) + '%'
}
window.gluPoint = function (el, e) {
  if (!e) { gluShow(el, null); return }
  const b = el.querySelector('.gc-p').getBoundingClientRect(), from = +el.dataset.from
  gluShow(el, from + (e.clientX - b.left) / b.width * (+el.dataset.to - from))
}
window.gluKey = function (el, e) {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  e.preventDefault()
  const pts = gluPoints(el), i = pts.findIndex(p => p[0] === el._t)
  gluShow(el, pts[Math.min(pts.length - 1, Math.max(0, i < 0 ? pts.length - 1 : i + (e.key === 'ArrowLeft' ? -1 : 1)))][0])
}

// Now page: the meal or dose being followed right now.
window.trackingHTML = function () {
  const m = state.meals.find(o => Date.now() - eventAt(o) < 8 * 3600000)
  const r = m && sensorFollow(m)
  if (!r || r.finished) return '<div id="tracking" hidden></div>'
  return `<div class="card trk" id="tracking"><div class="ins-row-h"><b>${escapeHTML((m.nutrition.mealDescription || m.description || 'Meal').slice(0, 40))}</b><span class="lbl">${span((Date.now() - r.at) / 60000)} ago</span></div>${impactHTML(m, true)}<button class="btn-link" onclick="openLastMeal('${m.id}')">See the chart</button></div>`
}

// A food whose carb count has looked off, said where the dose is read. The dose itself is not touched.
function carbNote(prev) {
  const d = deep(), g = d.groupOf.get(prev.id), f = g && d.carb.foods.find(x => x.group === g)
  return f ? `<p class="imp-w">This food ${carbLine(f)}, in all ${f.n} clean meals. Today's dose isn't changed for this.</p>` : ''
}
// Result screen: how a similar meal went.
window.lastTimeHTML = function (prev) {
  const r = sensorFollow(prev)
  if (!r || !r.finished) return ''
  const units = DoseMath.insulinGiven(prev.dose)
  return `<div class="card"><div class="ins-row-h"><b>Last time you had this</b><span class="lbl">${new Date(prev.timestamp).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${prev.nutrition.carbs} g, ${units} u</span></div>${impactHTML(prev)}${r.low < 70 ? '<p class="imp-w">Today\'s dose isn\'t changed for this, so check the total before you take it.</p>' : ''}${carbNote(prev)}</div>`
}

// ── Everything else worth recording ──────────────────────────
// events/<id>: { id, kind, at, amount, level, note, loggedAt }. They never change a dose. They
// keep disturbed meals out of the ratio, and are there to analyse later.
const EVENT_KINDS = {
  low: { name: 'Treated a low', ask: 'Fast carbs', unit: 'g', start: 15 },
  carbs: { name: 'Carbs for sport', ask: 'Carbs', unit: 'g', start: 15 },
  exercise: { name: 'Past sport', ask: 'How long', unit: 'min', start: 60, levels: SportLab.EFFORTS, sport: true },
  basal: { name: 'Long-acting insulin', ask: 'Units taken', unit: 'u' },
  unwell: { name: 'Feeling unwell', note: 'What is wrong? (optional)' },
  alcohol: { name: 'Alcohol', ask: 'Drinks', unit: '', start: 1 },
  note: { name: 'Note', note: 'Stress, bad sleep, new injection site…', needNote: true },
  sensor: { name: 'New sensor', auto: true },
  body: { name: 'WHOOP recovery', auto: true },
  settings: { name: 'Settings changed', auto: true }
}
const Ev = { list: [], hidden: new Set(), ready: false, rev: 0 }
window.Ev = Ev
async function eventsLoad() {
  try {
    const snap = await Cloud.db.collection('events').get()
    const have = new Set(Ev.list.map(e => e.id))
    snap.docs.forEach(s => { const e = s.data(); if (e && e.hidden) Ev.hidden.add(s.id); else if (e && EVENT_KINDS[e.kind] && isFinite(e.at) && !have.has(s.id)) Ev.list.push({ ...e, id: s.id }) })
    Ev.list.sort((a, b) => b.at - a.at)
    Ev.ready = true; Ev.rev++
    logSettings()
    if (Libre.feed) sensorSeen(Libre.feed.sensorStart)
    whoopApply()
    glucoseRepaint()
  } catch (e) { console.error('CarbLens: events failed to load', e) }
}
const putEventLocal = e => { Ev.list = [e, ...Ev.list.filter(x => x.id !== e.id)].sort((a, b) => b.at - a.at); Ev.rev++ }
function putEvent(e) {
  putEventLocal(e)
  const { id, ...rest } = e
  return Cloud.db ? Cloud.db.doc('events/' + id).set(rest) : Promise.reject(new Error('CarbLens storage is not connected.'))
}
// Every change to the dose settings and profile, so old meals can be read against what was set then.
function logSettings() {
  if (!Ev.ready || !Cloud.ready) return
  const now = JSON.stringify(state.settings), last = Ev.list.find(e => e.kind === 'settings')
  if (last && last.settings === now) return
  putEvent({ id: 'settings-' + Date.now(), kind: 'settings', at: Date.now(), settings: now, loggedAt: new Date().toISOString() }).catch(e => console.error('settings log failed', e))
}
function sensorSeen(start) {
  if (!start || !Ev.ready || Ev.list.some(e => e.kind === 'sensor' && Math.abs(e.at - start) < 3600000)) return
  putEvent({ id: 'sensor-' + start, kind: 'sensor', at: start, loggedAt: new Date().toISOString() }).catch(e => console.error('sensor log failed', e))
}
// What was true when a meal or dose was logged. Taken once, never rewritten.
function stampContext() {
  const now = Date.now(), l = Libre.feed && Libre.feed.latest
  for (const m of state.meals) {
    if (m.ctx || now - eventAt(m) > 10 * 60000) continue
    const s = state.settings, d = m.dose || {}
    m.ctx = {
      icr: s.icr, isf: s.isf, target: s.targetGlucose, maxBolus: s.maxBolus,
      suggested: d.total, now: d.now, later: d.later, food: d.foodDose, correction: d.correctionDose,
      active: Math.round(followEvent(m).activeBefore * 100) / 100,
      glucoseFrom: m.preGlucose ? (state.log.libreAt ? 'libre' : 'typed') : null,
      libre: l && LibreFeed.isFresh(l.at, now) ? { value: l.value, at: l.at, trend: l.trend ? l.trend.text : null } : null,
      zone: calZone()
    }
  }
}

const evName = e => e.kind === 'exercise' && e.sports ? e.sports.map(s => s.id === 'other' && e.note && e.whoop ? e.note[0].toUpperCase() + e.note.slice(1).replace(/-/g, ' ') : (SportLab.SPORTS[s.id] || {}).name || 'Sport').join(' + ') : EVENT_KINDS[e.kind].name
const evAmount = e => [e.amount != null ? `${e.amount}${EVENT_KINDS[e.kind].unit ? ' ' + EVENT_KINDS[e.kind].unit : ''}` : '', e.level || '', e.note || ''].filter(Boolean).join(', ')
const evRow = e => `<div class="ev-row"><span><b>${escapeHTML(evName(e))}</b><small>${localStamp(new Date(e.at).toISOString()).slice(0, 10) === today() ? '' : new Date(e.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', '}${hhmm(e.at)}${evAmount(e) ? ' · ' + escapeHTML(evAmount(e)) : ''}</small></span><button class="btn-link" onclick="removeEvent('${escapeHTML(e.id)}')" aria-label="Remove ${EVENT_KINDS[e.kind].name}">Remove</button></div>`
const mineToo = e => !EVENT_KINDS[e.kind].auto
// A picture for each entry, so sport and the rest read like the food rows with their photo.
const SPORT_PIC = { golf: '⛳', golfcart: '⛳', cricket: '🏏', walk: '🚶', gym: '🏋️', run: '🏃', cycle: '🚴', swim: '🏊', football: '⚽', tennis: '🎾', padel: '🎾', badminton: '🏸', other: '🏅' }
const KIND_PIC = { low: ['🩸', 'lo'], carbs: ['🍌', 'cb'], basal: ['💉', 'in'], unwell: ['🤒', ''], alcohol: ['🍷', ''], note: ['📝', ''] }
const evPic = e => e.kind === 'exercise' ? [SPORT_PIC[((e.sports || [])[0] || {}).id] || '🏅', 'sp'] : KIND_PIC[e.kind] || ['📝', '']
// The two numbers on the right: [main, under it, colour]. Sport shows how long, then glucose from start to end.
function evNums(e) {
  if (e.kind === 'exercise') {
    const past = e.at < Date.now(), r = past && sessionOutcome(e), w = (e.whoop || []).find(x => x.strain)
    return [span(e.amount), r ? `${r.start} → ${r.end}` : !past ? '' : w ? `strain ${w.strain}` : (e.level || '').toLowerCase(), '']
  }
  if (e.kind === 'low') { const pts = GlucoseLab.slice(Glu.log, e.at - 45 * 60000, e.at + 15 * 60000), min = pts.length ? Math.min(...pts.map(p => p[1])) : null; return [`${e.amount} g`, min != null && min < 80 ? `down to ${min}` : 'fast carbs', 'carb'] }
  if (e.kind === 'carbs') return [`${e.amount} g`, 'for sport', 'carb']
  if (e.kind === 'basal') return [`${e.amount} u`, 'long-acting', 'ins']
  if (e.kind === 'alcohol') return [String(e.amount), e.amount === 1 ? 'drink' : 'drinks', '']
  return ['', '', '']
}
// Under the name: the time, then what WHOOP measured or the note.
function evSub(e) {
  const w = e.kind === 'exercise' && (e.whoop || []).find(x => x.strain || x.avg)
  // Strain sits on the right when there is no glucose to show there.
  return [hhmm(e.at), e.kind === 'exercise' && e.at > Date.now() ? 'planned' : '', w && w.strain && evNums(e)[1].includes('→') ? `strain ${w.strain}` : '', w && w.avg ? `${w.avg} bpm` : '', e.kind !== 'exercise' && e.note ? e.note : ''].filter(Boolean).join(' · ')
}
window.todayEvents = () => Ev.list.filter(e => mineToo(e) && isToday(new Date(e.at).toISOString())).map(e => ({ at: e.at, html: `
        <div class="today-row${justSaved(e.id)}" role="button" tabindex="0" onclick="openEntry('${escapeHTML(e.id)}')">
          <div class="ph pic ${evPic(e)[1]}" aria-hidden="true">${evPic(e)[0]}</div>
          <div style="min-width:0"><div class="nm">${escapeHTML(evName(e))}</div><div class="tm" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHTML(evSub(e))}</div></div>
          <div class="vals"><div class="${evNums(e)[2]}">${escapeHTML(evNums(e)[0])}</div></div>
        </div>` }))
// History cards. Carbs for sport sit with sport, long-acting insulin with insulin.
window.historyEvents = () => Ev.list.filter(mineToo).map(e => ({ at: e.at, kind: e.kind === 'exercise' || e.kind === 'carbs' ? 'sport' : e.kind === 'basal' ? 'insulin' : 'other', text: evName(e) + ' ' + (e.note || ''), html: () => eventCardHTML(e) }))
function eventCardHTML(e) {
  const open = state.openEntry === e.id, id = escapeHTML(e.id), [pic, tint] = evPic(e), [main, under, colour] = evNums(e)
  return `
  <div class="hcard ${open ? 'exp' : ''}">
    <div class="hcard-hdr" role="button" tabindex="0" aria-expanded="${open}" onclick="toggleEntry('${id}')">
      <div class="hcard-l"><div class="h-thumb h-pic ${tint}" aria-hidden="true">${pic}</div><div class="h-info"><span class="h-name">${escapeHTML(evName(e))}</span><span class="h-time">${escapeHTML(evSub(e))}</span></div></div>
      <div class="hcard-r">${main ? `<span class="h-num ${colour}">${escapeHTML(main)}</span>` : ''}${under ? `<span class="h-dose">${escapeHTML(under)}</span>` : ''}</div>
    </div>
    ${open ? `<div class="hcard-body" style="display:grid;gap:10px">${e.kind === 'exercise' && e.sports ? sportPicker(e) + (e.at < Date.now() ? sessionResultHTML(e) : '') : e.level || e.note ? `<p class="set-note" style="margin:0">${escapeHTML([e.level, e.note].filter(Boolean).join(', '))}</p>` : ''}
      <div class="h-actions" style="border:0;padding:0;margin:0">${canEdit(e) ? `<button class="h-act-btn" onclick="editEvent('${id}')">Edit</button>` : ''}<button class="h-act-btn h-act-del" onclick="removeEvent('${id}')">Remove</button></div></div>` : ''}
  </div>`
}
window.toggleEntry = id => { state.openEntry = state.openEntry === id ? null : id; render() }
window.openEntry = id => { showAllHistory(); state.openEntry = id; nav('history') }
window.eventsHTML = function () {
  const c = state.ev
  if (!c) {
    return `<div class="ev-grid">${Object.entries(EVENT_KINDS).filter(([, k]) => !k.auto).map(([id, k]) => `<button class="ev-chip" onclick="openEvent('${id}')">${k.name}</button>`).join('')}</div>`
  }
  const k = EVENT_KINDS[c.kind]
  return `<section class="card sc enter" aria-label="${k.name}">
      <div class="ins-row-h" style="margin:0"><b>${k.name}</b><button class="btn-link" onclick="closeEvent()">Close</button></div>
      ${c.kind === 'basal' ? '<p class="set-note">Only a record. It isn\'t counted in your meal doses.</p>' : ''}
      ${k.ask ? `<label class="io-time"><span>${k.ask}${k.unit ? ` (${k.unit})` : ''}</span><input id="evAmount" type="number" inputmode="decimal" min="0" max="600" value="${escapeHTML(String(c.amount))}" oninput="state.ev.amount=this.value"></label>` : ''}
      ${k.sport ? `<label class="io-time"><span>Sport</span>${sportSelect(c.sport, 'state.ev.sport=this.value')}</label>` : ''}
      ${k.levels ? `<div class="seg" role="group" aria-label="How hard">${k.levels.map(l => `<button class="${c.level === l ? 'on' : ''}" aria-pressed="${c.level === l}" onclick="state.ev.level='${l}';render()">${l}</button>`).join('')}</div>` : ''}
      ${k.note ? `<textarea class="field" id="evNote" rows="2" aria-label="${k.note}" placeholder="${k.note}" oninput="state.ev.note=this.value">${escapeHTML(c.note)}</textarea>` : ''}
      <label class="io-time"><span>${c.kind === 'exercise' ? 'Started at' : 'Time'}</span><input id="evTime" type="time" value="${escapeHTML(c.time)}" oninput="state.ev.time=this.value;state.ev.touched=true"></label>
      <button class="btn-main" onclick="saveEvent()">${c.id ? 'Save changes' : 'Save'}</button>
    </section>`
}
window.openEvent = function (kind) {
  const k = EVENT_KINDS[kind], usual = Ev.list.find(e => e.kind === kind)
  const amount = kind === 'basal' ? (usual ? usual.amount : (state.settings.profile || {}).basal) : k.start
  state.ev = { kind, amount: amount == null ? '' : amount, level: k.levels ? k.levels[1] : null, note: '', sport: 'golf', time: hhmm(Date.now() - (k.sport ? 3600000 : 0)), touched: !!k.sport }
  openLog('other')
}
// Entries typed by hand can be corrected. WHOOP sessions and planned sport keep what was recorded.
const canEdit = e => !e.whoop && !String(e.id).startsWith('whoop-') && !EVENT_KINDS[e.kind].auto && (e.kind !== 'exercise' || (!e.plan && (e.sports || []).length === 1))
window.editEvent = function (id) {
  const e = Ev.list.find(x => x.id === id)
  if (!e || !canEdit(e)) return
  state.ev = { id, kind: e.kind, amount: e.amount == null ? '' : e.amount, level: e.level || null, note: e.note || '', sport: e.sports ? e.sports[0].id : 'golf', time: hhmm(e.at), touched: false }
  openLog('other')
}
window.closeEvent = () => { const was = state.ev && state.ev.id; state.ev = null; if (was) openEntry(was); else render() }
window.saveEvent = function () {
  const c = state.ev, k = EVENT_KINDS[c.kind], now = Date.now(), amount = Math.round(parseFloat(c.amount) * 10) / 10
  const old = c.id ? Ev.list.find(x => x.id === c.id) : null
  if (c.id && !old) { state.ev = null; render(); return }
  if (k.ask && !(amount > 0 && amount <= 600)) { notify(`Enter a number for "${k.ask.toLowerCase()}".`, 'err'); return }
  if (k.needNote && !c.note.trim()) { notify('Write the note first.', 'err'); return }
  let at = old ? old.at : now
  if (c.touched) {
    const t = /^(\d\d):(\d\d)/.exec(c.time || '')
    if (!t) { notify('Enter a time.', 'err'); return }
    const d = new Date(old ? old.at : now); d.setHours(+t[1], +t[2], 0, 0)      // an edit stays on its own day
    if (!old && d.getTime() > now + 60000) d.setDate(d.getDate() - 1)   // a later clock time means yesterday
    at = Math.min(now, d.getTime())
  }
  const e = old ? { ...old, at, editedAt: new Date(now).toISOString() } : { id: crypto.randomUUID(), kind: c.kind, at, loggedAt: new Date(now).toISOString() }
  if (old) { if (k.note) delete e.note; if (k.ask && amount !== old.amount) delete e.estimated }      // a field the form doesn't show is kept
  state.just = { id: e.id, at: now }
  if (k.ask) e.amount = amount
  if (k.levels) e.level = c.level
  if (k.sport) { e.sports = [{ id: c.sport, minutes: amount }]; e.active = Math.round(sportActive(at) * 10) / 10 }
  if (c.note.trim() && (k.note || !old)) e.note = c.note.trim().slice(0, 500)
  state.ev = null
  putEvent(e).then(() => { queueDrive('snapshot'); whoopApply(); notify(k.name + ' saved', 'ok') }, err => {
    console.error('event write failed', err)
    Ev.list = Ev.list.filter(x => x.id !== e.id); Ev.rev++
    if (old) putEventLocal(old)
    if (!state.ev) state.ev = c
    openLog('other'); notify('Not saved. Check your connection and try again.', 'err')
  })
  if (old) openEntry(e.id); else nav('now')
}
window.removeEvent = async function (id) {
  const e = Ev.list.find(x => x.id === id)
  if (!e || !(await askConfirm(`Remove "${evName(e)}" at ${hhmm(e.at)}?`, 'Remove'))) return
  // One that came from WHOOP is marked instead, so the next sync doesn't bring it back.
  const ids = id.startsWith('whoop-') ? [id] : (e.whoop || []).map(w => 'whoop-' + w.id)
  try {
    for (const w of ids) { await Cloud.db.doc('events/' + w).set({ kind: 'exercise', at: e.at, hidden: true }); Ev.hidden.add(w) }
    if (!ids.includes(id)) await Cloud.db.doc('events/' + id).delete()
  } catch (err) { notify('Could not remove it. Try again.', 'err'); return }
  Ev.list = Ev.list.filter(x => x.id !== id); Ev.rev++
  queueDrive('snapshot'); render()
}
// Injecting before eating changes the peak a lot, so ask once the dose is logged.
window.timingHTML = m => `<div><div class="lbl" style="margin-bottom:6px">When did you inject?</div>
  <div class="seg" role="group" aria-label="When did you inject?">${[['before', '10+ min before eating'], ['with', 'As I ate'], ['after', 'After eating']].map(([k, t]) => `<button style="padding:6px 4px;line-height:1.2;font-size:14px" class="${m.timing === k ? 'on' : ''}" aria-pressed="${m.timing === k}" onclick="setTiming('${m.id}','${k}')">${t}</button>`).join('')}</div></div>`
window.setTiming = function (id, k) {
  const m = state.meals.find(x => x.id === id)
  if (!m) return
  m.timing = m.timing === k ? null : k
  save(); render()
}
// How much there is to analyse. 14 days is the usual minimum for judging sensor data;
// 20 clean meals is this app's own bar.
function dataHTML(s) {
  const first = Glu.log[0][0], days = Math.min(14, (Date.now() - first) / 86400000), worn = Math.min(100, Math.round(s.hours / Math.max(1, days * 24) * 100))
  const done = foodMeals().map(sensorFollow).filter(r => r && r.finished), clean = done.filter(r => !r.spoiled).length
  const mine = Ev.list.filter(e => !EVENT_KINDS[e.kind].auto)
  return `<div class="card"><div class="ins-row-h"><b>Data so far</b></div>
      <div class="ins-li"><span>Sensor readings</span><b>${days < 1 ? Math.round(days * 24) + ' hours' : Math.floor(days) + ' of 14 days'}</b><span class="lbl">${worn}% of the time covered</span></div>
      <div class="ins-li"><span>Clean meals</span><b>${clean} of 20</b><span class="lbl">${done.length} followed in all</span></div>
      <div class="ins-li"><span>Other things logged</span><b>${mine.length}</b><span class="lbl">exercise, lows, long-acting insulin and more</span></div>
      ${mine.length ? `<details class="notes" style="margin-top:8px"><summary>Latest entries</summary>${mine.slice(0, 15).map(evRow).join('')}</details>` : ''}</div>`
}

// Insights: time in range, the last 24 hours, and the correction factor seen in practice.
function unitHTML() {
  const only = state.meals.filter(isInsulinOnly).map(m => ({ u: DoseMath.insulinGiven(m.dose), r: sensorFollow(m) })).filter(x => x.r && x.u > 0)
  const drops = only.filter(x => !x.r.spoiled).map(x => (x.r.start - x.r.end) / x.u), st = InsightLab.stat(drops)
  return only.length ? `<div class="card"><div class="ins-row-h"><b>What one unit does</b><span class="lbl">insulin without food</span></div>
      <p class="pg-sub">${drops.length >= 3 ? `One unit lowered you by about <b>${Math.round(st.mid)} mg/dL</b> across ${drops.length} doses (${spread(st)}). Your correction factor is set to ${isfNow()}. Talk through any difference with your diabetes team before changing it.` : `${drops.length} of the 3 clean doses needed. A clean one has no food in the 4 hours before or after, no earlier insulin still working and no low.`}</p></div>` : ''
}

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
// Insulin already injected has to stay counted, so a meal with a logged dose asks what to do with it.
window.deleteMeal = async function (id) {
  const m = state.meals.find(x => x.id === id)
  if (!m) return
  const { confirmed, assumed } = mealInsulin(m), sum = a => Math.round(a.reduce((t, d) => t + d.units, 0) * 10) / 10
  if (confirmed.length) {
    const pick = await askChoice(`You logged ${sum(confirmed)} u as taken for this meal. If you injected it, keep it so it still counts as insulin working.`, [['keep', `Delete meal, keep the ${sum(confirmed)} u`, 'btn-main'], ['all', 'I did not inject. Delete both', 'btn-sec danger-t']])
    if (pick) removeMeal(id, pick === 'keep')
    return
  }
  const note = assumed.length ? ` Its ${sum(assumed)} u will stop counting as insulin working. If you already injected, cancel and log what you took first.` : isInsulinOnly(m) ? '' : ' Its Drive copy is moved to the Drive bin.'
  if (await askConfirm(`Delete this ${isInsulinOnly(m) ? 'entry' : 'meal'} permanently?${note}`, 'Delete')) removeMeal(id, false)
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
  if (Array.isArray(d.events)) for (const e of d.events) if (e && e.id && EVENT_KINDS[e.kind] && isFinite(e.at) && !Ev.list.some(x => x.id === e.id)) putEvent(e)
  if (Array.isArray(d.glucose)) glucoseAdd(LibreFeed.parse({ v: 1, readings: d.glucose }, Date.now()).readings)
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

// ── Settings: the pages and rows that depend on Claude's connectors ──
delete SET_PAGES.ai
delete SET_PAGES.readings
const setupLink = '<a class="lnk" href="https://github.com/faisaltahir/carblens/blob/main/libre/README.md" target="_blank" rel="noopener">Setup steps</a>'
Object.assign(SET_PAGES, {
  libre: { title: 'FreeStyle Libre', html: () => `<div class="group pad" id="libreSet">${libreSetBody()}</div>
    <p class="set-note">${libreOn() ? 'Current readings fill in when you log a meal. You can always type over them.' : `Type your reading from your sensor app when you log a meal. ${setupLink}`} Add the 2-hour reading when CarbLens reminds you, or from the meal in History.</p>` },
  whoop: { title: 'WHOOP', html: () => `<div class="group pad" id="whoopSet">${whoopSetBody()}</div>
    <p class="set-note">Workouts, sleep, recovery and strain come in through your Google Drive. They never change a dose. ${Whoop.feed ? '' : setupLink}</p>` },
  drive: { title: 'Google Drive backup', html: () => `<div class="group pad">
      <p class="set-note" style="margin:0" id="cloudStatus" role="status">${escapeHTML(statusLine())}</p>
      <button class="btn-sec" onclick="syncToDrive()">Save to Drive now</button>
    </div>
    <p class="set-note">Every meal saves itself to <b>CarbLens › CarbLens Live</b> in your Drive, with its photo, a daily snapshot and a meal log sheet. A copy also stays in your CarbLens storage in Claude.</p>` },
  reminder: { title: 'Second dose reminder', html: () => `<div class="group pad">
      <p class="set-note" style="margin:0">When a dose is split, CarbLens adds a glucose check to your Google Calendar and your phone alerts you when it is due, even with CarbLens closed. Logging or skipping the second dose removes it.</p>
      <button class="btn-sec" id="calTestBtn" onclick="testPhoneReminder()">Send a test reminder</button>
      <p class="set-note" style="margin:0" id="calTestOut" role="status"></p>
    </div>` },
  sports: { title: 'Sport names', html: () => {
    const names = whoopNames()
    return `<p class="set-note">WHOOP's name for a sport can be wrong. Pick what it really is, and every workout with that name follows, old and new.</p>
      ${names.length ? `<div class="group">${names.map(n => `<div class="grow"><span><b>${escapeHTML(n.replace(/-/g, ' '))}</b><small>WHOOP's name</small></span>${sportSelect(whoopSport(n), `setWhoopName('${escapeHTML(n)}',this.value)`).replace('<select', '<select class="set-pick"')}</div>`).join('')}</div>` : '<p class="set-note">No WHOOP workouts yet.</p>'}`
  } },
  data: { title: 'Export and import', html: () => `<h2 class="set-h">Export</h2><div class="row2"><button class="btn-sec" onclick="exportPDF()">Report</button><button class="btn-sec" onclick="exportCSV()">CSV</button></div>
    <h2 class="set-h">Import</h2><div class="group pad">
      <button class="btn-sec" id="importDriveBtn" onclick="importFromDrive()">Import history from Drive</button>
      <div class="photo-btn-wrap btn-sec" style="display:flex;align-items:center;justify-content:center">Import from a backup file<input type="file" accept=".json,application/json" onchange="restoreBackup(this)" class="ph-file-inp"></div>
      <p class="set-note" style="margin:0">Meals already here are kept.</p>
    </div>` }
})
window.analysisNote = `Claude ${modelName(CLAUDE_MODELS[0])} reads your photos and descriptions using your Claude plan. No API key needed. Each meal shows which model counted it.`
function whoopSetBody() {
  return `<p class="set-note" style="margin:0" role="status">${escapeHTML(whoopStatus())}</p><button class="btn-sec" onclick="this.disabled=true;whoopRefresh()">Check for new workouts</button>`
}
// Names made only of letters, digits, spaces and a few signs, so they are safe inside a handler.
const whoopNames = () => [...new Set(sessions().map(e => whoopName(e).toLowerCase()).filter(n => /^[\w \-\/&().]+$/.test(n)))].sort()

function libreRow() {
  const l = Libre.feed && Libre.feed.latest
  if (!libreOn()) return ['Not connected', 'off']
  const bad = (Libre.feed && Libre.feed.problem) || Libre.error
  if (bad) return [escapeHTML(bad), 'bad']
  if (!Libre.feed) return ['Getting your reading…', 'off']
  if (!l) return ['Waiting for a first reading', 'off']
  if (libreFresh()) return [`Last reading ${libreAge(l.at)}`, 'ok']
  const t = new Date(l.at)
  return [`No reading since ${localStamp(t.toISOString()).slice(0, 10) === today() ? '' : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', '}${fmtTime(t.toISOString())}`, 'bad']
}
function driveRow() {
  const n = Cloud.drive.pending.length
  if (Cloud.statusKind === 'err') return ['Not saving right now. Tap to see why', 'bad']
  if (!Cloud.ready) return ['Connecting…', 'off']
  return n ? [`${n} change${n > 1 ? 's' : ''} waiting to save`, 'off'] : Cloud.drive.lastOk ? ['Everything saved', 'ok'] : ['Nothing saved yet', 'off']
}
function reminderRow() {
  const err = Object.values(Cal.errors)[0]
  return err ? [escapeHTML(calWhy(err)), 'bad'] : Object.keys(Cal.done).length ? ['On, through Google Calendar', 'ok'] : ['Through Google Calendar', 'off']
}
SET_ROWS.connections = () => [
  ['libre', 'FreeStyle Libre', libreRow()],
  ['whoop', 'WHOOP', Whoop.feed ? Whoop.feed.problem ? [escapeHTML(Whoop.feed.problem), 'bad'] : ['Connected', 'ok'] : [Whoop.looked ? 'Not connected' : 'Looking for your WHOOP file…', 'off']],
  ['drive', 'Google Drive backup', driveRow()],
  ['reminder', 'Second dose reminder', reminderRow()]
].map(([page, title, [text, kind]]) => setRow(page, title, text, kind)).join('')
SET_ROWS.extra = () => {
  const names = whoopNames(), changed = names.filter(n => (state.settings.whoopSports || {})[n])
  return names.length ? setRow('sports', 'Sport names', changed.length === 1 ? `WHOOP “${escapeHTML(changed[0].replace(/-/g, ' '))}” counts as ${SportLab.SPORTS[whoopSport(changed[0])].name.toLowerCase()}` : changed.length ? `${changed.length} WHOOP names changed` : 'What WHOOP calls your sports') : ''
}
// Only the parts that report status, so nothing being typed is touched.
function settingsPaint() {
  if (state.page !== 'settings') return
  for (const [id, html] of [['setConn', SET_ROWS.connections], ['libreSet', libreSetBody], ['whoopSet', whoopSetBody]]) {
    const el = document.getElementById(id)
    if (!el) continue
    const f = el.contains(document.activeElement) ? [...el.querySelectorAll('button')].indexOf(document.activeElement) : -1
    el.innerHTML = html()
    if (f >= 0) el.querySelectorAll('button')[f]?.focus({ preventScroll: true })
  }
}
// The saved copy is loaded over this one when the app opens, so a dose number saved before
// that would quietly go back to the old value.
window.doseSaveBlocked = () => Cloud.ready ? '' : 'CarbLens is not connected to its storage yet, so this is not saved. Try again in a moment.'
// null while the events are still loading.
window.settingsLog = () => !Ev.ready ? null : Ev.list.filter(e => e.kind === 'settings').map(e => { try { return { at: e.at, settings: JSON.parse(e.settings) } } catch (err) { return null } }).filter(Boolean)

// ── Styles for the additions ─────────────────────────────────
// ── Deeper analysis: InsightLab asked about this person's data ──
// Everything here is shown, never acted on. Each number carries how many nights, meals or
// forecasts it comes from, and a range, so a guess from a few doesn't look like a fact.
const DAY_MS = 86400000, HOUR_MS = 3600000
const localMidnight = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
const r1 = v => Math.round(v * 10) / 10
const pct = v => v > 0 && v < .005 ? 'under 1%' : Math.round(v * 100) + '%'
const signed = v => (Math.round(v) > 0 ? '+' : '') + Math.round(v)
const dayName = t => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
const spread = (s, f = Math.round) => s.n < 2 ? '' : f(s.lo) === f(s.hi) ? `all close to ${f(s.lo)}` : `${s.n >= 4 ? 'mostly ' : ''}${f(s.lo)} to ${f(s.hi)}`
const rapidDoses = () => state.meals.flatMap(m => DoseMath.dosesOf(m).filter(d => d.units > 0).map(d => ({ at: d.at, units: d.units, entry: m.id, food: !isInsulinOnly(m) && m.nutrition.carbs >= 5 })))
const fedTimes = () => [...foodMeals().filter(m => m.nutrition.carbs >= 5).map(eventAt), ...Ev.list.filter(e => e.kind === 'carbs' || e.kind === 'low').map(e => e.at)]
const mealName = m => { const t = String(m.nutrition.mealDescription || m.description || 'Meal'); return (t.split(/[:,(]| with /)[0].trim() || t).slice(0, 32) }

// What the forecast may know at time t: doses and carbs logged by then, and today's settings.
function fcInput(t, value, slope, doses) {
  const near = (doses || rapidDoses()).filter(d => d.at <= t && t - d.at < 8 * HOUR_MS), carbs = []
  for (const m of foodMeals()) { const a = eventAt(m), n = m.nutrition; if (a <= t && t - a < 5 * HOUR_MS && n.carbs > 0) carbs.push({ grams: n.carbs, agoMin: (t - a) / 60000, absorbMin: n.fat >= 40 ? 240 : 180 }) }
  for (const e of Ev.list) if ((e.kind === 'carbs' || e.kind === 'low') && e.amount > 0 && e.at <= t && t - e.at < 2 * HOUR_MS) carbs.push({ grams: e.amount, agoMin: (t - e.at) / 60000, absorbMin: 60 })
  return { value, slope, active: m => DoseMath.activeInsulin(near, t + m * 60000), carbs, isf: isfNow(), icr: clampNum(state.settings.icr, 1, 150, 10) }
}

const Deep = { key: '', v: null, paintedAt: 0 }
function deep() {
  const now = Date.now(), log = Glu.log, last = log.length ? log[log.length - 1][0] : 0
  const key = [log.length, last, state.meals.length, Ev.rev, Math.floor(now / 300000), state.settings.icr, state.settings.isf, state.meals.reduce((t, m) => t + DoseMath.insulinGiven(m.dose) + (m.timing ? 1 : 0), 0)].join('|')
  if (Deep.key === key) return Deep.v
  const from = now - 14 * DAY_MS, doses = rapidDoses()
  const sport = sessions().filter(e => e.at < now).map(e => ({ at: e.at, end: Math.min(now, endOf(e)), name: evName(e).split(',')[0] }))
  const alcohol = Ev.list.filter(e => e.kind === 'alcohol').map(e => e.at)
  const lows = InsightLab.lows(log, now - 30 * DAY_MS, now).reverse().map(l => ({ ...l, cause: InsightLab.lowCause({ at: l.at, active: DoseMath.activeInsulin(doses.filter(d => d.at <= l.at), l.at), doses, sport, alcohol }) }))
  // Tonight is left out until the morning: a night still running has no end to judge.
  const running = new Date(now).getHours() < 10 ? localMidnight(now) : null
  const nights = InsightLab.nights({ log, events: [...fedTimes(), ...doses.map(d => d.at)], dayStart: localMidnight, from: now - 30 * DAY_MS, to: now }).filter(n => n.day !== running).map(n => ({
    ...n, sport: sport.find(s => s.at < n.to && n.from - s.end < 15 * HOUR_MS) || null, alcohol: alcohol.some(a => a < n.to && n.from - a < 12 * HOUR_MS),
    basal: Ev.list.find(e => e.kind === 'basal' && e.at < n.to && n.from - e.at < 30 * HOUR_MS) || null
  }))
  const rest = nights.filter(n => !n.sport && !n.alcohol)
  // A pattern is called when two in three clean nights go the same way.
  const nightWay = rest.length < 3 ? null : ['rising', 'falling', 'level'].find(k => rest.filter(n => n.kind === k).length >= rest.length * 2 / 3) || 'mixed'
  const rows = []
  for (const meal of foodMeals()) {
    const r = sensorFollow(meal)
    if (!r || !r.finished) continue
    const n = meal.nutrition
    rows.push({ meal, r, rise: r.peak - r.start, peakMin: r.peakMin, timing: meal.timing || null, fat: n.fat >= 20 ? 'fatty' : 'lean', gi: n.glycemicIndex || null, level: GlucoseLab.levelDose(r, DoseMath.insulinGiven(meal.dose), isfNow()) })
  }
  // The rise can be read when nothing else got in its way. A low afterwards doesn't change the peak.
  const shaped = rows.filter(x => !x.r.spoiled || x.r.spoiled === 'low')
  // Meals that are the same food, by the words they share (as "last time you had this" does).
  const groups = [], groupOf = new Map()
  for (const meal of [...foodMeals()].reverse()) {
    const t = tokenize(meal.description || meal.nutrition.mealDescription)
    let g = groups.find(g => { let o = 0; t.forEach(w => { if (g.tokens.has(w)) o++ }); return t.size && o / Math.max(t.size, g.tokens.size) >= .4 })
    if (!g) { g = { name: mealName(meal), tokens: t, meals: [] }; groups.push(g) }
    g.meals.push(meal); groupOf.set(meal.id, g)
  }
  const carb = InsightLab.carbCheck(rows.filter(x => !x.r.spoiled && x.level != null).map(x => ({ group: groupOf.get(x.meal.id), carbs: x.meal.nutrition.carbs, level: x.level, icr: (x.meal.ctx && x.meal.ctx.icr) || x.meal.icr || state.settings.icr })))
  // Carb counts the person corrected by hand, where it happened twice or more for one food, the same way.
  const edits = groups.map(g => {
    const f = g.meals.filter(m => m.aiCarbs > 0 && m.aiCarbs !== m.nutrition.carbs).map(m => m.nutrition.carbs / m.aiCarbs)
    return f.length >= 2 && (f.every(x => x > 1) || f.every(x => x < 1)) ? { group: g, n: f.length, of: g.meals.length, rel: InsightLab.stat(f).mid } : null
  }).filter(Boolean)
  Deep.key = key
  return Deep.v = {
    now, m: InsightLab.metrics(log, from, now), prof: InsightLab.profile(log, from, now, t => new Date(t).getHours()), lows, nights, rest, nightWay, nightStat: InsightLab.stat(rest.map(n => n.perHour)),
    scores: InsightLab.backtest(log, from, now, (t, v) => fcInput(t, v, InsightLab.slopeAt(log, t), doses), [30, 60, 90, 120]),
    rows, shaped, timing: InsightLab.shape(shaped, x => x.timing), fat: InsightLab.shape(shaped, x => x.fat), gi: InsightLab.shape(shaped, x => x.gi), carb, edits, groupOf
  }
}

// ── Now: where glucose is heading ──
function forecastAt(mins) {
  const l = libreFresh()
  if (!l) return null
  let slope = InsightLab.slopeAt(Glu.log, l.at)
  if (slope == null && l.trend) slope = (l.trend.dir === 'steady' ? 0 : l.trend.dir === 'rising' ? 1 : -1) * (/fast/.test(l.trend.text) ? 2.5 : 1.5)
  const sc = deep().scores
  return InsightLab.forecast(fcInput(l.at, l.value, slope), mins).map(p => ({ ...p, at: l.at + p.min * 60000, band: Math.round(InsightLab.bandAt(sc, p.min)) }))
}
const nowForecast = () => forecastAt([30, 60])
// The dotted line on the chart: every 5 minutes for 2 hours.
const FC_PATH = Array.from({ length: 24 }, (_, i) => (i + 1) * 5)
const fcRange = p => `${Math.max(40, p.value - p.band)} to ${p.value + p.band}`
// 'low' when the estimate itself goes under 70. 'may' only when it is also heading down, or a wide range would warn all day.
const fcRisk = (f, value) => f.find(p => p.value < 70) ? 'low' : f.find(p => p.value - p.band < 70 && p.value <= value - 10) ? 'may' : null
function forecastHTML() {
  const f = nowForecast()
  if (!f) return ''
  const risk = fcRisk(f, libreFresh().value), low = risk === 'low' && f.find(p => p.value < 70), may = risk === 'may' && f.find(p => p.value - p.band < 70)
  return `<div class="fc">
      <div class="fc-n">${f.map(p => `<div><span>By ${hhmm(p.at)}</span><b${p.value < 70 ? ' class="lo"' : ''}>about ${p.value}</b><small>likely ${fcRange(p)}</small></div>`).join('')}</div>
      <p${low ? ' class="bad"' : ''}>${low ? `Likely under 70 by about ${hhmm(low.at)}. Keep fast carbs close and look again in 15 minutes. ` : may ? `Could dip under 70 by ${hhmm(may.at)}. ` : ''}An estimate from your arrow, the insulin working and recent carbs. The dotted line on the chart runs to 2 hours. Beyond 30 minutes, treat it as a rough guide.</p>
    </div>`
}

// ── Now: long-acting insulin, asked once a day ──
// Nights can only be read against the long-acting dose, and it is the entry most easily forgotten.
function basalAskHTML() {
  if (!Ev.ready) return ''
  const last = Ev.list.find(e => e.kind === 'basal'), now = Date.now()
  if ((last && now - last.at < 22 * HOUR_MS) || localStorage.getItem('cl_basal_skip') === today()) return ''
  const usual = Number(last ? last.amount : (state.settings.profile || {}).basal) || 0
  return `<section class="card ask enter" aria-label="Long-acting insulin">
      <div><b>Long-acting insulin today?</b><p>${last ? `Last logged ${dayName(last.at)} at ${hhmm(last.at)}.` : 'Not logged yet.'} Your nights can only be read against it.</p></div>
      <div class="ask-b">${usual ? `<button class="btn-main" onclick="logBasal(${usual})">Took ${usual} u now</button>` : ''}<button class="btn-sec" onclick="openEvent('basal')">${usual ? 'Other time or dose' : 'Log it'}</button><button class="btn-link" onclick="skipBasal()">Not today</button></div>
    </section>`
}
window.logBasal = function (units) {
  const now = Date.now(), e = { id: crypto.randomUUID(), kind: 'basal', at: now, amount: units, loggedAt: new Date(now).toISOString() }
  state.just = { id: e.id, at: now }
  putEvent(e).then(() => { queueDrive('snapshot'); notify(`Long-acting insulin saved: ${units} u`, 'ok') }, err => {
    console.error('basal write failed', err)
    Ev.list = Ev.list.filter(x => x.id !== e.id); Ev.rev++
    render(); notify('Not saved. Check your connection and try again.', 'err')
  })
  render()
}
window.skipBasal = () => { try { localStorage.setItem('cl_basal_skip', today()) } catch (e) {} render() }

// ── Now: the bedtime check ──
// What is logged that bears on tonight, in one place. It lists reasons a low is more likely.
// It never suggests insulin.
const bedHours = () => { const h = new Date().getHours(); return h >= 21 || h < 4 }
function bedHTML() {
  if (!state.bed) return bedHours() ? `<button class="btn-sec" style="min-height:48px" onclick="openBed()">Bedtime check</button>` : ''
  const now = Date.now(), l = libreFresh(), active = sportActive(now), f = nowForecast(), d = deep(), why = [], rows = []
  const row = (k, v, sub) => rows.push(`<div class="ins-li"><span>${k}</span><b>${v}</b><span class="lbl">${sub}</span></div>`)
  row('Glucose', l ? l.value : '–', l ? `${l.trend ? l.trend.text + ', ' : ''}${libreAge(l.at)}` : 'No fresh reading. Check your Libre.')
  if (l && l.trend && l.trend.dir === 'falling') why.push('you are falling')
  let clear = now
  while (clear < now + 8 * HOUR_MS && sportActive(clear) >= .3) clear += 15 * 60000
  row('Rapid insulin working', active >= .1 ? r1(active) + ' u' : 'None', active >= .3 ? `mostly gone by ${hhmm(clear)}` : 'nothing left to act')
  if (active >= .5) why.push(`${r1(active)} u of rapid insulin is still working`)
  if (f) row('In an hour', 'about ' + f[1].value, 'likely ' + fcRange(f[1]))
  if (f && l && fcRisk(f, l.value)) why.push('the next hour could take you under 70')
  const sport = sessions().find(e => endOf(e) <= now && now - endOf(e) < 15 * HOUR_MS)
  if (sport) { row('Sport', escapeHTML(evName(sport).split(',')[0]), `ended ${hhmm(endOf(sport))}, lows more likely until ${hhmm(endOf(sport) + 15 * HOUR_MS)}`); why.push('you played sport today') }
  const drink = Ev.list.find(e => e.kind === 'alcohol' && now - e.at < 12 * HOUR_MS)
  if (drink) { row('Alcohol', 'Logged', 'at ' + hhmm(drink.at)); why.push('alcohol can bring glucose down hours later') }
  const low = d.lows.find(x => now - x.last < 24 * HOUR_MS)
  if (low) { row('Low today', low.min, 'at ' + hhmm(low.at)); why.push('you were low in the last 24 hours') }
  const basal = Ev.list.find(e => e.kind === 'basal' && now - e.at < 24 * HOUR_MS)
  row('Long-acting insulin', basal ? basal.amount + ' u' : 'Not logged', basal ? 'at ' + hhmm(basal.at) : 'in the last 24 hours')
  const ns = d.nightStat
  if (ns && ns.n >= 3) { row('Your clean nights', signed(ns.mid) + ' an hour', `${ns.n} nights, ${spread(ns, signed)}`); if (d.nightWay === 'falling') why.push('your nights tend to fall') }
  else row('Your clean nights', `${ns ? ns.n : 0} of 3`, 'needed before a pattern shows')
  const isLow = l && l.value < 70
  return `<section class="card sc enter" aria-label="Bedtime check">
      <div class="ins-row-h" style="margin:0"><b>Bedtime check</b><button class="btn-link" onclick="state.bed=false;render()">Close</button></div>
      <div class="sp-adv" style="border:0;padding:0"><h4${isLow || why.length ? ' class="bad"' : ''}>${isLow ? 'Treat the low before you sleep' : why.length ? 'Lows are more likely tonight' : 'Nothing stands out tonight'}</h4>
        <ul>${isLow ? '<li>Take 15 g of fast carbs and check again in 15 minutes.</li>' : ''}${why.length ? `<li>Because ${escapeHTML(why.join(', '))}.</li><li>Keep fast carbs by the bed${sport ? ' and set your Libre low alarm to <b>80</b> tonight' : ', and check that your Libre low alarm is on'}.</li>` : ''}${active >= .5 ? `<li>Your glucose will keep moving until about <b>${hhmm(clear)}</b>.</li>` : ''}<li>This reads what is logged. It is not a promise, and your Libre alarms stay the safety net.</li></ul></div>
      <div>${rows.join('')}</div>
    </section>`
}
window.openBed = () => { state.bed = true; render(); libreFetch() }
window.nowExtraHTML = () => basalAskHTML() + bedHTML()

// ── Insights: findings first, then one tab per subject ──
const CAUSE = { stacked: 'Doses stacked', meal: 'Meal dose', correction: 'Correction', sport: 'Sport', alcohol: 'Alcohol', unexplained: 'Nothing logged' }
function causeText(l) {
  const c = l.cause, m = c.entry && state.meals.find(x => x.id === c.entry)
  const main = {
    stacked: 'Two separate doses of rapid insulin were working at once.',
    meal: m ? `${DoseMath.insulinGiven(m.dose)} u for ${Math.round(m.nutrition.carbs)} g (${escapeHTML(mealName(m))}) turned out to be more than the meal needed, or the carbs were counted too high.` : 'The meal dose turned out to be more than the meal needed.',
    correction: 'A dose taken without food brought you down too far.',
    sport: c.sport ? `${escapeHTML(c.sport.name)} ended ${span(Math.max(0, (l.at - c.sport.end) / 60000))} before, with no rapid insulin working.` : '',
    alcohol: 'Alcohol was logged in the 12 hours before, with no rapid insulin working.',
    unexplained: 'No rapid insulin, sport or alcohol was logged near it. Lows like this point at long-acting insulin.'
  }[c.kind]
  return main + (c.also.includes('sport') ? ' Sport that day will have added to it.' : '') + (c.also.includes('alcohol') ? ' Alcohol was also logged.' : '')
}
const TIMING = { before: '10+ min before', with: 'As you ate', after: 'After eating' }
// Two groups can be told apart when each has 5 meals and their usual ranges don't overlap.
const apart = (a, b) => a && b && a.n >= 5 && b.n >= 5 && (a.rise.lo > b.rise.hi || b.rise.lo > a.rise.hi)

function findings(d, c) {
  const out = [], m = d.m, days = m ? m.hours / 24 : 0, add = (score, tab, title, text) => out.push({ score, tab, title, text })
  const since = `${days < 2 ? Math.round(m ? m.hours : 0) + ' hours' : Math.round(days) + ' days'} of readings`
  if (m && days >= 3 && m.veryLow > .01) add(100, 'glucose', `Under 54 for ${pct(m.veryLow)} of the time`, `The target is under 1%. From ${since}.`)
  if (m && days >= 3 && m.low > .04) add(90, 'glucose', `Under 70 for ${pct(m.low)} of the time`, `The target is under 4%. From ${since}.`)
  if (d.lows.length) {
    const by = {}; d.lows.forEach(l => { by[l.cause.kind] = (by[l.cause.kind] || 0) + 1 })
    const [kind, n] = Object.entries(by).sort((a, b) => b[1] - a[1])[0]
    add(84 + Math.min(4, d.lows.length), 'glucose', `${d.lows.length} low${d.lows.length > 1 ? 's' : ''} in the last 30 days`, d.lows.length === 1 ? causeText(d.lows[0]) : `${n} of ${d.lows.length} trace to: ${CAUSE[kind].toLowerCase()}. Each one is explained under Glucose.`)
  }
  const ns = d.nightStat
  if (d.nightWay === 'rising' || d.nightWay === 'falling') add(d.nightWay === 'falling' ? 89 : 75, 'glucose', `Your clean nights ${d.nightWay === 'rising' ? 'rise' : 'fall'} about ${Math.abs(Math.round(ns.mid))} an hour`, `${d.rest.filter(n => n.kind === d.nightWay).length} of ${ns.n} nights with no late food, rapid insulin, sport or alcohol moved more than 30. Worth showing your diabetes team.`)
  if (c.dataICR != null && c.ratioRange && !c.inside && !c.lowsFirst && Math.abs(c.dataICR - c.setICR) > .5) add(60, 'meals', `Your meals point to 1:${c.dataICR}, and you use 1:${c.setICR}`, `From ${c.nICR} meals, ranging 1:${c.ratioRange[0]} to 1:${c.ratioRange[1]}. A question for your diabetes team, not a change to make alone.`)
  if (m && days >= 3 && m.cv > 36) add(55, 'glucose', `Your glucose swings more than the target`, `Variation is ${Math.round(m.cv)}%, and the target is 36% or less. From ${since}.`)
  if (m && days >= 3 && m.high > .25) add(50, 'glucose', `Over 180 for ${pct(m.high)} of the time`, `The target is under 25%. From ${since}.`)
  const tb = d.timing.find(x => x.key === 'before'), tw = d.timing.find(x => x.key === 'with'), ta = d.timing.find(x => x.key === 'after')
  for (const [late, name] of [[tw, 'as you eat'], [ta, 'after eating']]) if (apart(tb, late) && tb.rise.mid < late.rise.mid) add(52, 'meals', `Injecting before eating lowers your peak by about ${Math.round(late.rise.mid - tb.rise.mid)}`, `Middle rise ${Math.round(tb.rise.mid)} when you inject 10 minutes or more before (${tb.n} meals), ${Math.round(late.rise.mid)} when you inject ${name} (${late.n} meals).`)
  for (const f of d.carb.foods.slice(0, 1)) add(45, 'meals', `${escapeHTML(f.group.name)} needs ${Math.round(Math.abs(f.rel - 1) * 100)}% ${f.rel > 1 ? 'more' : 'less'} insulin than its carb count suggests`, `In all ${f.n} clean meals of it. The carb count may be ${f.rel > 1 ? 'low' : 'high'}, or the food acts differently for you.`)
  if (m && days >= 3 && m.inRange >= .7 && m.low <= .04) add(30, 'glucose', `In range ${pct(m.inRange)} of the time`, `The target is over 70%, with under 4% below 70. You meet both. From ${since}.`)
  if (d.scores[60].n >= InsightLab.SCORED_MIN) add(20, 'glucose', `The one-hour forecast is usually within ${Math.round(d.scores[60].mid)}`, `Half of ${d.scores[60].n} past forecasts landed that close, and 4 in 5 within ${Math.round(d.scores[60].p80)}.`)
  if (days < 14) add(m ? (days < 3 ? 25 : 10) : 95, 'glucose', m ? `${since[0].toUpperCase() + since.slice(1)} so far` : 'No sensor readings yet', 'A full picture takes 14 days. Nights need about a week, and meal patterns 20 to 30 meals.')
  return out.sort((a, b) => b.score - a.score).slice(0, 3)
}
function findingsHTML(d, c) {
  const f = findings(d, c)
  return `<section class="card find" aria-label="What matters most"><div class="ins-row-h"><b>What matters most</b><span class="lbl">right now</span></div>
      ${f.map((x, i) => `<button class="find-r" onclick="setInsTab('${x.tab}')"><i aria-hidden="true">${i + 1}</i><span><b>${x.title}</b><small>${x.text}</small></span></button>`).join('')}</section>`
}

function clinicHTML(d) {
  const m = d.m
  if (!m) return '<div class="card"><b>Your glucose</b><p class="set-note" style="margin:6px 0 0">No sensor readings yet.</p></div>'
  const days = m.hours / 24, mid = Math.round(m.inRange * 100), high = Math.round(m.high * 100), low = Math.round(m.low * 100)
  const li = (k, v, target, ok) => `<div class="ins-li"><span>${k}</span><b${ok === false ? ' class="warn-t"' : ''}>${v}</b><span class="lbl">${target}${ok == null ? '' : ok ? ' · met' : ' · not met'}</span></div>`
  return `<div class="card">
      <div class="ins-row-h"><b>Your glucose</b><span class="lbl">${days < 2 ? Math.round(m.hours) + ' hours' : Math.round(days) + ' days'} of readings</span></div>
      <div class="ins-stack" role="img" aria-label="${mid}% in range, ${high}% high, ${low}% low">${mid ? `<i class="s" style="flex:${mid}"></i>` : ''}${high ? `<i class="w" style="flex:${high}"></i>` : ''}${low ? `<i class="l" style="flex:${low}"></i>` : ''}</div>
      <div class="ins-legend"><span><i class="s"></i>70 to 180</span><span><i class="w"></i>High</span><span><i class="l"></i>Low</span></div>
      <div style="margin-top:10px">
      ${li('In range, 70 to 180', pct(m.inRange), 'Target over 70%', m.inRange > .7)}
      ${li('Under 70', pct(m.low), 'Target under 4%', m.low < .04)}
      ${li('Under 54', pct(m.veryLow), 'Target under 1%', m.veryLow < .01)}
      ${li('Over 180', pct(m.high), 'Target under 25%', m.high < .25)}
      ${li('Over 250', pct(m.veryHigh), 'Target under 5%', m.veryHigh < .05)}
      ${li('Swings', Math.round(m.cv) + '%', 'Variation, target 36% or less', m.cv <= 36)}
      ${li('Average', Math.round(m.mean), 'mg/dL')}
      ${li('Estimated HbA1c', m.gmi.toFixed(1) + '%', 'Worked out from your average, not a lab result')}
      </div>
      <p class="set-note" style="margin:10px 0 0">${days < 14 || m.coverage < .7 ? `These targets are meant for 14 days with readings 70% of the time. You have ${days < 2 ? Math.round(m.hours) + ' hours' : Math.floor(days) + ' days'}, so read them as a first look.` : 'From the last 14 days. Targets are the international consensus for adults with type 1 diabetes.'}</p>
    </div>`
}
// Glucose by hour of the day: light band for 8 in 10 readings, dark band for half, line for the middle.
function hoursHTML(d) {
  const p = d.prof.filter(h => h.mid != null)
  if (!d.m) return ''
  // Under 3 days this would only be today's chart drawn again.
  if (d.m.hours < 72 || p.length < 6) return `<div class="card"><div class="ins-row-h"><b>Your day, hour by hour</b><span class="lbl">${Math.floor(d.m.hours / 24)} of 3 days</span></div><p class="set-note" style="margin:0">After 3 days of readings this shows the hours where you usually run high or low.</p></div>`
  const W = 240, H = 110, max = Math.max(220, ...p.map(h => h.p90 + 15)), min = Math.min(50, ...p.map(h => h.p10 - 10)), y = v => H - (v - min) / (max - min) * H
  const band = (a, b, cls) => p.map(h => `<rect x="${h.h * 10}" width="10" y="${y(h[b]).toFixed(1)}" height="${Math.max(.8, y(h[a]) - y(h[b])).toFixed(1)}" class="${cls}"/>`).join('')
  const line = p.map((h, i) => `${!i || p[i - 1].h !== h.h - 1 ? 'M' : 'L'}${h.h * 10 + 5} ${y(h.mid).toFixed(1)}`).join('')
  const hi = p.reduce((a, b) => b.mid > a.mid ? b : a), lo = p.reduce((a, b) => b.mid < a.mid ? b : a), hr = h => String(h).padStart(2, '0') + ':00'
  const days = Math.max(1, Math.round(Math.max(...p.map(h => h.n)) / 4))
  return `<div class="card"><div class="ins-row-h"><b>Your day, hour by hour</b><span class="lbl">from ${days} day${days > 1 ? 's' : ''}</span></div>
      <div class="gc" tabindex="0" role="img" aria-label="Glucose by hour of the day. Highest around ${hr(hi.h)}, middle value ${Math.round(hi.mid)}. Lowest around ${hr(lo.h)}, middle value ${Math.round(lo.mid)}." onpointermove="hourPoint(this,event)" onpointerdown="hourPoint(this,event)" onpointerleave="hourPoint(this)" onblur="hourPoint(this)" onkeydown="hourKey(this,event)">
        <div class="gc-p hp" style="margin-top:22px"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
          ${band('p10', 'p90', 'b80')}${band('p25', 'p75', 'b50')}
          <line x1="0" x2="${W}" y1="${y(180).toFixed(1)}" y2="${y(180).toFixed(1)}" class="mk"/><line x1="0" x2="${W}" y1="${y(70).toFixed(1)}" y2="${y(70).toFixed(1)}" class="mk"/>
          <path d="${line}" class="ln"/></svg>
          <i class="gc-y" style="top:${(y(180) / H * 100).toFixed(1)}%">180</i><i class="gc-y" style="top:${(y(70) / H * 100).toFixed(1)}%">70</i>
          <i class="gc-x" hidden></i><span class="gc-t" hidden></span></div>
        <div class="gc-a"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>
      </div>
      <div class="ins-legend"><span><i class="k50"></i>Half of readings</span><span><i class="k80"></i>8 in 10</span><span><i class="kln"></i>Middle</span></div>
      <p class="set-note" style="margin:10px 0 0">Highest around <b>${hr(hi.h)}</b> (middle ${Math.round(hi.mid)}), lowest around <b>${hr(lo.h)}</b> (middle ${Math.round(lo.mid)}).${days < 5 ? ' With this few days, one meal can shape an hour.' : ''}</p></div>`
}
function hourShow(el, h) {
  const p = h == null ? null : deep().prof[h], [hair, tip] = ['.gc-x', '.gc-t'].map(q => el.querySelector(q))
  const ok = p && p.mid != null
  hair.hidden = tip.hidden = !ok
  el._h = ok ? h : null
  if (!ok) return
  hair.style.left = (h + .5) / 24 * 100 + '%'
  tip.textContent = `${String(h).padStart(2, '0')}:00  middle ${Math.round(p.mid)}, mostly ${Math.round(p.p25)} to ${Math.round(p.p75)}`
  tip.style.left = Math.min(62, Math.max(38, (h + .5) / 24 * 100)) + '%'
}
window.hourPoint = function (el, e) {
  if (!e) { hourShow(el, null); return }
  const b = el.querySelector('.gc-p').getBoundingClientRect()
  hourShow(el, Math.min(23, Math.max(0, Math.floor((e.clientX - b.left) / b.width * 24))))
}
window.hourKey = function (el, e) {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  e.preventDefault()
  const have = deep().prof.filter(h => h.mid != null).map(h => h.h), i = have.indexOf(el._h)
  hourShow(el, have[Math.min(have.length - 1, Math.max(0, i < 0 ? 0 : i + (e.key === 'ArrowLeft' ? -1 : 1)))])
}
function lowsHTML(d) {
  if (!d.m) return ''
  const by = {}; d.lows.forEach(l => { by[l.cause.kind] = (by[l.cause.kind] || 0) + 1 })
  return `<div class="card"><div class="ins-row-h"><b>Lows, and why</b><span class="lbl">last 30 days</span></div>
      ${d.lows.length ? `<div class="wh" style="margin-bottom:6px">${Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, n]) => `<span>${CAUSE[k]} <b>${n}</b></span>`).join('')}</div>
      ${d.lows.slice(0, 8).map(l => `<div class="ev-row"><span><b>${dayName(l.at)}, ${hhmm(l.at)}: down to ${l.min}${l.last - l.at >= 20 * 60000 ? ', for ' + span((l.last - l.at) / 60000) : ''}</b><small>${causeText(l)}</small></span></div>`).join('')}
      <p class="set-note" style="margin:8px 0 0">The cause is the likeliest one from what was logged around each low. It is a reading of the log, not a diagnosis.</p>` : '<p class="set-note" style="margin:0">No readings under 70 in this time.</p>'}</div>`
}
function nightsHTML(d) {
  if (!d.m) return ''
  const ns = d.nightStat, n = ns ? ns.n : 0, basal = Ev.list.find(e => e.kind === 'basal')
  const way = d.nightWay, same = way && way !== 'mixed' ? d.rest.filter(x => x.kind === way).length : 0
  const says = !ns || n < 3 ? `${n} of 3 clean nights so far. A clean night has no food or rapid insulin from 4 hours before, and no sport or alcohol that day.`
    : `On ${n} clean nights you moved a middle of <b>${signed(ns.mid)} an hour</b> (${spread(ns, signed)}). ${way === 'rising' ? `${same} of them rose by more than 30. Nights that keep rising can mean the long-acting dose runs short.` : way === 'falling' ? `${same} of them fell by more than 30. Nights that keep falling can mean the long-acting dose is more than you need.` : way === 'level' ? `${same} of them stayed within 30 from start to end.` : 'They don\'t go one way: some rise and some fall.'}${way === 'rising' || way === 'falling' ? ' Show this to your diabetes team before changing anything.' : ''}`
  const tag = x => x.sport ? 'after ' + escapeHTML(x.sport.name.toLowerCase()) : x.alcohol ? 'after alcohol' : x.basal ? `on ${x.basal.amount} u` : 'long-acting not logged'
  return `<div class="card"><div class="ins-row-h"><b>Your nights</b><span class="lbl">${basal ? `long-acting ${basal.amount} u` : 'long-acting not logged'}</span></div>
      <p class="set-note" style="margin:0 0 8px">${says}</p>
      ${d.nights.slice(0, 7).map(x => `<div class="ins-li"><span>To ${dayName(x.day)}</span><b class="${x.low ? 'warn-t' : ''}">${x.start} → ${x.end}</b><span class="lbl">${hhmm(x.from)} to ${hhmm(x.to)}, ${x.kind}${x.low ? ', down to ' + x.min : ''}, ${tag(x)}</span></div>`).join('')}</div>`
}
function scoreHTML(d) {
  const a = d.scores[30], b = d.scores[60]
  if (!a.n) return ''
  const one = (s, name) => s.n ? `<div class="ins-li"><span>${name} ahead</span><b>within ${Math.round(s.mid)}</b><span class="lbl">half of ${s.n} forecasts; 4 in 5 within ${Math.round(s.p80)}; saying “no change” gets within ${Math.round(s.flat)}${Math.abs(s.bias) >= 8 ? `; runs ${s.bias > 0 ? 'high' : 'low'} by about ${Math.abs(Math.round(s.bias))}` : ''}</span></div>` : ''
  return `<div class="card"><div class="ins-row-h"><b>How good the forecast is</b><span class="lbl">checked against your sensor</span></div>
      ${one(a, '30 minutes')}${one(b, '1 hour')}${one(d.scores[90], '1½ hours')}${one(d.scores[120], '2 hours')}
      <p class="set-note" style="margin:8px 0 0">The forecast on Now is made again for past readings, from what was logged then, and compared with what happened. ${b.n >= InsightLab.SCORED_MIN ? 'Its range on Now comes from these results.' : `Until ${InsightLab.SCORED_MIN} are checked, Now shows a wider standard range.`}</p></div>`
}
function shapeHTML(d) {
  if (!d.rows.length) return ''
  const asked = d.shaped.filter(x => x.timing).length
  const group = (title, list, names) => {
    const rows = names.map(([k, name]) => [name, list.find(x => x.key === k)]).filter(x => x[1])
    return rows.length ? `<div class="lbl" style="margin:12px 0 2px">${title}</div>${rows.map(([name, g]) => `<div class="ins-li"><span>${name}</span><b>${signed(g.rise.mid)}</b><span class="lbl">${g.n} meal${g.n > 1 ? 's' : ''}${g.n > 1 ? ', ' + spread(g.rise, signed) : ''}; peak after ${span(g.peakMin.mid)}</span></div>`).join('')}` : ''
  }
  const tb = d.timing.find(x => x.key === 'before'), late = ['with', 'after'].map(k => d.timing.find(x => x.key === k)).filter(Boolean).sort((a, b) => b.n - a.n)[0]
  const verdict = apart(tb, late) ? `Injecting 10 minutes or more before eating ${tb.rise.mid < late.rise.mid ? 'lowers' : 'does not lower'} your peak: ${Math.round(tb.rise.mid)} against ${Math.round(late.rise.mid)}.`
    : `Not enough to compare yet. It takes 5 meals of each kind, with ranges that don't overlap. Timing is answered on ${asked} of ${d.shaped.length} usable meals.`
  return `<div class="card"><div class="ins-row-h"><b>How high you rise after eating</b><span class="lbl">${d.shaped.length} usable meals</span></div>
      <p class="set-note" style="margin:0">${verdict}</p>
      ${group('By when you injected', d.timing, Object.entries(TIMING))}${group('By fat in the meal', d.fat, [['lean', 'Under 20 g fat'], ['fatty', '20 g fat or more']])}${group('By how fast the carbs act', d.gi, [['high', 'Fast'], ['medium', 'Medium'], ['low', 'Slow']])}
      <p class="set-note" style="margin:10px 0 0">The rise is from the start to the peak in the 4 hours after. Meals with other food, insulin or sport in the way are left out.</p></div>`
}
const carbLine = f => `needed ${Math.round(Math.abs(f.rel - 1) * 100)}% ${f.rel > 1 ? 'more' : 'less'} insulin than its carbs suggest`
function carbHTML(d) {
  const rows = [
    ...d.carb.foods.map(f => `<div class="ins-li"><span>${escapeHTML(f.group.name)}</span><b>${f.rel > 1 ? '+' : '−'}${Math.round(Math.abs(f.rel - 1) * 100)}%</b><span class="lbl">${carbLine(f)}, in all ${f.n} clean meals</span></div>`),
    ...d.edits.map(e => `<div class="ins-li"><span>${escapeHTML(e.group.name)}</span><b>${e.rel > 1 ? '+' : '−'}${Math.round(Math.abs(e.rel - 1) * 100)}%</b><span class="lbl">you corrected Claude's count ${e.rel > 1 ? 'up' : 'down'} on ${e.n} of ${e.of} meals</span></div>`)
  ]
  return `<div class="card"><div class="ins-row-h"><b>Carb counts to question</b><span class="lbl">${d.carb.n} clean meals</span></div>
      ${rows.join('') || `<p class="set-note" style="margin:0">${d.carb.n < 6 ? `${d.carb.n} of 6 clean meals needed before foods can be compared.` : 'No food stands out. A food is listed after 3 clean meals that all needed 20% more, or less, insulin than your other meals.'}</p>`}
      ${rows.length ? '<p class="set-note" style="margin:8px 0 0">The count may be off, or the food may act differently for you. Tell Claude on the meal in History and it will use that next time.</p>' : ''}</div>`
}
window.setInsTab = t => { state.insTab = t; window.scrollTo(0, 0); render() }
window.insightsHTML = function (P, c) {
  const d = deep(), s = GlucoseLab.summary(Glu.log, d.now - 14 * DAY_MS, d.now)
  const empty = t => `<div class="card"><p class="set-note" style="margin:0">${t}</p></div>`
  const tabs = { top: 'Top 3', glucose: 'Glucose', meals: 'Meals', sport: 'Sport', body: 'Body' }
  const tab = tabs[state.insTab] ? state.insTab : 'top'
  const body = {
    top: () => findingsHTML(d, c) + P.narr + (s ? dataHTML(s) : ''),
    glucose: () => clinicHTML(d) + hoursHTML(d) + lowsHTML(d) + nightsHTML(d) + unitHTML() + scoreHTML(d),
    meals: () => c.meals ? P.ratio + shapeHTML(d) + P.tod + carbHTML(d) + P.twoHour + P.watch + P.days + P.macros + P.gi : empty('No meals logged yet.'),
    sport: () => sportInsightsHTML() || empty('No sport yet. Plan one under Log, or connect WHOOP.'),
    body: () => whoopInsightsHTML() || empty('Nothing from WHOOP yet.')
  }[tab]()
  return `<div class="pg insp">${P.head}<div class="seg seg5 hk" role="group" aria-label="Insights about">${Object.entries(tabs).map(([k, t]) => `<button class="${tab === k ? 'on' : ''}" aria-pressed="${tab === k}" onclick="setInsTab('${k}')">${t}</button>`).join('')}</div>${body}</div>`
}

// ── "Ask Claude": a review of the worked-out results from every source ──
function reviewFacts(d) {
  const m = d.m, st = s => s ? { n: s.n, middle: r1(s.mid), from: r1(s.lo), to: r1(s.hi) } : null
  const grp = list => list.map(g => ({ group: g.key, meals: g.n, riseToPeak: st(g.rise), minutesToPeak: st(g.peakMin) }))
  const body = Ev.list.filter(e => e.kind === 'body').slice(0, 7).map(e => ({ day: dayName(e.at), sleepHours: e.sleepMin ? r1(e.sleepMin / 60) : null, recovery: e.recovery, hrv: e.hrv, restingHr: e.rhr, strain: e.strain, steps: e.steps }))
  return {
    settings: { carbRatio: state.settings.icr, correctionFactor: state.settings.isf, target: state.settings.targetGlucose },
    glucose: m ? { daysOfReadings: r1(m.hours / 24), inRangePct: Math.round(m.inRange * 100), under70Pct: r1(m.low * 100), under54Pct: r1(m.veryLow * 100), over180Pct: r1(m.high * 100), over250Pct: r1(m.veryHigh * 100), variationPct: Math.round(m.cv), average: Math.round(m.mean), estimatedHbA1c: r1(m.gmi) } : null,
    byHour: !d.m || d.m.hours < 72 ? 'needs 3 days of readings' : d.prof.filter(h => h.mid != null).map(h => ({ hour: h.h, middle: Math.round(h.mid), from: Math.round(h.p25), to: Math.round(h.p75) })),
    lows: d.lows.slice(0, 12).map(l => ({ when: `${dayName(l.at)} ${hhmm(l.at)}`, lowest: l.min, minutes: Math.round((l.last - l.at) / 60000), likelyCause: l.cause.kind, also: l.cause.also })),
    nights: { cleanNights: d.nightStat ? d.nightStat.n : 0, changePerHour: st(d.nightStat), list: d.nights.slice(0, 10).map(n => ({ day: dayName(n.day), start: n.start, end: n.end, lowest: n.min, hours: r1(n.hours), sport: !!n.sport, alcohol: n.alcohol, longActingUnits: n.basal ? n.basal.amount : null })) },
    meals: { logged: foodMeals().length, followedBySensor: d.rows.length, carbRatioFromCleanMeals: st(InsightLab.stat(d.rows.filter(x => !x.r.spoiled).map(x => sensorRatio(x.meal)))), byInjectionTiming: grp(d.timing), byFat: grp(d.fat), byCarbSpeed: grp(d.gi),
      recent: d.rows.slice(0, 15).map(x => ({ meal: mealName(x.meal), carbs: x.meal.nutrition.carbs, fat: x.meal.nutrition.fat, units: DoseMath.insulinGiven(x.meal.dose), timing: x.timing, start: x.r.start, peak: x.r.peak, lowest: x.r.low, end: x.r.end, notUsedBecause: x.r.spoiled || null })) },
    carbCounts: { foods: d.carb.foods.map(f => ({ food: f.group.name, meals: f.n, insulinNeededVsCarbCount: r1(f.rel) })), correctedByHand: d.edits.map(e => ({ food: e.group.name, times: e.n, factor: r1(e.rel) })) },
    sport: sessions().filter(e => endOf(e) < d.now).slice(0, 8).map(e => { const r = sessionOutcome(e); return { sport: evName(e), day: dayName(e.at), minutes: e.amount, effort: e.level, insulinWorkingAtStart: e.active, start: r && r.start, end: r && r.end, lowest: r && r.low, carbsTaken: r && r.carbs } }),
    whoopLast7Days: body,
    forecastAccuracy: { halfWithin30min: d.scores[30].n ? Math.round(d.scores[30].mid) : null, halfWithin60min: d.scores[60].n ? Math.round(d.scores[60].mid) : null, checked: d.scores[60].n },
    alsoLogged: Object.fromEntries(['low', 'basal', 'alcohol', 'unwell', 'note'].map(k => [k, Ev.list.filter(e => e.kind === k).length]))
  }
}
const REVIEW_PROMPT = `You are reviewing one adult's type 1 diabetes data for them. They inject rapid insulin with a pen, wear a FreeStyle Libre sensor and a WHOOP band. Glucose is in mg/dL. The JSON below holds results already worked out by their app from every source. "middle" is the median and "from" to "to" is the usual range.

Write to them directly, in plain words, in under 230 words, as plain text without markdown or headings:
1. The three findings that matter most, most important first. Give each its number and how many days, nights or meals it comes from.
2. One thing to try or watch this week that does not change a dose or a setting, such as injection timing, logging something that is missing, or a check at a certain time.
3. Anything worth taking to their diabetes team.

Rules: say plainly when there is too little data to tell, and do not read a pattern into fewer than 5 examples. Never tell them to change a dose, a ratio or their long-acting insulin. Lows come first. Do not repeat the JSON or list everything.

`
window.generateNarrative = async function () {
  const d = deep()
  if (!d.m && foodMeals().length < 3) { notify('There is not enough logged yet to review.'); return }
  state.narrative.loading = true
  render()
  try {
    const text = await callGemini([{ text: REVIEW_PROMPT + JSON.stringify(reviewFacts(d)) }])
    state.narrative = { text, loading: false, generatedAt: new Date().toISOString() }
    state.insTab = 'top'
    save()
  } catch (e) {
    state.narrative.loading = false
    notify('Claude could not write the review: ' + e.message, 'err')
  }
  render()
}

const st = document.createElement('style')
st.textContent = `.cl-modal{position:fixed;inset:0;z-index:500;background:rgba(0,0,0,.55);display:flex;align-items:flex-end;justify-content:center;padding:16px 16px calc(16px + env(safe-area-inset-bottom,0px))}
.cl-modal-box{width:100%;max-width:440px;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:18px}
.cl-modal{animation:fade .2s ease both}.cl-modal-box{animation:sheetUp .32s cubic-bezier(.32,.72,0,1) both}
@keyframes sheetUp{from{transform:translateY(24px);opacity:.4}}
@media (prefers-reduced-motion:reduce){.cl-modal-box{animation:fade .2s ease both}}
.cl-modal-box p{margin:0 0 14px;font-size:16px;line-height:1.45;color:var(--text)}
.cl-modal-row{display:flex;gap:10px}.cl-modal-row .btn-main{flex:1}.cl-modal-row.col{flex-direction:column}.cl-modal-row.col button{flex:none;width:100%;min-height:48px}.cl-modal-box:focus{outline:none}
.cl-modal.out{opacity:0;pointer-events:none;transition:opacity .15s ease}.cl-modal.out .cl-modal-box{transform:translateY(12px);animation:none;transition:transform .15s ease}
@media (prefers-reduced-motion:reduce){.cl-modal.out .cl-modal-box{transform:none}}
.cal-line{font-size:14px;line-height:1.45;color:var(--muted);margin-top:6px}
.cal-line:empty{display:none}.cal-line b{color:var(--danger)}.cal-line .btn-link{display:block}
.libre-line{font-size:14px;line-height:1.45;color:var(--muted);margin-top:-4px}
.libre-line:empty{display:none}.food-glu{display:flex;flex-direction:column;gap:14px}.food-glu:empty{display:none}.libre-line strong{color:var(--text)}.libre-line b{color:var(--danger)}
.libre-line .btn-link{min-height:40px;padding:0 6px}
.imp{display:grid;gap:10px}.imp p{margin:0;font-size:14px;line-height:1.45;color:var(--text)}
.imp-w{margin:10px 0 0;font-size:14px;line-height:1.45;color:var(--danger);font-weight:600}
.imp-n{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.imp-n div{display:grid}.imp-n span,.imp-n small{font-size:12px;color:var(--muted)}.imp-n b{font-size:22px;font-weight:800;line-height:1.2;color:var(--text)}.imp-n b.lo{color:var(--danger)}
.gc{outline-offset:4px;touch-action:pan-y;min-width:0}
.gc-m{position:relative;height:18px;margin-right:28px;font-size:12px;font-weight:600;color:var(--text)}.gc-m span{position:absolute;white-space:nowrap}
.gc-p{position:relative;height:110px;margin-right:28px}.gc-p svg{display:block;width:100%;height:100%;overflow:visible}
.gc .band{fill:var(--accent-g)}.gc .play{fill:var(--muted);opacity:.14}.gc .mk{stroke:var(--muted);stroke-width:1;vector-effect:non-scaling-stroke;opacity:.6}
.gc .ln{fill:none;stroke:var(--text);stroke-width:2;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.gc-p i{position:absolute;font-style:normal}.gc-y{left:calc(100% + 6px);transform:translateY(-50%);font-size:11px;color:var(--muted)}
.gc-x{top:0;bottom:0;width:1px;background:var(--text)}.gc-d{width:9px;height:9px;margin:-4.5px;border-radius:50%;background:var(--text);box-shadow:0 0 0 2px var(--surface)}
.gc-t{position:absolute;top:-20px;transform:translateX(-50%);padding:3px 8px;border-radius:8px;background:var(--ink);color:var(--ink-on);font-size:13px;font-weight:600;white-space:nowrap;pointer-events:none}
.gc-p [hidden]{display:none}.gc-a{margin-right:28px;display:flex;justify-content:space-between;margin-top:4px;font-size:12px;color:var(--muted)}
.ev-chip{flex:none;min-height:44px;padding:0 14px;border-radius:12px;border:1px solid var(--border);background:var(--surface);color:var(--text);font:600 14px var(--sans);white-space:nowrap}
.ev-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;border-top:1px solid var(--line)}.ev-row:first-child{border-top:0}
.ev-row span{min-width:0}.ev-row b{display:block;font-size:15px}.ev-row small{font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.sp-list{display:grid;gap:10px}.sp-row{display:grid;grid-template-columns:1fr 84px auto;gap:8px;align-items:center}
.sp-row input,.sc select,.io-time select{min-height:48px;padding:0 12px;border:1px solid var(--border);border-radius:12px;background:var(--surface2);color:var(--text);font:600 16px var(--sans);min-width:0;width:100%}
.io-time select{width:auto;max-width:62%}
.sp-unit{position:relative}.sp-unit input{-moz-appearance:textfield}.sp-unit input::-webkit-inner-spin-button{-webkit-appearance:none}.sp-unit input{padding-right:40px}.sp-unit i{position:absolute;right:10px;top:50%;transform:translateY(-50%);font-style:normal;font-size:13px;color:var(--muted);pointer-events:none}
.sp-adv{display:grid;gap:8px;padding-top:12px;border-top:1px solid var(--line)}.sp-adv h4{margin:0;font-size:20px;line-height:1.25;font-weight:800;color:var(--text)}.sp-adv h4.bad{color:var(--danger)}
.sp-adv ul{margin:0;padding:0;list-style:none;display:grid;gap:6px}.sp-adv li{font-size:14px;line-height:1.45;color:var(--text)}.sp-adv li b{font-weight:700}
.sp-src{font-size:13px;color:var(--muted)}
#day{display:grid;gap:14px;min-width:0}#day>*{min-width:0}
.now-h{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;padding-bottom:12px;border-bottom:1px solid var(--line)}.now-h small{font-size:14px;color:var(--muted)}.now-h small b{color:var(--text)}
.now-v{display:flex;align-items:baseline;gap:8px;margin-bottom:4px}.now-v b{font:800 52px/1 var(--sans);font-stretch:112%;color:var(--text)}.now-v span{font-size:15px;font-weight:600;color:var(--muted)}
.now-r{display:grid;justify-items:end;gap:8px;text-align:right}
.ev-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}.ev-grid .ev-chip{min-height:56px;white-space:normal;text-align:left}
.day{display:grid;gap:10px}.day-h{display:flex;justify-content:space-between;align-items:center;gap:12px}.day-h b{font-size:16px}
.day-s{display:flex;gap:2px;padding:3px;border-radius:12px;background:var(--surface2)}.day-s button{min-height:44px;min-width:40px;padding:0 9px;border-radius:9px;font-size:13px;font-weight:600;color:var(--muted)}.day-s button.on{background:var(--on);color:var(--text);box-shadow:var(--shadow)}
.day-n{margin:0;font-size:15px;line-height:1.4;font-weight:600;color:var(--text)}.day-n.bad{color:var(--danger)}.day-w{margin:0;font-size:13px;line-height:1.4;color:var(--muted)}
.day-l{margin:8px 28px 0 0}.day-l[hidden]{display:none}.day-k{display:block;font-size:12px;color:var(--muted);margin-bottom:2px}
.day-i{position:relative;height:32px;border-bottom:1px solid var(--line)}.day-i svg{display:block;width:100%;height:100%}.day-i path{fill:var(--split);opacity:.75}.day-i i{position:absolute;left:calc(100% + 6px);transform:translateY(-50%);font-style:normal;font-size:11px;color:var(--muted);white-space:nowrap}
.day-b{position:relative;height:22px;margin:8px 28px 0 0}.day-b span{position:absolute;top:0;bottom:0;border-radius:6px;padding:0 6px;font-size:12px;line-height:22px;font-weight:600;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;box-sizing:border-box}
.day-b span:empty{padding:0}.day-b .sl{background:var(--surface2);color:var(--text)}.day-b .sp{background:var(--text);color:var(--surface)}
.gc .fb{fill:var(--text);opacity:.12}.gc .fl{fill:none;stroke:var(--text);stroke-width:3;stroke-linecap:round;stroke-dasharray:.1 5.5;vector-effect:non-scaling-stroke}
.gc-a{position:relative}.gc-n{position:absolute;transform:translateX(-50%);font-weight:600;color:var(--text)}
.bc-p>.gc-y{white-space:nowrap}
.hr-c{margin-right:28px}.hr-p{position:relative;height:70px}.hr-p svg{display:block;width:100%;height:100%;overflow:visible}.hr-p path{fill:none;stroke:var(--text);stroke-width:2;stroke-linejoin:round;vector-effect:non-scaling-stroke}.hr-p rect{fill:var(--muted);opacity:.14}.hr-p i{position:absolute;left:calc(100% + 6px);transform:translateY(-50%);font-style:normal;font-size:11px;color:var(--muted)}
.fc{display:grid;gap:8px;padding-top:12px;border-top:1px solid var(--line)}.fc p{margin:0;font-size:13px;line-height:1.45;color:var(--muted)}.fc p.bad{color:var(--danger);font-weight:600}
.fc-n{display:grid;grid-template-columns:1fr 1fr;gap:8px}.fc-n div{display:grid}.fc-n span,.fc-n small{font-size:12px;color:var(--muted)}.fc-n b{font-size:20px;font-weight:800;line-height:1.25;color:var(--text)}.fc-n b.lo{color:var(--danger)}
.sp-n{grid-template-columns:repeat(3,minmax(0,1fr))}.sp-n b{font-size:19px;white-space:nowrap}
.sp-adv details.notes{background:none}.sp-adv details.notes summary{min-height:44px;font-size:14px}
.ask{display:grid;gap:12px}.ask b{font-size:17px}.ask p{margin:4px 0 0;font-size:14px;line-height:1.45;color:var(--muted)}.ask-b{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.ask-b .btn-main,.ask-b .btn-sec{width:auto;flex:1 1 130px;min-height:48px}
.find{display:grid;gap:4px}.find-r{display:grid;grid-template-columns:28px 1fr;gap:12px;align-items:start;text-align:left;padding:12px 0;border-top:1px solid var(--line);min-height:48px;width:100%}
.find-r i{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-weight:800;font-size:14px;background:var(--surface2);color:var(--text)}
.find-r span{display:grid;gap:3px;min-width:0}.find-r b{font-size:16px;line-height:1.3;color:var(--text)}.find-r small{font-size:13px;line-height:1.45;color:var(--muted)}.find-r:active{opacity:.7}
.hp svg{display:block;width:100%;height:120px;overflow:visible}.hp .b80{fill:var(--accent);opacity:.16}.hp .b50{fill:var(--accent);opacity:.38}.hp .ln{fill:none;stroke:var(--text);stroke-width:2;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}.hp .mk{stroke:var(--muted);stroke-width:1;stroke-dasharray:3 3;vector-effect:non-scaling-stroke;opacity:.6}
.ins-legend i.k50{background:var(--accent);opacity:.55}.ins-legend i.k80{background:var(--accent);opacity:.22}.ins-legend i.kln{background:var(--text);height:2px;border-radius:1px}
.day-s button:disabled{opacity:.3}.day-s button{white-space:nowrap}.day-h b{white-space:nowrap}
@media (max-width:350px){.day-s button{padding:0 8px}}
.now-v b.sk{color:transparent;background:var(--surface2);border-radius:10px;animation:skp 1.2s ease-in-out infinite}
@keyframes skp{50%{opacity:.45}}@keyframes tick{from{opacity:.25;transform:translateY(3px)}}
.now-v.tick{animation:tick .28s var(--ease)}
@media (prefers-reduced-motion:reduce){.now-v.tick,.now-v b.sk{animation:none}}
.wh{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:14px;color:var(--muted)}.wh b{color:var(--text)}
.bcs{display:grid;gap:12px}.bcs>*{min-width:0}.bc-all{display:grid;gap:18px;touch-action:pan-y;outline-offset:6px;-webkit-user-select:none;user-select:none}
.bc-h{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:0 10px;margin-bottom:8px}.bc-h span{font-size:14px;font-weight:700}.bc-h small{font-size:13px;color:var(--muted)}.bc-h small b{color:var(--text)}
.bc-p{position:relative;height:64px;margin-right:28px;border-bottom:1px solid var(--border-b)}.bc[data-k=glucose] .bc-p{height:88px}
.bc-p svg{display:block;width:100%;height:100%;overflow:visible}.bc-p path{fill:none;stroke:var(--text);stroke-width:2;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.bc-p>i{position:absolute;font-style:normal}.bc-b{display:flex;height:100%}.bc-b span{flex:1;min-width:0;display:flex;align-items:flex-end;justify-content:center;padding:0 1px}
.bc-b i{display:block;width:100%;max-width:20px;min-height:2px;border-radius:3px 3px 0 0;background:var(--dim);opacity:.55}
.bc-b i.sp{background:var(--text);opacity:1}.bc-b i.hi,.bc-b i.md,.bc-b i.lo,.bc-b i.st{opacity:1}
.bc .hi{background:var(--accent)}.bc .md{background:var(--warn)}.bc .lo{background:var(--danger)}
.bc-b i.st{display:flex;flex-direction:column;gap:1px;background:none;overflow:hidden}.bc-b u{display:block;min-height:1px}
.bc .p3{background:var(--text)}.bc .p2{background:color-mix(in srgb,var(--text) 52%,var(--surface))}.bc .p1{background:color-mix(in srgb,var(--text) 24%,var(--surface))}
.bc-z{position:absolute;left:0;right:0;background:var(--accent-g)}
.bc-p>.bc-r{width:4px;margin-left:-2px;border-radius:2px;background:color-mix(in srgb,var(--text) 35%,var(--surface))}
.bc-p>.bc-d{width:8px;height:8px;margin:-4px;border-radius:50%;background:var(--text);box-shadow:0 0 0 2px var(--surface)}
.bc-x{position:absolute;top:-4px;bottom:0;width:1px;background:var(--text);pointer-events:none}.bc-x[hidden]{display:none}
.bc-k{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:6px;font-size:12px;color:var(--muted)}.bc-k span{display:flex;align-items:center;gap:5px}.bc-k i{width:9px;height:9px;border-radius:3px;background:color-mix(in srgb,var(--dim) 55%,var(--surface))}.bc-k i.sp{background:var(--text)}
.bc-t{overflow-x:auto}.bc-t table{border-collapse:collapse;font-size:13px;white-space:nowrap}.bc-t th,.bc-t td{padding:7px 12px 7px 0;text-align:right;border-top:1px solid var(--line)}.bc-t th{font-weight:600;color:var(--muted)}.bc-t th:first-child{text-align:left;position:sticky;left:0;background:var(--surface)}.bc-t thead th{border-top:0}
.bcs details.notes{background:none;border:0;padding:0}.bcs details.notes summary{min-height:44px;font-size:14px}
.bm{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;padding-top:10px;border-top:1px solid var(--line)}.bm button{display:grid;text-align:left;min-height:44px;font-size:13px;color:var(--muted);transition:opacity .16s var(--ease-out)}.bm button:active{opacity:.6}.bm b{font-size:18px;font-weight:800;color:var(--text);white-space:nowrap}
.bm-b{display:flex;align-items:flex-end;gap:2px;height:28px;margin-top:4px}.bm-b i{flex:1;border-radius:1.5px 1.5px 0 0;background:var(--dim);opacity:.4}.bm-b i.on{background:var(--text);opacity:1}
.zn{display:grid;gap:5px}.zn .lbl{margin-bottom:2px}.zn-r{display:grid;grid-template-columns:58px 1fr 52px;gap:8px;align-items:center;font-size:13px;color:var(--muted)}.zn-r b{color:var(--text);text-align:right}.zn-b i{display:block;height:10px;border-radius:0 3px 3px 0;background:var(--text)}
.no-dictation #sttBtn{display:none}
.hdr{padding-top:calc(10px + env(safe-area-inset-top,0px))}
.sync-btn{min-width:44px;min-height:44px}
.sync-btn.ok{display:none!important}
@media(max-width:430px){.tagline{display:none}}`
document.head.appendChild(st)

// ── Start ────────────────────────────────────────────────────
setStatus('Connecting…', '')
initCloud()
libreFetch()
whoopFetch()
document.addEventListener('visibilitychange', () => { if (!document.hidden) { pumpDrive(); calReturn(); libreTick(true) } })
}
