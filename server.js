/*
 * Playlist Builder server
 * - Serves the static UI in /public
 * - GET  /data/rows   the playlist data: what the trailer script uploaded, or the "Playlist Data" tab until it has
 * - POST /data/plans  save a plan snapshot to the permanent history database
 * - GET  /data/recent  trailers of recently saved playlists (the builder reuses them when a film is held over)
 * - GET/PUT /data/draft  the plan being worked on, shared between computers
 * - GET/POST /api/script  for the trailer script: GET = trailers in live playlists, out of date playlists and the slug rules.
 *                    POST = its upload (playlist data and the trailer lists). One path, so the proxy needs one rule
 * - /manage/api/*    what the admin pages of the site use (own password): saved plans, trailer lists, rules, pairing, roadmap
 *
 * Everything you need to edit is in the CONFIG block below.
 */
const express = require('express')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const PB = require('./public/engine.js')

/* ============================== CONFIG ============================== */
const CONFIG = {
  port: process.env.PORT || 3000,

  // 'sheet' = read the real Google Sheet, 'sample' = use data/sample-rows.json (placeholder run lengths)
  dataSource: process.env.DATA_SOURCE || 'sample',

  // Google Sheet to read. Share it (Viewer is enough) with the service account's email address.
  sheetId: process.env.SHEET_ID || 'PASTE_SHEET_ID_HERE',
  tabName: process.env.TAB_NAME || 'Playlist Data',

  // Service account key. Either point at the JSON file, or paste the whole JSON object into serviceAccount.
  serviceAccountFile: process.env.SERVICE_ACCOUNT_FILE || path.join(__dirname, 'service-account.json'),
  serviceAccount: null,

  // Login in front of the whole app (staff). Leave both blank to turn it off (local testing only).
  basicAuthUser: process.env.APP_USER || '',
  basicAuthPass: process.env.APP_PASS || '',

  // Permanent history. Back this file up. It lives in ./db by default, so mount that folder as a volume in Docker.
  dbFile: process.env.DB_FILE || path.join(__dirname, 'db', 'history.db'),

  // Password for the admin pages (the Log in button on the site). No password = no button and no admin routes at all.
  // adminPath is the old address of the admin page, it only forwards to the site now.
  adminPath: process.env.ADMIN_PATH || '/admin',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  adminSessionHours: 12,

  // Optional shared token for the trailer script (Authorization: Bearer <token>), it only opens /api/script.
  // Not needed when the script's computer is paired, that is approved on the admin page and uses its own key.
  apiToken: process.env.API_TOKEN || '',

  // Saving SAMPLE data would put junk in a history that can never be deleted, so it's blocked unless you flip this (tests only).
  allowSampleSave: process.env.ALLOW_SAMPLE_SAVE === '1',

  // How long to reuse sheet data before re-reading it (the Refresh button always forces a re-read)
  cacheSeconds: 60,
}
/* ==================================================================== */

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', true)

// Docker healthcheck / uptime monitor target. Sits before the staff login on purpose and reveals nothing.
app.get('/healthz', (req, res) => res.type('text').send('ok'))

/* ------------------------------------------------------------ staff login */
if (CONFIG.basicAuthUser && CONFIG.basicAuthPass) {
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return next() // has its own token check
    const h = req.headers.authorization || ''
    const [scheme, enc] = h.split(' ')
    if (scheme === 'Basic' && enc) {
      const [u, ...p] = Buffer.from(enc, 'base64').toString().split(':')
      if (safeEq(u, CONFIG.basicAuthUser) && safeEq(p.join(':'), CONFIG.basicAuthPass)) return next()
    }
    res.set('WWW-Authenticate', 'Basic realm="Playlist Builder"')
    res.status(401).send('Login required')
  })
} else if (CONFIG.dataSource === 'sheet') {
  console.warn('WARNING: no basic auth set and data source is the real sheet. Do not expose this to the internet like this.')
}

function safeEq(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest()
  const y = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(x, y)
}

/* --------------------------------------------------------------- database */
const { DatabaseSync } = require('node:sqlite')
fs.mkdirSync(path.dirname(CONFIG.dbFile), { recursive: true })
const db = new DatabaseSync(CONFIG.dbFile)
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    saved_at TEXT NOT NULL,
    label TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    data_source TEXT NOT NULL,
    sheet_fetched_at TEXT,
    saved_from_ip TEXT,
    error_count INTEGER NOT NULL DEFAULT 0,
    warn_count INTEGER NOT NULL DEFAULT 0,
    input_json TEXT NOT NULL,
    plan_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS plan_playlists (
    plan_id INTEGER NOT NULL REFERENCES plans(id),
    name TEXT NOT NULL, title TEXT, rating TEXT, framing TEXT,
    start_date TEXT, end_date TEXT, screens TEXT, preshow_sec REAL, total_tc REAL
  );
  CREATE TABLE IF NOT EXISTS plan_shows (
    plan_id INTEGER NOT NULL REFERENCES plans(id),
    playlist TEXT NOT NULL, screen INTEGER, showtime TEXT,
    start_date TEXT, end_date TEXT, start_clock TEXT,
    feature_start TEXT, feature_end TEXT, show_end TEXT, ok INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_plan_playlists_name ON plan_playlists(name);
  CREATE INDEX IF NOT EXISTS idx_plan_shows_playlist ON plan_shows(playlist);
  -- "store forever": nothing in the history can be edited or deleted, not even by accident
  CREATE TRIGGER IF NOT EXISTS plans_no_delete BEFORE DELETE ON plans BEGIN SELECT RAISE(ABORT, 'saved plans are permanent'); END;
  CREATE TRIGGER IF NOT EXISTS plans_no_update BEFORE UPDATE ON plans BEGIN SELECT RAISE(ABORT, 'saved plans are permanent'); END;
  CREATE TRIGGER IF NOT EXISTS plan_playlists_no_delete BEFORE DELETE ON plan_playlists BEGIN SELECT RAISE(ABORT, 'saved plans are permanent'); END;
  -- a newer plan can take over from an older one. The old plan stays in the history untouched, it just stops counting
  -- from the new plan's first day on.
  CREATE TABLE IF NOT EXISTS plan_replaced (
    old_id INTEGER NOT NULL REFERENCES plans(id),
    new_id INTEGER NOT NULL REFERENCES plans(id),
    from_date TEXT NOT NULL,
    PRIMARY KEY (old_id, new_id)
  );
  CREATE TRIGGER IF NOT EXISTS plan_replaced_no_delete BEFORE DELETE ON plan_replaced BEGIN SELECT RAISE(ABORT, 'saved plans are permanent'); END;
  CREATE TRIGGER IF NOT EXISTS plan_replaced_no_update BEFORE UPDATE ON plan_replaced BEGIN SELECT RAISE(ABORT, 'saved plans are permanent'); END;
  -- the plan being worked on right now, one row, overwritten all the time. Not part of the history.
  -- computers that may use /api/script. id = sha256 of a secret only that computer has. approved_at empty = still asking
  CREATE TABLE IF NOT EXISTS script_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, ip TEXT NOT NULL, asked_at TEXT NOT NULL, approved_at TEXT, last_seen TEXT);
  CREATE TABLE IF NOT EXISTS script_tabs (name TEXT PRIMARY KEY, updated_at TEXT NOT NULL, headers_json TEXT NOT NULL, rows_json TEXT NOT NULL);
  -- trailer rules, edited on the admin page. A slug can have one rule of each kind.
  CREATE TABLE IF NOT EXISTS slug_rules (
    slug TEXT NOT NULL, action TEXT NOT NULL, tmdb TEXT NOT NULL DEFAULT '', release TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (slug, action)
  );
  CREATE TABLE IF NOT EXISTS draft (id INTEGER PRIMARY KEY CHECK (id = 1), rev INTEGER NOT NULL, saved_at TEXT NOT NULL, state_json TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS plan_shows_no_delete BEFORE DELETE ON plan_shows BEGIN SELECT RAISE(ABORT, 'saved plans are permanent'); END;
`)

function setting(key, make) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  if (r) return r.value
  const v = make()
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, v)
  return v
}
const getSetting = (key) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) || {}).value || null
const setSetting = (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
const sessionSecret = setting('session_secret', () => crypto.randomBytes(32).toString('hex'))

/* ------------------------------------------------------------ sheet rows */
let cache = { at: 0, payload: null }
let authClient = null

async function getAuth() {
  if (authClient) return authClient
  const { GoogleAuth } = require('google-auth-library')
  const opts = { scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] }
  if (CONFIG.serviceAccount) opts.credentials = CONFIG.serviceAccount
  else if (fs.existsSync(CONFIG.serviceAccountFile)) opts.keyFile = CONFIG.serviceAccountFile
  else throw new Error('No service account found. Set serviceAccountFile or serviceAccount in server.js CONFIG.')
  authClient = await new GoogleAuth(opts).getClient()
  return authClient
}

async function readSheet() {
  const client = await getAuth()
  const range = encodeURIComponent(`'${CONFIG.tabName}'`)
  // FORMATTED_VALUE gives dates exactly as shown in the sheet. The engine parses YYYY-MM-DD and M/D/YYYY.
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${CONFIG.sheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE`
  const res = await client.request({ url })
  const values = res.data.values || []
  if (!values.length) throw new Error(`Tab "${CONFIG.tabName}" is empty`)
  const header = values[0].map((h) => String(h).trim())
  return values.slice(1).map((r) => {
    const o = {}
    header.forEach((h, i) => (o[h] = r[i] == null ? '' : r[i]))
    return o
  })
}

// What the trailer script uploaded, as row objects. null until its first upload.
const PLAYLIST_TAB = 'Playlist Data'
function uploadedRows() {
  const t = db.prepare('SELECT * FROM script_tabs WHERE name = ?').get(PLAYLIST_TAB)
  if (!t) return null
  const header = JSON.parse(t.headers_json)
  return { at: t.updated_at, rows: JSON.parse(t.rows_json).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] == null ? '' : r[i]]))) }
}
const hasUpload = () => !!db.prepare('SELECT 1 FROM script_tabs WHERE name = ?').get(PLAYLIST_TAB)
// 'script' as soon as the trailer script has uploaded, before that whatever DATA_SOURCE says
const sourceNow = () => (hasUpload() ? 'script' : CONFIG.dataSource)
const canSaveNow = () => sourceNow() !== 'sample' || CONFIG.allowSampleSave

async function getRows(force) {
  if (!force && cache.payload && Date.now() - cache.at < CONFIG.cacheSeconds * 1000) return cache.payload
  const up = uploadedRows()
  let rows
  if (up) rows = up.rows
  else if (CONFIG.dataSource === 'sheet') rows = await readSheet()
  else rows = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'sample-rows.json'), 'utf8'))
  cache = { at: Date.now(), payload: { source: sourceNow(), fetchedAt: up ? up.at : new Date().toISOString(), rows, canSave: canSaveNow() } }
  return cache.payload
}

// changes with every update of the site, so an open page knows it is old and loads itself again
const APP_VERSION = (() => {
  const h = crypto.createHash('sha256')
  const dir = path.join(__dirname, 'public')
  for (const f of fs.readdirSync(dir).sort()) h.update(f).update(fs.readFileSync(path.join(dir, f)))
  return h.digest('hex').slice(0, 12)
})()
// small enough to ask every minute, the page only loads the rest when mark or plan is different
const whatIsNew = () => ({
  mark: getSetting('script_mark') || '',
  plan: (db.prepare('SELECT MAX(id) AS id FROM plans').get() || {}).id || 0,
  rev: (db.prepare('SELECT rev FROM draft WHERE id = 1').get() || {}).rev || 0,
  scriptSeen: getSetting('script_seen'),
  app: APP_VERSION,
})
app.get('/data/now', (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json(whatIsNew())
})

app.get('/data/rows', async (req, res) => {
  try {
    const payload = await getRows(req.query.refresh === '1')
    res.json(Object.assign({}, payload, whatIsNew()))
  } catch (e) {
    console.error(e)
    res.status(502).json({ error: 'Could not read the sheet. Check the server log.' }) // never leak internals
  }
})

/* -------------------------------------------------------- shared draft */
app.get('/data/draft', (req, res) => {
  const d = db.prepare('SELECT rev, saved_at, state_json FROM draft WHERE id = 1').get()
  res.set('Cache-Control', 'no-store')
  res.json(d ? { rev: d.rev, savedAt: d.saved_at, state: JSON.parse(d.state_json) } : { rev: 0, state: null })
})
// rev = the draft this edit started from. If somebody else saved in between, nothing is overwritten and the caller gets a 409.
app.put('/data/draft', express.json({ limit: '1mb' }), (req, res) => {
  if (!canSaveNow()) return res.status(409).json({ error: 'sample' })
  const b = req.body || {}
  if (!b.state || !Array.isArray(b.state.films) || !Array.isArray(b.state.slots)) return res.status(400).json({ error: 'Missing state' })
  const cur = db.prepare('SELECT rev FROM draft WHERE id = 1').get()
  const rev = cur ? cur.rev : 0
  if (Number(b.rev) !== rev) return res.status(409).json({ error: 'conflict', rev })
  db.prepare('INSERT INTO draft (id, rev, saved_at, state_json) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET rev = excluded.rev, saved_at = excluded.saved_at, state_json = excluded.state_json')
    .run(rev + 1, new Date().toISOString(), JSON.stringify(b.state))
  res.json({ rev: rev + 1 })
})

/* ---------------------------------------------------------- save a plan */
const str = (v, n) => String(v == null ? '' : v).slice(0, n)

app.post('/data/plans', express.json({ limit: '4mb' }), (req, res) => {
  try {
    if (!canSaveNow())
      return res.status(409).json({ error: 'Sample data is not saved. Switch the server to the real sheet first.' })
    const b = req.body || {}
    const plan = b.plan
    if (!plan || !Array.isArray(plan.playlists) || !Array.isArray(plan.schedule) || !plan.playlists.length)
      return res.status(400).json({ error: 'Nothing to save yet. Pick a feature first.' })
    if (!b.input || typeof b.input !== 'object') return res.status(400).json({ error: 'Missing input' })
    const flags = Array.isArray(plan.flags) ? plan.flags : []
    const errors = flags.filter((f) => f.level === 'error').length
    const warns = flags.filter((f) => f.level === 'warn').length
    const savedAt = new Date().toISOString()
    db.exec('BEGIN')
    try {
      const r = db
        .prepare('INSERT INTO plans (saved_at,label,note,data_source,sheet_fetched_at,saved_from_ip,error_count,warn_count,input_json,plan_json) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(savedAt, str(b.label, 200) || 'Untitled plan', str(b.note, 1000), sourceNow(), str(b.fetchedAt, 40), str(req.ip, 80), errors, warns, JSON.stringify(b.input), JSON.stringify(plan))
      const id = Number(r.lastInsertRowid)
      const insPl = db.prepare('INSERT INTO plan_playlists VALUES (?,?,?,?,?,?,?,?,?,?)')
      for (const p of plan.playlists) insPl.run(id, str(p.name, 300), str(p.title, 300), str(p.rating, 10), str(p.framing, 10), str(p.start, 10), str(p.end, 10), (p.screens || []).join(','), Number(p.preshowSec) || 0, Number(p.totalTC) || 0)
      const insSh = db.prepare('INSERT INTO plan_shows VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      for (const s of plan.schedule)
        insSh.run(id, str(s.playlist, 300), Number(s.screen) || 0, str(s.showtime, 8), str(s.startDate, 10), str(s.endDate, 10), str(s.startClock, 8), str(s.featureStart, 8), str(s.featureEnd, 8), str(s.showEnd, 8), s.ok ? 1 : 0)
      const starts = plan.playlists.map((p) => str(p.start, 10)).sort()
      const old = db.prepare('SELECT id FROM plans WHERE id = ? AND id < ?')
      const insRep = db.prepare('INSERT OR IGNORE INTO plan_replaced VALUES (?,?,?)')
      for (const x of Array.isArray(b.replaces) ? b.replaces.slice(0, 20) : []) if (old.get(Number(x) || 0, id)) insRep.run(Number(x), id, starts[0])
      db.exec('COMMIT')
      res.json({ id, savedAt })
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not save. Check the server log.' })
  }
})

/* ------------------------------------------------------- live saved plans */
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))
const dayOr = (v) => (isDay(v) ? String(v) : new Date().toISOString().slice(0, 10))

// Saved plans as they count today, newest first. A plan that was replaced only counts up to the day before the new one starts.
function livePlans(today, daysBack) {
  const cut = new Map()
  for (const r of db.prepare('SELECT old_id, from_date FROM plan_replaced').all()) if (!cut.has(r.old_id) || r.from_date < cut.get(r.old_id)) cut.set(r.old_id, r.from_date)
  const out = []
  for (const r of db.prepare(`SELECT id, saved_at, label, plan_json FROM plans WHERE saved_at >= date(?, '-${Number(daysBack)} days') ORDER BY id DESC`).all(today)) {
    let plan
    try {
      plan = JSON.parse(r.plan_json)
    } catch (e) {
      continue
    }
    const from = cut.get(r.id)
    const last = from ? PB.util.addDays(from, -1) : null
    const clip = (x, a, b) => (last && x[b] > last ? Object.assign({}, x, { [b]: last }) : x)
    const keep = (x, a) => x[a] && (!last || x[a] <= last)
    const playlists = (plan.playlists || []).filter((p) => p.title && p.end && keep(p, 'start')).map((p) => clip(p, 'start', 'end'))
    const schedule = (plan.schedule || []).filter((x) => x.endDate && keep(x, 'startDate')).map((x) => clip(x, 'startDate', 'endDate'))
    if (playlists.length) out.push({ id: r.id, savedAt: r.saved_at, label: r.label, playlists, schedule, closed: plan.closed || [] })
  }
  return out
}

/* ------------------------------------------------ recent playlists (builder) */
// What the builder needs from earlier plans: trailers and hand edits of a held over film, the clip list for the
// "what changed" view, and which plans a new save would replace. Read-only and behind the staff login like everything else.
app.get('/data/recent', (req, res) => {
  try {
    const today = dayOr(req.query.today)
    const playlists = []
    const plans = livePlans(today, 90).slice(0, 60)
    for (const p of plans)
      for (const pl of p.playlists)
        playlists.push({
          planId: p.id,
          savedAt: p.savedAt,
          title: str(pl.title, 200),
          name: str(pl.name, 300),
          start: str(pl.start, 10),
          end: str(pl.end, 10),
          rating: str(pl.rating, 10),
          framing: str(pl.framing, 10),
          screens: pl.screens || [],
          closed: p.closed,
          items: (pl.items || []).map((it) => ({ slot: str(it.slot, 40), kind: str(it.kind, 20), label: str(it.label, 200), cpl: str(it.cpl, 300), runtimeSec: Number(it.runtimeSec) || 0, cues: it.cues || [] })),
          trailers: (pl.items || [])
            .filter((it) => it.kind === 'trailer' && it.cpl)
            .map((it) => ({ key: str(it.trailerKey, 200), cpl: str(it.cpl, 300), label: str(it.label, 200) })),
          removed: (pl.removed || []).map((x) => ({ slot: str(x.slot, 40) })),
          extras: (pl.items || [])
            .filter((it) => it.kind === 'extra')
            .map((it) => ({ label: str(it.label, 200), cpl: str(it.cpl, 300), runtime: Number(it.runtimeSec) || 0, where: str(it.where, 20) })),
        })
    res.json({
      today,
      playlists,
      plans: plans.map((p) => ({ id: p.id, label: p.label, closed: p.closed, shows: p.schedule, start: p.playlists.map((x) => x.start).sort()[0], end: p.playlists.map((x) => x.end).sort().slice(-1)[0] })),
    })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not read the history. Check the server log.' })
  }
})

/* ------------------------------------------------- trailers in use (script) */
// Which trailers are in a saved playlist that is still running or scheduled. The trailer script reads this so it never
// puts those on its delete list. Also lists saved playlists that no longer match the sheet, the script posts those to Discord.
// Token protected, and it sits before the staff login so the script can reach it.
// Everything under /api/ is for the trailer script and needs the token, so a proxy can let /api/* through while the rest of
// the site stays private. What the pages themselves use lives under /data/ and must never move here.
// /api/in-use is the old name, kept for a script or a proxy rule that still uses it.
const SCRIPT_PATHS = ['/api/script', '/api/in-use']
function scriptOnly(req, res, next) {
  const h = req.headers.authorization || ''
  const token = h.startsWith('Bearer ') ? h.slice(7) : ''
  // which address and which way in the script used last, shown on the admin page
  const note = (via) => setSetting('script_way', JSON.stringify({ via, path: req.baseUrl + req.path, at: new Date().toISOString() }))
  if (token && CONFIG.apiToken && safeEq(token, CONFIG.apiToken)) {
    note('token')
    return next()
  }
  if (token) {
    const id = crypto.createHash('sha256').update(token).digest('hex')
    if (db.prepare('UPDATE script_keys SET last_seen = ? WHERE id = ? AND approved_at IS NOT NULL').run(new Date().toISOString(), id).changes) {
      note('paired')
      return next()
    }
  }
  res.status(401).json({ error: 'bad token' })
}

/* Pairing. A computer sends the sha256 of its own secret and waits. Nothing works until it is approved on the admin page,
 * where the code has to match the one the script posted to Discord. Asking is only possible while no computer has ever
 * connected, or for an hour after "Pair a computer" was clicked. Approving one closes it again. */
const PAIR_MAX = 10
const codeOf = (id) => `${id.slice(0, 4)}-${id.slice(4, 8)}`.toUpperCase()
function pairingOpen() {
  if ((getSetting('pair_until') || '') > new Date().toISOString()) return true
  return !getSetting('script_seen') && !db.prepare('SELECT 1 FROM script_keys WHERE approved_at IS NOT NULL').get()
}
app.post('/api/pair', express.json({ limit: '2kb' }), (req, res) => {
  const id = String((req.body || {}).id || '')
  if (!/^[0-9a-f]{64}$/.test(id)) return res.status(400).json({ error: 'bad id' })
  const known = db.prepare('SELECT approved_at FROM script_keys WHERE id = ?').get(id)
  if (known && known.approved_at) return res.json({ status: 'approved' })
  if (!pairingOpen()) return res.status(403).json({ status: 'closed' })
  const now = new Date()
  db.prepare('DELETE FROM script_keys WHERE approved_at IS NULL AND asked_at < ?').run(new Date(now - 3600 * 1000).toISOString())
  if (!known && db.prepare('SELECT count(*) n FROM script_keys WHERE approved_at IS NULL').get().n >= PAIR_MAX) return res.status(429).json({ status: 'full' })
  db.prepare('INSERT INTO script_keys (id, name, ip, asked_at) VALUES (?,?,?,?) ON CONFLICT (id) DO UPDATE SET asked_at = excluded.asked_at, ip = excluded.ip').run(id, str((req.body || {}).name, 60) || 'unnamed', str(req.ip, 60), now.toISOString())
  res.status(202).json({ status: 'pending' })
})

const RULE_ACTIONS = ['KEEP', 'IGNORE', 'ALLOW', 'MAP']
const allRules = () => db.prepare('SELECT slug, action, tmdb, release, note FROM slug_rules ORDER BY slug, action').all()
const cleanRule = (r) => ({ slug: str(r.slug, 200).trim(), action: str(r.action, 10).trim().toUpperCase(), tmdb: str(r.tmdb, 20).trim(), release: str(r.release, 10).trim(), note: str(r.note, 300).trim() })
const putRule = (r) =>
  db.prepare('INSERT INTO slug_rules VALUES (?,?,?,?,?) ON CONFLICT (slug, action) DO UPDATE SET tmdb = excluded.tmdb, release = excluded.release, note = excluded.note').run(r.slug.toUpperCase(), r.action, r.tmdb, r.release, r.note)

// The upload. Each tab replaces the one with the same name, a tab that is not sent stays as it was.
// Only a complete looking playlist tab is accepted, so a bad run can never empty the builder.
app.post(SCRIPT_PATHS, scriptOnly, express.json({ limit: '8mb' }), (req, res) => {
  const b = req.body || {}
  const okTab = (t) => t && typeof t.name === 'string' && t.name && Array.isArray(t.headers) && Array.isArray(t.rows) && t.rows.every(Array.isArray)
  if (!Array.isArray(b.tabs) || !b.tabs.length || b.tabs.length > 30 || !b.tabs.every(okTab)) return res.status(400).json({ error: 'Missing or broken tabs' })
  const pd = b.tabs.find((t) => t.name === PLAYLIST_TAB)
  if (pd && (!['role', 'cpl_name', 'runtime_sec'].every((h) => pd.headers.includes(h)) || !pd.rows.length)) return res.status(400).json({ error: 'The playlist data has no rows or the wrong columns' })
  const at = new Date().toISOString()
  try {
    db.exec('BEGIN')
    const put = db.prepare('INSERT INTO script_tabs VALUES (?,?,?,?) ON CONFLICT (name) DO UPDATE SET updated_at = excluded.updated_at, headers_json = excluded.headers_json, rows_json = excluded.rows_json')
    for (const t of b.tabs) put.run(str(t.name, 100), at, JSON.stringify(t.headers), JSON.stringify(t.rows))
    // the rules move over from the sheet once. After that the ones here are the real ones.
    if (Array.isArray(b.rules) && !getSetting('rules_ready')) {
      b.rules.map(cleanRule).filter((r) => r.slug && RULE_ACTIONS.includes(r.action)).forEach(putRule)
      setSetting('rules_ready', at)
    }
    setSetting('script_mark', str(b.mark, 100))
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    console.error(e)
    return res.status(500).json({ error: 'Could not store the upload. Check the server log.' })
  }
  cache = { at: 0, payload: null }
  res.json({ ok: true, rulesReady: !!getSetting('rules_ready') })
})

app.get(SCRIPT_PATHS, scriptOnly, async (req, res) => {
  const today = dayOr(req.query.today)
  // the script calls this on every run, so this is also how the page knows the script is alive
  setSetting('script_seen', new Date().toISOString())
  const found = new Map()
  const live = livePlans(today, 120)
  for (const p of live.slice().reverse())
    for (const pl of p.playlists) {
      if (pl.end < today) continue
      for (const it of pl.items || []) {
        if ((it.kind !== 'trailer' && it.kind !== 'extra') || !it.cpl) continue // a trailer can also be added by hand as an extra clip
        const t = found.get(it.cpl) || { cpl: it.cpl, label: it.label, lastDay: '', playlists: [] }
        if (pl.end > t.lastDay) t.lastDay = pl.end
        if (!t.playlists.includes(pl.name)) t.playlists.push(pl.name)
        found.set(it.cpl, t)
      }
    }
  const problems = []
  try {
    const ctx = PB.loadData((await getRows(false)).rows)
    for (const p of live)
      for (const pl of p.playlists)
        for (const text of PB.savedProblems(ctx, null, pl, p.schedule.filter((x) => x.playlist === pl.name), p.closed, today)) problems.push({ planId: p.id, playlist: pl.name, text })
  } catch (e) {
    console.error('Out of date check skipped:', e.message) // the keep rule must never depend on the sheet
  }
  res.json({ today, trailers: [...found.values()], problems: problems.slice(0, 50), upload: true, mark: getSetting('script_mark') || '', rules: getSetting('rules_ready') ? allRules() : null })
})

app.use('/api', scriptOnly, (req, res) => res.status(404).json({ error: 'not found' }))

/* ------------------------------------------------------------- admin page */
const ADMIN = '/manage' // the pages call this by name, so it is fixed. It is not under /api/, so a proxy keeps it private
const adminOn = !!CONFIG.adminPassword

function sign(v) {
  return crypto.createHmac('sha256', sessionSecret).update(v).digest('hex')
}
function makeToken() {
  const exp = String(Date.now() + CONFIG.adminSessionHours * 3600 * 1000)
  return `${exp}.${sign(exp)}`
}
function validToken(t) {
  const [exp, sig] = String(t || '').split('.')
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false
  return safeEq(sig, sign(exp))
}
function cookieOf(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='))
  return m ? decodeURIComponent(m.slice(name.length + 1)) : ''
}
const fails = new Map() // ip -> [timestamps]
function tooMany(ip) {
  const now = Date.now()
  const list = (fails.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000)
  fails.set(ip, list)
  // the address can be made up by whoever is asking, so all wrong tries together have a limit too
  let all = 0
  for (const l of fails.values()) all += l.filter((t) => now - t < 15 * 60 * 1000).length
  return list.length >= 5 || all >= 30
}
function requireAdmin(req, res, next) {
  if (validToken(cookieOf(req, 'pb_admin'))) return next()
  res.status(401).json({ error: 'login' })
}

if (adminOn) {
  const noindex = (res) => res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' })
  const oldPath = '/' + CONFIG.adminPath.replace(/^\/+|\/+$/g, '')
  if (oldPath !== '/' && oldPath !== ADMIN) app.get(oldPath, (req, res) => res.redirect('/#trailers'))
  app.post(ADMIN + '/api/login', express.json({ limit: '10kb' }), (req, res) => {
    noindex(res)
    if (tooMany(req.ip)) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes.' })
    if (!safeEq((req.body || {}).password || '', CONFIG.adminPassword)) {
      fails.get(req.ip).push(Date.now())
      return res.status(401).json({ error: 'Wrong password' })
    }
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https'
    res.cookie('pb_admin', makeToken(), { httpOnly: true, sameSite: 'strict', secure, path: ADMIN, maxAge: CONFIG.adminSessionHours * 3600 * 1000 })
    res.json({ ok: true })
  })
  app.post(ADMIN + '/api/logout', (req, res) => {
    res.clearCookie('pb_admin', { path: ADMIN })
    res.json({ ok: true })
  })
  app.get(ADMIN + '/api/session', requireAdmin, (req, res) => res.json({ ok: true }))
  app.get(ADMIN + '/api/plans', requireAdmin, (req, res) => {
    noindex(res)
    const rows = db
      .prepare(
        `SELECT p.id, p.saved_at, p.label, p.note, p.data_source, p.error_count, p.warn_count,
                (SELECT group_concat(name, ' | ') FROM plan_playlists WHERE plan_id = p.id) AS playlists,
                (SELECT min(new_id) FROM plan_replaced WHERE old_id = p.id) AS replaced_by
         FROM plans p ORDER BY p.id DESC`
      )
      .all()
    res.json(rows)
  })
  app.get(ADMIN + '/api/plans/:id', requireAdmin, (req, res) => {
    noindex(res)
    const r = db.prepare('SELECT * FROM plans WHERE id = ?').get(Number(req.params.id))
    if (!r) return res.status(404).json({ error: 'Not found' })
    res.json({ id: r.id, savedAt: r.saved_at, label: r.label, note: r.note, source: r.data_source, fetchedAt: r.sheet_fetched_at, input: JSON.parse(r.input_json), plan: JSON.parse(r.plan_json) })
  })
  app.get(ADMIN + '/api/history/:name', requireAdmin, (req, res) => {
    // every time a playlist name / film showed up, newest first
    const q = '%' + String(req.params.name).replace(/[%_]/g, '') + '%'
    res.json(db.prepare('SELECT plan_id, playlist, screen, showtime, start_date, end_date, start_clock FROM plan_shows WHERE playlist LIKE ? ORDER BY plan_id DESC LIMIT 500').all(q))
  })
  app.get(ADMIN + '/api/export', requireAdmin, (req, res) => {
    const all = db.prepare('SELECT * FROM plans ORDER BY id').all().map((r) => ({ id: r.id, savedAt: r.saved_at, label: r.label, note: r.note, source: r.data_source, fetchedAt: r.sheet_fetched_at, input: JSON.parse(r.input_json), plan: JSON.parse(r.plan_json) }))
    res.set('Content-Disposition', `attachment; filename="playlist-history-${new Date().toISOString().slice(0, 10)}.json"`)
    res.json(all)
  })
  // trailer lists from the script's last upload, and the rules it follows
  app.get(ADMIN + '/api/trailers', requireAdmin, (req, res) => {
    noindex(res)
    const tabs = {}
    for (const t of db.prepare('SELECT * FROM script_tabs').all()) if (t.name !== PLAYLIST_TAB) tabs[t.name] = { at: t.updated_at, headers: JSON.parse(t.headers_json), rows: JSON.parse(t.rows_json) }
    res.json({ tabs, rules: allRules(), rulesReady: !!getSetting('rules_ready'), scriptSeen: getSetting('script_seen') })
  })
  app.get(ADMIN + '/api/pairing', requireAdmin, (req, res) => {
    noindex(res)
    const all = db.prepare('SELECT * FROM script_keys ORDER BY asked_at DESC').all().map((k) => ({ id: k.id, code: codeOf(k.id), name: k.name, ip: k.ip, askedAt: k.asked_at, approvedAt: k.approved_at, lastSeen: k.last_seen }))
    res.json({ way: JSON.parse(getSetting('script_way') || 'null'), open: pairingOpen(), pending: all.filter((k) => !k.approvedAt), paired: all.filter((k) => k.approvedAt) })
  })
  app.post(ADMIN + '/api/pairing', requireAdmin, express.json({ limit: '2kb' }), (req, res) => {
    noindex(res)
    const b = req.body || {}
    if (b.open) {
      setSetting('pair_until', new Date(Date.now() + 3600 * 1000).toISOString())
      return res.json({ ok: true })
    }
    const now = new Date().toISOString()
    if (!db.prepare('UPDATE script_keys SET approved_at = ? WHERE id = ? AND approved_at IS NULL').run(now, String(b.approve || '')).changes) return res.status(404).json({ error: 'That request is gone. Wait for the next script run.' })
    db.prepare('DELETE FROM script_keys WHERE approved_at IS NULL').run()
    setSetting('pair_until', '')
    res.json({ ok: true })
  })
  app.delete(ADMIN + '/api/pairing', requireAdmin, express.json({ limit: '2kb' }), (req, res) => {
    noindex(res)
    db.prepare('DELETE FROM script_keys WHERE id = ?').run(String((req.body || {}).id || ''))
    res.json({ ok: true })
  })
  app.post(ADMIN + '/api/rules', requireAdmin, express.json({ limit: '10kb' }), (req, res) => {
    noindex(res)
    const rule = cleanRule(req.body || {})
    if (!getSetting('rules_ready')) return res.status(409).json({ error: 'The rules have not moved over from the sheet yet. Wait for the next script run.' })
    if (!rule.slug || !RULE_ACTIONS.includes(rule.action)) return res.status(400).json({ error: 'Needs a slug and an action' })
    if (rule.action === 'MAP' && !/^\d+$/.test(rule.tmdb) && !isDay(rule.release)) return res.status(400).json({ error: 'A MAP rule needs a TMDB number or a release date' })
    if ((rule.tmdb && !/^\d+$/.test(rule.tmdb)) || (rule.release && !isDay(rule.release))) return res.status(400).json({ error: 'The TMDB ID is a number and the date looks like 2027-01-15' })
    putRule(rule)
    res.json({ ok: true })
  })
  app.delete(ADMIN + '/api/rules', requireAdmin, express.json({ limit: '10kb' }), (req, res) => {
    noindex(res)
    const rule = cleanRule(req.body || {})
    db.prepare('DELETE FROM slug_rules WHERE slug = ? AND action = ?').run(rule.slug, rule.action)
    res.json({ ok: true })
  })
  app.get(ADMIN + '/api/roadmap', requireAdmin, (req, res) => {
    const f = path.join(__dirname, 'ROADMAP.md')
    res.type('text/plain').send(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')
  })
} else {
  app.use(ADMIN, (req, res) => res.status(404).json({ error: 'off' }))
  console.log('Admin login is OFF (set adminPassword in CONFIG to turn it on).')
}

app.use(express.static(path.join(__dirname, 'public')))
app.listen(CONFIG.port, () => console.log(`Playlist Builder on http://localhost:${CONFIG.port}  (data: ${CONFIG.dataSource}${adminOn ? ', admin login on' : ''})`))
