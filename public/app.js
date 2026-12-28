/* UI for the playlist builder. All scheduling logic lives in engine.js. */
(function () {
  'use strict'
  const U = PB.util
  const CFG = PB.DEFAULT_CFG
  const LS_KEY = 'pb-state-v1'

  let idSeq = Date.now()
  let ctx = null
  let meta = null
  let state = loadState()
  const openPlaylists = new Set()
  let lastPlan = null
  let recent = [] // trailers of recently saved playlists, from /data/recent
  let livePlans = [] // saved plans that still count, from /data/recent
  let noteText = ''
  let draftRev = null // revision of the shared draft this page is based on, null = not talking to the server yet
  let draftSent = '' // the state the server has, as text
  let draftTimer = null
  let draftNote = ''
  const undoStack = []
  let loadError = ''
  let adminState = 'off' // 'off' = no admin password set, 'out' = logged out, 'in' = logged in
  let lastJson = ''
  const baseOf = {} // playlist id -> which playlist the "what changed" view compares with
  const viewOf = {} // playlist id -> 'changes' or 'full', when somebody picked one
  const pasteOut = {} // results of the paste boxes, shown until the next reload
  let saveMsg = ''

  /* ---------------------------------------------------------------- state */
  function loadState() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_KEY))
      if (s && Array.isArray(s.films) && Array.isArray(s.slots)) return fill(s)
    } catch (e) {}
    return fill({ films: [newFilm(), newFilm()], slots: JSON.parse(JSON.stringify(PB.DEFAULT_SLOTS)), slotsTouched: false })
  }
  // things added over time, so an older draft or saved plan still opens
  function fill(s) {
    if (!s.calc) s.calc = newCalc()
    if (!Array.isArray(s.closed)) s.closed = [] // days the theatre is closed
    if (!s.totals) s.totals = {} // double-check results, by playlist + screen + exact content
    if (!s.keyText) s.keyText = {} // screen -> { at, text } copied from the GDC KDM page
    if (!s.keys) s.keys = {} // screen -> feature CPL (lower case) -> { at, keys: [{ id, from, to }] }, read from the film details on GDC
    if (!s.booked) s.booked = {} // screen -> day -> shows on the GDC schedule, as it was pasted. Always compared with the plan as it is now
    if (!s.ticks) s.ticks = {} // jobs and clips checked off, group -> keys
    s.films.forEach((f) => (f.trailerCount = 0))
    return s
  }
  function save() {
    const json = JSON.stringify(state)
    if (lastJson && json !== lastJson) {
      undoStack.push(lastJson)
      if (undoStack.length > 40) undoStack.shift()
    }
    lastJson = json
    store(json)
  }
  function store(json) {
    try {
      localStorage.setItem(LS_KEY, json)
    } catch (e) {}
    if (draftRev === null || json === draftSent) return
    clearTimeout(draftTimer)
    draftTimer = setTimeout(sendDraft, 700)
  }

  /* -------------------------------------------------------- shared draft */
  // remembers what the server last had, so a tab closed too early or an offline edit is not lost on the next visit
  const hash = (json) => {
    let h = json.length
    for (let i = 0; i < json.length; i++) h = (h * 31 + json.charCodeAt(i)) | 0
    return h
  }
  const setSync = (json) => {
    draftSent = json
    try {
      localStorage.setItem('pb-sync', JSON.stringify({ rev: draftRev, mark: hash(json) }))
    } catch (e) {}
  }
  const conflictNote = '<div class="alert alert-warning py-2">This plan was changed on another computer. <a href="#" data-act="drafttheirs">Load that one</a> or <a href="#" data-act="draftmine">keep what is on this screen</a>.</div>'
  let sending = false
  async function sendDraft() {
    if (sending) {
      draftTimer = setTimeout(sendDraft, 300)
      return
    }
    const json = JSON.stringify(state)
    if (draftRev === null || json === draftSent || draftNote === conflictNote) return
    sending = true
    try {
      const r = await fetch('data/draft', { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: `{"rev":${draftRev},"state":${json}}` })
      if (r.status === 409) {
        draftNote = conflictNote
        return showDraftNote()
      }
      if (!r.ok) throw new Error('HTTP ' + r.status)
      draftRev = (await r.json()).rev
      setSync(json)
      if (draftNote) {
        draftNote = ''
        showDraftNote()
      }
    } catch (e) {
      draftNote = '<div class="alert alert-warning py-2">Can\'t reach the server, so changes are only kept in this browser for now.</div>'
      showDraftNote()
    } finally {
      sending = false
    }
  }
  const showDraftNote = () => {
    const box = document.getElementById('draftNote')
    if (box) box.innerHTML = draftNote
  }
  async function getDraft() {
    const r = await fetch('data/draft', { credentials: 'same-origin' })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    return r.json()
  }
  function useDraft(d) {
    draftRev = d.rev
    if (!d.state) return
    state = fill(d.state)
    setSync(JSON.stringify(d.state))
    lastJson = ''
    undoStack.length = 0
  }
  async function loadDraft() {
    if (!meta.canSave) return // sample data stays in this browser
    try {
      const d = await getDraft()
      // a plan just opened from the admin page wins over the shared draft
      let sync = null
      try {
        sync = JSON.parse(localStorage.getItem('pb-sync'))
      } catch (e) {}
      const local = localStorage.getItem(LS_KEY)
      const unsent = sync && local && hash(local) !== sync.mark
      if (state.reopened || (unsent && sync.rev === d.rev)) draftRev = d.rev
      else if (unsent && d.state) {
        draftRev = d.rev
        draftNote = conflictNote
      } else useDraft(d)
    } catch (e) {
      draftRev = null
    }
  }
  /* ------------------------------------------------------ live updates */
  // Once a minute, and when you come back to the tab, ask if anything is new: the script uploaded, somebody saved a week
  // or worked on this one on another computer. New data goes in by itself, but it never changes a playlist under your
  // hands. When it would, it waits for a click.
  let seen = null // what the server had when the data on this page was loaded: { mark, plan }
  let waiting = null // { mark, plan, names } new data that would change these playlists
  let pulling = false
  let dragging = null
  let loading = false
  let loadFailed = false
  let misses = 0 // tries in a row without an answer
  let appSeen = '' // the version of the site this page came with
  let day = '' // the day this page was last built for
  let touched = 0
  for (const type of ['pointerdown', 'keydown', 'input', 'wheel']) document.addEventListener(type, () => (touched = Date.now()), { capture: true, passive: true })
  const idle = (sec) => Date.now() - touched > sec * 1000
  // A dropdown keeps the focus after you picked something, and the note and calculator boxes are already remembered,
  // so those only count while somebody is really at it. Any other half typed box would be lost, so it always counts.
  const typing = () => {
    const at = document.activeElement
    if (dragging || (at && at.tagName === 'SELECT' && !idle(45))) return true
    return [...document.querySelectorAll('#app input:not([type=checkbox]), #app textarea')].some((x) => x.value !== x.defaultValue && !((x.id === 'noteBox' || x.dataset.calc) && idle(45)))
  }
  const showStatus = () => {
    if (meta) document.getElementById('dataStatus').innerHTML = misses > 2 ? '<span class="text-warning">Not updating, can\'t reach the server. Reload the page if this stays.</span>' : `${meta.source === 'sample' ? 'Sample data. ' : ''}${sheetAge()}`
  }
  const contentOf = (plan) =>
    new Map(plan.playlists.concat(plan.parties).map((pl) => [pl.name, [pl.items.map((i) => `${i.cpl}:${i.runtime}:${i.cues.map((c) => c.label + c.at)}`), plan.schedule.filter((e) => e.pl === pl).map((e) => `${e.screen} ${e.startDate} ${e.endDate} ${e.startClock}`)].join('|')]))
  async function pull() {
    if (pulling || loading || document.hidden || typing()) return
    pulling = true
    try {
      if (!ctx || !lastPlan || loadFailed) return void (await load(false))
      const get = async (url) => {
        const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
        if (!r.ok) throw new Error('HTTP ' + r.status)
        return r.json()
      }
      const now = await get('data/now')
      misses = 0
      meta.scriptSeen = now.scriptSeen
      showStatus()
      const clean = () => draftRev !== null && JSON.stringify(state) === draftSent && !sending
      // The site itself was updated. Only when nobody is using this page and there is nothing on it to lose.
      if (now.app && now.app !== appSeen && idle(60) && !typing() && !noteText && (draftRev === null || clean())) return void location.reload()
      if (ADMIN_PAGES[route().page] && adminState === 'in') PBAdmin.refresh()
      if (draftRev === null && meta.canSave) {
        await loadDraft() // the server did not answer when the page opened
        if (draftRev !== null) render()
      }
      if (now.rev !== draftRev && clean()) {
        const d = await getDraft()
        if (clean() && !typing()) {
          useDraft(d)
          render()
        }
      }
      // a new day: other shows on Tonight, and maybe the next week on Plan
      if (day !== todayISO() && idle(300) && !typing()) {
        day = todayISO()
        await loadRecent()
        rollWeek()
        applyDefaultSlots()
        render()
      } else if (route().page === 'tonight') paint() // what is playing right now
      const known = waiting || seen
      if (!known || (now.mark === known.mark && now.plan === known.plan)) return
      const [rows, late] = await Promise.all([get('data/rows'), get('data/recent?today=' + todayISO())])
      if (typing()) return
      const old = { meta, ctx, recent, livePlans }
      const before = contentOf(lastPlan)
      meta = rows
      ctx = PB.loadData(rows.rows)
      recent = late.playlists || []
      livePlans = late.plans || []
      const after = contentOf(PB.buildPlan(ctx, planInput()))
      const names = [...new Set([...before.keys(), ...after.keys()])].filter((x) => before.get(x) !== after.get(x))
      const at = { mark: rows.mark, plan: rows.plan }
      if (names.length) {
        ;({ meta, ctx, recent, livePlans } = old)
        meta.scriptSeen = now.scriptSeen
        waiting = Object.assign(at, { names })
        return paint()
      }
      waiting = null
      seen = at
      showStatus()
      render()
    } catch (e) {
      // no answer, the next try is in a minute
      misses++
      showStatus()
    } finally {
      pulling = false
    }
  }
  setInterval(pull, 60000)
  window.addEventListener('focus', pull)
  document.addEventListener('visibilitychange', pull)
  function newFilm() {
    // weeks: your edits per SV week, keyed by its Monday: { mode, trailerKeys, removed, forceTrim }
    //   mode 'custom' = your own list, 'auto' = fresh automatic picks, no entry = reuse the saved playlist of that same SV week when there is one
    //   removed = slots taken out by hand, forceTrim = you asked for the short on time cuts on a hand edited list
    // extras: clips added by hand, on every playlist of the run (null = whatever the earlier run had)
    return { id: 'f' + idSeq++, featureKey: '', start: '', end: '', endTouched: false, slots: [], ratingOverride: '', trailerCount: 0, exclude: [], weeks: {}, extras: null }
  }
  function newCalc() {
    return { showtime: '15:30', min: '', sec: '', featureKey: '', pauses: '', after: '' }
  }
  const mondaysOf = (f) => (f.start && f.end && f.start <= f.end ? [...new Set(U.dateRange(f.start, f.end).map(U.mondayOf))] : [])
  // The page always opens on the upcoming Friday through Thursday. Dates you typed stay until that default week moves on.
  // A plan opened from the admin page keeps its own dates.
  function rollWeek() {
    const d = PB.defaultDates(todayISO())
    const keep = state.reopened || state.week === d.start
    if (!keep) {
      state.ticks = {}
      state.booked = {}
      // keys that ran out are no use anymore
      for (const n in state.keys) for (const c in state.keys[n]) if (!state.keys[n][c].keys.some((k) => k.to >= todayISO())) delete state.keys[n][c]
    }
    state.week = d.start
    delete state.reopened
    for (const f of state.films) {
      if (!f.weeks) {
        // made before edits were kept per SV week
        f.weeks = {}
        if (f.trailerMode === 'custom' && Array.isArray(f.trailerKeys)) mondaysOf(f).forEach((m) => (f.weeks[m] = { mode: 'custom', trailerKeys: f.trailerKeys, removed: f.removed || [] }))
      }
      if (!keep || !f.start || !f.end) {
        f.start = d.start
        f.end = d.end
        f.endTouched = false
      }
    }
  }
  // The top film sets the dates for everybody. Changing any other film only changes that one.
  function syncDates(f) {
    if (f !== state.films[0]) return
    for (const o of state.films) {
      o.start = f.start
      o.end = f.end
      o.endTouched = f.endTouched
    }
  }
  function applyDefaultSlots() {
    if (state.slotsTouched) return
    const d = PB.defaultFilmSlots(state.films.length)
    state.films.forEach((f, i) => (f.slots = d[i] ? d[i].slice() : []))
  }
  function todayISO() {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  /* -------------------------------------------------------------- helpers */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const mdy = (iso) => {
    const [y, m, d] = iso.split('-')
    return `${m}/${d}/${y}`
  }
  const dayLabel = (iso) => `${DOW[U.dow(iso)]} ${U.fmtShortDate(iso)}`
  const rangeLabel = (a, b) => (a === b ? dayLabel(a) : `${dayLabel(a)} – ${dayLabel(b)}`)
  const copyable = (text, cls) => `<span class="copy ${cls || ''}" data-copy="${esc(text)}" title="Click to copy">${esc(text)}</span>`
  const scr = (n) => CFG.screens[n].name

  /* -------------------------------------------------------------- loading */
  async function load(force) {
    const btn = document.getElementById('refreshBtn')
    btn.disabled = true
    loading = true
    try {
      const r = await fetch('data/rows' + (force ? '?refresh=1' : ''), { credentials: 'same-origin' })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      meta = await r.json()
      ctx = PB.loadData(meta.rows)
      await loadRecent()
      if (draftRev === null) await loadDraft()
      loadError = ''
      loadFailed = false
      misses = 0
      if (!appSeen) appSeen = meta.app || ''
      day = todayISO()
      seen = { mark: meta.mark, plan: meta.plan }
      waiting = null
      showStatus()
      rollWeek()
      applyDefaultSlots() // a fresh browser starts with the default showtimes picked
      // drop selections that vanished from the sheet
      state.films.forEach((f) => {
        if (f.featureKey && !ctx.features.some((x) => x.key === f.featureKey)) f.featureKey = ''
      })
      render()
    } catch (e) {
      loadError = `Could not load the playlist data (${e.message}). It tries again every minute. If it keeps happening, check that the app is running on vm1.`
      loadFailed = true
      paint()
    } finally {
      loading = false
      btn.disabled = false
    }
  }

  async function loadRecent() {
    try {
      const r = await fetch('data/recent?today=' + todayISO(), { credentials: 'same-origin' })
      if (r.ok) {
        const j = await r.json()
        recent = j.playlists || []
        livePlans = j.plans || []
      }
    } catch (e) {
      recent = []
    }
  }

  // The trailer script checks in with the server on every run. If it goes quiet the sheet is getting old.
  function sheetAge() {
    if (meta.source === 'sample') return 'Loaded ' + new Date(meta.fetchedAt).toLocaleTimeString()
    if (!meta.scriptSeen) return '<span class="text-warning">Script has not checked in yet</span>'
    const min = Math.max(0, Math.round((Date.now() - new Date(meta.scriptSeen)) / 60000))
    const ago = min < 60 ? `${min} min` : min < 2880 ? `${Math.round(min / 60)} hr` : `${Math.round(min / 1440)} days`
    return min > 45 ? `<span class="text-warning">Script last ran ${ago} ago, the data may be old</span>` : `Script ran ${ago} ago`
  }

  /* ------------------------------------------------------ trailer memory */
  // The saved playlist of the same film that ended just before this run starts (a held over film).
  // With a Monday it has to be a playlist of that same SV week, so an SVW playlist never changes trailers halfway through its week.
  function earlierRun(f, monday) {
    const feat = ctx.features.find((x) => x.key === f.featureKey)
    if (!feat || !f.start || !recent.length) return null
    return recent
      .filter((p) => U.normTitle(p.title) === U.normTitle(feat.title) && p.end < f.start && U.daysBetween(p.end, f.start) <= 7 && (!monday || U.mondayOf(p.start) === monday))
      .sort((a, b) => b.end.localeCompare(a.end) || b.planId - a.planId)[0]
  }
  function inheritedWeek(f, monday) {
    const same = earlierRun(f, monday)
    if (!same) return null
    const keys = []
    for (const t of same.trailers) {
      const m =
        ctx.trailers.find((x) => t.key && x.key === t.key) ||
        ctx.trailers.find((x) => (x.scope && x.scope.cpl === t.cpl) || (x.flat && x.flat.cpl === t.cpl))
      if (m && !keys.includes(m.key)) keys.push(m.key)
    }
    return keys.length || !same.trailers.length ? { keys, removed: same.removed || [], planId: same.planId, end: same.end } : null
  }
  // Clips added by hand. A held over film keeps the ones from its earlier run until you change them.
  function extrasOf(f) {
    if (Array.isArray(f.extras)) return f.extras
    const run = earlierRun(f)
    return ((run && run.extras) || []).map((x, i) => Object.assign({ id: 'h' + i }, x))
  }
  // What one SV week of a film uses right now: your own list, that week's saved playlist, or the automatic pick (keys = null)
  function weekSource(f, monday) {
    const w = f.weeks[monday] || {}
    if (w.mode === 'custom') return { source: 'custom', keys: w.trailerKeys, removed: w.removed || [], canTrim: !!w.forceTrim }
    const h = inheritedWeek(f, monday)
    if (h && w.mode !== 'auto') return { source: 'history', keys: h.keys, removed: h.removed, canTrim: true, from: h }
    return { source: 'auto', keys: null, removed: [], canTrim: !f.trailerCount, from: h }
  }

  /* --------------------------------------------------------------- render */
  const planInput = () => {
    return {
      slots: state.slots,
      closed: state.closed,
      films: state.films.map((f) => {
        const weeks = {}
        if (f.featureKey)
          mondaysOf(f).forEach((m) => {
            const w = weekSource(f, m)
            weeks[m] = { trailerKeys: w.keys, removed: w.removed, canTrim: w.canTrim }
          })
        return { id: f.id, featureKey: f.featureKey, start: f.start, end: f.end, slots: f.slots, ratingOverride: f.ratingOverride, trailerCount: f.trailerCount, exclude: f.exclude, weeks, extras: f.featureKey ? extrasOf(f) : [] }
      }),
    }
  }
  function render() {
    if (!ctx) return
    save()
    let plan
    try {
      plan = PB.buildPlan(ctx, planInput())
    } catch (e) {
      console.error(e)
      loadError = `Something went wrong building the plan: ${e.message}. Press Undo to go back one step.`
      paint()
      return
    }
    loadError = ''
    lastPlan = plan
    document.getElementById('undoBtn').disabled = !undoStack.length
    paint()
  }

  /* --------------------------------------------------------------- pages */
  // The page is in the address (#cinema1/schedule), so back, forward and bookmarks work.
  // Tonight = what is on, Plan = what plays and what is in the playlists, Cinema 1 and 2 = everything to do on that projector, top to bottom.
  const PAGES = { tonight: 'Tonight', plan: 'Plan', cinema1: scr(1), cinema2: scr(2) }
  const ADMIN_PAGES = { trailers: 'Trailers', rules: 'Rules', history: 'Saved weeks', pc: 'Theatre PC', roadmap: 'Roadmap' }
  const OLD_PAGES = { home: 'tonight', playlists: 'cinema1', schedule: 'cinema1', ingest: 'cinema1' } // old bookmarks
  const route = () => {
    const [raw, ...rest] = location.hash.slice(1).split('/').map(decodeURIComponent)
    const name = OLD_PAGES[raw] || raw
    return { page: PAGES[name] || ADMIN_PAGES[name] || name === 'login' || name === 'edit' ? name : 'tonight', arg: rest.join('/') }
  }
  const go = (page, arg) => `#${page}${arg ? '/' + encodeURIComponent(arg) : ''}`
  let painted = ''
  // painting replaces the page, so put the keyboard back where it was
  const focusId = (el) => (el && el !== document.body && document.getElementById('app').contains(el) ? el.id || JSON.stringify(el.dataset) + (el.getAttribute('href') || '') : '')
  function paint() {
    const { page, arg } = route()
    const app = document.getElementById('app')
    const at = document.activeElement
    const had = focusId(at)
    const caret = had && at.type === 'text' ? at.selectionStart : null
    paintNav(page)
    document.title = `${PAGES[page] || ADMIN_PAGES[page] || (page === 'edit' ? 'Edit' : 'Log in')}, ShowKeeper`
    const here = page + '/' + arg
    const moved = painted !== here
    painted = here
    if (moved) keyMsg = bookMsg = ''
    const isAdmin = !!ADMIN_PAGES[page]
    document.getElementById('banner').innerHTML =
      (meta && meta.source === 'sample' && !isAdmin && page !== 'login'
        ? '<div class="alert alert-warning m-3 py-2"><b>Sample data.</b> The run lengths are placeholders, so these times are only for testing and saving is off. The real data shows up once the trailer script uploads.</div>'
        : '') +
      (waiting && !isAdmin && page !== 'login'
        ? `<div class="alert alert-warning m-3 py-2">The theatre sent new data that changes <b>${waiting.names.map(esc).join(', ')}</b>. Nothing here changes until you say so. <a href="#" data-act="newdata">Use the new data</a></div>`
        : '')
    if (isAdmin && adminState === 'in') adminPage(app, page, arg)
    else if (isAdmin || page === 'login') PBAdmin.login(app, page)
    else if (loadError) app.innerHTML = `<div class="alert alert-danger m-4">${esc(loadError)}</div>`
    else if (lastPlan) {
      app.innerHTML = `<div id="draftNote">${draftNote}</div>` + { tonight: tonightPage, plan: planPage, edit: editPage, cinema1: (p, a) => cinemaPage(p, 1, a), cinema2: (p, a) => cinemaPage(p, 2, a) }[page](lastPlan, arg)
      restoreOpen()
    }
    if (moved) window.scrollTo(0, 0)
    else if (had) {
      const el = [...app.querySelectorAll('a, button, input, select, textarea')].find((x) => focusId(x) === had)
      if (el) {
        el.focus({ preventScroll: true })
        if (caret !== null && el.setSelectionRange) el.setSelectionRange(caret, caret)
      }
    }
  }
  function paintNav(page) {
    const count = (n) => {
      if (!lastPlan || !lastPlan.playlists.length) return ''
      const jobs = jobsFor(lastPlan, n)
      const done = jobs.filter((j) => j.done).length
      return `<small>${done === jobs.length ? 'Done' : `${done} of ${jobs.length}`}</small>`
    }
    const at = page === 'edit' ? 'plan' : page
    const link = (id, text, extra, on) => `<a href="#${id}" ${on ? 'class="on" aria-current="page"' : ''}>${text}${extra || ''}</a>`
    document.getElementById('nav').innerHTML =
      Object.entries(PAGES).map(([id, text]) => link(id, text, id === 'cinema1' ? count(1) : id === 'cinema2' ? count(2) : '', id === at)).join('') +
      (adminState === 'in' ? link('trailers', 'Admin', '', !!ADMIN_PAGES[page]) : '')
    const btn = document.getElementById('loginBtn')
    btn.hidden = adminState === 'off'
    btn.textContent = adminState === 'in' ? 'Log out' : 'Admin login'
  }
  function adminPage(app, page, arg) {
    if (!document.getElementById('adminView')) app.innerHTML = '<div class="two"><nav class="jobs" id="adminNav" aria-label="Admin pages"></nav><div class="det"><div id="adminView"></div></div></div>'
    document.getElementById('adminNav').innerHTML = Object.entries(ADMIN_PAGES).map(([id, t]) => `<a class="job ${id === page ? 'on' : ''}" href="#${id}" ${id === page ? 'aria-current="page"' : ''}>${t}</a>`).join('')
    PBAdmin.show(page, document.getElementById('adminView'), arg)
  }
  window.addEventListener('hashchange', paint)
  document.getElementById('menuBtn').addEventListener('click', () => document.querySelector('.bar').classList.toggle('open'))
  document.getElementById('loginBtn').addEventListener('click', async () => {
    if (adminState !== 'in') return void (location.hash = 'login')
    await PBAdmin.logout()
    adminState = 'out'
    if (ADMIN_PAGES[route().page]) location.hash = 'tonight'
    else paint()
  })
  PBAdmin.onChange = (now, next) => {
    adminState = now
    if (next && next !== route().page) location.hash = next
    else paint()
  }

  /* ---- small parts */
  const MARK = {
    ok: '<svg width="13" height="11" viewBox="0 0 12 10" aria-hidden="true"><path d="M1 5l3.5 3.5L11 1"/></svg>',
    bang: '<svg width="4" height="13" viewBox="0 0 4 13" aria-hidden="true"><path d="M2 0v8M2 10.5v2.5"/></svg>',
  }
  const WORDS = { ok: 'Done', warn: 'Look at this', error: 'Problem', '': 'Not done' }
  const mark = (level) => `<span class="k k-${level || 'open'}" role="img" aria-label="${WORDS[level || '']}">${level === 'ok' ? MARK.ok : level ? MARK.bang : ''}</span>`
  const gdc = (n, cls) => `<a class="${cls || 'btn btn-outline-secondary'}" href="http://${CFG.screens[n].ip}" target="_blank" rel="noopener">Open GDC</a>`
  const copyBtn = (text, label, cls) => `<button type="button" class="btn btn-outline-secondary ${cls || 'btn-sm'}" data-copy="${esc(text)}">${label}</button>`
  const cueTags = (it) => it.cues.map((c) => `<span class="cue" ${c.pause ? `title="Pauses the playlist ${c.pause}s"` : ''}>${esc(c.label)}${c.at ? ' at ' + U.fmtTC(c.at) : ''}</span>`).join('')
  const clipName = (it) => esc(it.label.replace(/^Trailer \d+: /, ''))
  const cplText = (it) => (/^\(/.test(it.cpl || '') ? `<span class="soft">${esc(it.cpl.slice(1, -1))}</span>` : it.flight ? `<span class="soft">Coke Flight ${esc(it.flight)}, GEN or GPG</span>` : it.cpl ? copyable(it.cpl, 'mono') : '<span class="text-danger">?</span>')

  /* ---- ticks: what somebody checked off. Shared with the draft. A clip that changes gets a new key, so its tick goes away. */
  const ticked = (group, key) => (state.ticks[group] || []).includes(key)
  const tick = (group, key, label) => `<button type="button" class="k ${ticked(group, key) ? 'k-ok' : 'k-open'}" role="checkbox" aria-checked="${ticked(group, key)}" aria-label="${esc(label)}" data-act="tick" data-group="${esc(group)}" data-key="${esc(key)}">${ticked(group, key) ? MARK.ok : ''}</button>`
  const clipKeys = (pl) => {
    const seen = {}
    return pl.items.map((it) => {
      const k = `${it.cpl}|${it.cues.map((c) => c.label).join(',')}`
      seen[k] = (seen[k] || 0) + 1
      return seen[k] > 1 ? k + '#' + seen[k] : k
    })
  }
  const showKey = (e) => `${e.pl.name}|${e.startDate}|${e.startClock}|${e.extraDays}`

  /* ---- the job list of one projector */
  const featuresOn = (plan, n) => {
    const out = []
    for (const pl of plan.playlists) {
      if (!pl.screenList.includes(n)) continue
      const cpl = pl.film.feature.cpl
      const f = out.find((x) => x.cpl === cpl)
      if (f) f.pls.push(pl)
      else out.push({ cpl, title: pl.title, pls: [pl] })
    }
    return out
  }
  // the keys of a feature as they are on the projector, pasted from its details on GDC
  const keysSeen = (cpl, n) => (state.keys[n] || {})[cpl.toLowerCase()]
  // every show of a feature this week, on one screen or on both
  const filmShows = (cpl, n) => PB.showTimes(lastPlan.schedule.filter((e) => e.pl.film.feature.cpl === cpl && (!n || e.screen === n)))
  const stampText = (x) => `${dayLabel(x.slice(0, 10))} ${U.fmt12(U.parseHM(x.slice(11)))}`
  const pastedAt = (at) => `pasted ${new Date(at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
  function seenRow(seen, shows) {
    if (!seen.keys.length) return { level: 'error', text: `There is no key on the projector (${pastedAt(seen.at)})` }
    const gaps = PB.keyGaps(seen.keys, shows)
    const spans = seen.keys.slice().sort((a, b) => a.from.localeCompare(b.from))
    const list = spans.map((k) => `${stampText(k.from)} to ${stampText(k.to)}`).join(' and ')
    if (!gaps.length) return { level: 'ok', text: `${spans.length > 1 ? spans.length + ' keys on the projector cover' : 'The key on the projector covers'} every show, good until ${stampText(spans.map((k) => k.to).sort().slice(-1)[0])} (${pastedAt(seen.at)})` }
    const first = gaps.slice(0, 3).map((s) => `${dayLabel(s.day)} ${U.fmt12(s.showSec)}`).join(', ')
    return { level: 'error', text: `No key for ${gaps.length === shows.length ? 'any show' : `${first}${gaps.length > 3 ? ` and ${gaps.length - 3} more` : ''}`}. On the projector: ${list} (${pastedAt(seen.at)})` }
  }
  function keyRow(f, n) {
    const seen = keysSeen(f.cpl, n)
    if (seen) return seenRow(seen, filmShows(f.cpl, n))
    const real = f.pls.map((pl) => installedKey(pl, n))
    const text = (r) => esc(r.text.replace(scr(n) + ': ', ''))
    const bad = real.find((r) => r.level === 'error')
    const last = f.pls.map((p) => p.end).sort().slice(-1)[0]
    const key = `${f.cpl}|${f.pls.map((p) => p.start).sort()[0]}|${last}`
    if (bad) return { level: 'error', text: text(bad) }
    if (real.every((r) => r.level === 'ok')) return { level: 'ok', text: text(real[0]) }
    if (ticked('keys#' + n, key)) return { level: 'ok', key, text: 'You checked it on the projector' }
    const file = f.pls.flatMap((pl) => pl.warnings).filter((w) => w.kind === 'keys' && w.text.includes(scr(n)))
    if (file.length) return { level: 'error', key, text: esc(file[0].text) }
    return { level: '', key, text: ctx.kdmListed ? `The key file covers the run through ${dayLabel(last)}. Make sure it is loaded, then tick it.` : 'The script has not sent a key list yet, so check this one on the projector.' }
  }
  // A party playlist is not deleted between weeks, so a held over film most likely still has it.
  // Only when it is the same version of the film, going by the saved weeks.
  function partyFromBefore(pl) {
    const before = recent.filter((p) => U.normTitle(p.title) === U.normTitle(pl.title) && p.start < pl.start && p.end < pl.start && U.daysBetween(p.end, pl.start) <= 7)
    if (!before.length) return ''
    return before.some((p) => (p.items || []).some((i) => i.kind === 'feature' && i.cpl === pl.film.feature.cpl)) ? 'same' : 'other'
  }
  // what would stop the backup from playing on this screen. A key pasted from the projector says more than the key file.
  function partyIssues(pl, n) {
    const seen = keysSeen(pl.film.feature.cpl, n)
    const bad = seen ? PB.keyGaps(seen.keys, filmShows(pl.film.feature.cpl)).length : 0
    const key = seen ? (bad ? `No key on ${scr(n)} that covers the whole run` : '') : pl.issues[n].key
    return [pl.issues[n].miss, key && `${key}. Without it this playlist will not play here`].filter(Boolean)
  }
  function partyJob(pl, n) {
    const t = doubleChecked(pl, n)
    const held = partyFromBefore(pl) === 'same'
    const issues = partyIssues(pl, n)
    const issue = issues.length
    return {
      id: pl.id, pl, group: 'Party playlists', name: pl.name,
      level: t ? (t.ok ? (issue ? 'warn' : 'ok') : 'error') : held || issue ? 'warn' : '',
      done: !!(t && t.ok) || (!t && held),
      text: issue ? issues[0].split(/[:,(.]/)[0].trim() : held && !t ? 'Should still be there from last week' : 'Backup, no ads',
    }
  }
  function jobsFor(plan, n) {
    const left = ctx.ingest.filter((x) => !x.on.includes(n))
    const mine = plan.playlists.filter((p) => p.screenList.includes(n))
    const used = new Set(mine.concat(plan.parties).flatMap((p) => p.items.map((i) => i.cpl)))
    const now = left.filter((x) => used.has(x.cpl)).length
    const keys = featuresOn(plan, n).map((f) => keyRow(f, n))
    const shows = plan.schedule.filter((e) => e.screen === n)
    const entered = shows.filter((e) => ticked('sched#' + n, showKey(e))).length
    const book = bookedOn(plan, n)
    const right = shows.filter((e) => ticked('sched#' + n, showKey(e)) || entryState(book, e) === 'ok').length
    const badKeys = keys.filter((k) => k.level === 'error').length
    const jobs = [
      { id: 'ingest', group: 'Get ready', name: 'Ingest trailers', level: !left.length ? 'ok' : now ? '' : 'warn', done: !now, text: !left.length ? 'Nothing left' : `${left.length} left${now ? '' : ', none for this week'}` },
      { id: 'keys', group: 'Get ready', name: 'Keys', level: badKeys ? 'error' : keys.every((k) => k.level === 'ok') ? 'ok' : '', done: !mine.length, text: !mine.length ? 'Only for the party playlist' : badKeys ? `${badKeys} with a problem` : keys.every((k) => k.level === 'ok') ? 'All on the projector' : 'Check they are loaded' },
      ...mine.map((pl) => {
        const t = doubleChecked(pl, n)
        return { id: pl.id, pl, group: 'Build playlists', name: pl.name, level: pl.draft ? 'warn' : !t ? '' : t.ok ? 'ok' : 'error', text: pl.draft ? 'Draft, waiting on SV ads' : rangeLabel(pl.start, pl.end) }
      }),
      ...plan.parties.map((pl) => partyJob(pl, n)),
      { id: 'schedule', group: 'Put on the schedule', name: 'Schedule', level: shows.some((e) => !e.verify.ok) || (book && book.problems.length) ? 'error' : right === shows.length ? 'ok' : '', text: book && book.problems.length ? 'Something is wrong on GDC' : book && book.checked.length ? (book.waiting.length ? `Checked, waiting on ${daysText(book.waiting)}` : 'Every day checked') : entered ? `${entered} of ${shows.length} entered` : `${shows.length} start time${shows.length === 1 ? '' : 's'}` },
    ]
    jobs.forEach((j) => (j.done = j.done || j.level === 'ok'))
    // nothing plays here this week, the backups still go on
    return mine.length ? jobs : jobs.filter((j) => j.id !== 'schedule')
  }

  /* ---- cinema 1 and 2 */
  function cinemaPage(plan, n, arg) {
    if (!plan.playlists.length) return `<div class="empty"><h1>Nothing is planned yet</h1><p>Pick the films and showtimes first.</p><a class="btn btn-primary" href="#plan">Go to Plan</a></div>`
    const jobs = jobsFor(plan, n)
    const job = jobs.find((j) => j.id === arg) || jobs.find((j) => !j.done) || jobs.find((j) => j.pl)
    if (job.id !== arg) {
      // stay on this job once it is done, instead of jumping away
      history.replaceState(null, '', go('cinema' + n, job.id))
      painted = `cinema${n}/${job.id}`
    }
    let group = ''
    const list = jobs
      .map((j) => {
        const h = j.group === group ? '' : `<h2>${(group = j.group)}</h2>`
        return `${h}<a class="job ${j === job ? 'on' : j.done ? 'done' : ''}" ${j === job ? 'aria-current="true"' : ''} href="${esc(go('cinema' + n, j.id))}">${mark(j.level)}<span><span class="t">${esc(j.name)}</span><small>${esc(j.text)}</small></span></a>`
      })
      .join('')
    const pick = `<select class="custom-select jobpick" data-act="job" aria-label="Job">${jobs.map((j, i) => `<option value="${esc(go('cinema' + n, j.id))}" ${j === job ? 'selected' : ''}>${j.done ? '\u2713 ' : ''}${i + 1} of ${jobs.length}: ${esc(j.name)}</option>`).join('')}</select>`
    // the next open job on this projector, then the other projector
    const at = jobs.indexOf(job)
    const nx = jobs.slice(at + 1).concat(jobs.slice(0, at)).find((j) => !j.done)
    const other = 3 - n
    const next = nx
      ? { href: go('cinema' + n, nx.id), text: nx.name }
      : jobsFor(plan, other).some((j) => !j.done)
        ? { href: '#cinema' + other, text: scr(other) }
        : { href: '#tonight', text: 'Tonight' }
    const nextBtn = (cls, word) => `<a class="btn ${cls || 'btn-primary'} next" href="${esc(next.href)}">${word || `Next: ${esc(next.text)}`}</a>`
    const body = job.id === 'ingest' ? ingestJob(n, nextBtn) : job.id === 'keys' ? keysJob(plan, n, nextBtn) : job.id === 'schedule' ? scheduleJob(plan, n, nextBtn) : buildJob(plan, job.pl, n, nextBtn)
    return `<div class="two"><nav class="jobs" aria-label="Jobs on ${scr(n)}">${list}</nav><div class="det">${pick}${body}</div></div>`
  }
  const foot = (html) => `<div class="foot">${html}</div>`

  function ingestJob(n, nextBtn) {
    const list = ctx.ingest.filter((x) => !x.on.includes(n))
    const reported = [...ctx.clips.values()].some((c) => c.on)
    const rows = list
      .map((x) => `<div class="ln">${mark('')}<div class="grow"><div>${esc(x.title)}${x.on.length ? ` <span class="soft sm">already on ${scr(x.on[0])}</span>` : ''}${x.notes ? ` <span class="soft sm">${esc(x.notes)}</span>` : ''}</div><div class="mono soft">${esc(x.cpl)}</div></div>${copyBtn(x.cpl, 'Copy')}</div>`)
      .join('')
    return `<div class="head"><h1>${list.length ? `Ingest ${list.length} trailer${list.length > 1 ? 's' : ''}` : 'Nothing to ingest'}</h1><div class="acts">${list.length ? copyBtn(list.map((x) => x.cpl).join(' '), 'Copy all names', ' ') : ''}${gdc(n)}</div></div>
      ${rows ? `<div class="lines">${rows}</div><p class="soft sm mt-3">These go away by themselves once the script sees them on the projector.</p>` : ''}
      ${reported ? '' : '<p class="text-warning">The script has not reported which projector has what yet.</p>'}
      <details class="mt-3" data-id="filter"><summary>Hide the other folders on the GDC page</summary><p class="mt-2">Drag <a class="btn btn-sm btn-outline-secondary" href="javascript:${esc(encodeURIComponent('(' + gdcFilter.toString() + ')()'))}" data-act="bookmark">GDC folder filter</a> to your bookmarks bar once.
        On GDC, open the QNAP source and the trailer folder, click the bookmark and paste the copied names. It only hides names in your browser, it doesn't click or load anything.</p></details>
      ${foot(nextBtn())}`
  }

  function keysJob(plan, n, nextBtn) {
    const k = state.keyText[n]
    const rows = featuresOn(plan, n)
      .map((f) => {
        const r = keyRow(f, n)
        const box = r.key && r.level !== 'error' ? tick('keys#' + n, r.key, `Key for ${f.title} is loaded`) : mark(r.level)
        const over = r.key && r.level === 'error' ? `<button type="button" class="btn btn-sm btn-outline-secondary" data-act="tick" data-group="keys#${n}" data-key="${esc(r.key)}">It's on the projector</button>` : ''
        return `<div class="ln">${box}<div class="grow"><div>${esc(f.title)}</div><div class="sm ${r.level === 'error' ? 'text-danger' : 'soft'}">${r.text}</div></div>${over}</div>`
      })
      .join('')
    // a film that only plays on the other screen still has its backup here
    const spare = plan.parties
      .filter((p) => !featuresOn(plan, n).some((f) => f.cpl === p.film.feature.cpl))
      .map((p) => {
        const seen = keysSeen(p.film.feature.cpl, n)
        const r = seen ? seenRow(seen, filmShows(p.film.feature.cpl)) : { level: '', text: esc(p.issues[n].key) || 'Not pasted yet' }
        return `<div class="ln">${mark(r.level === 'error' ? 'warn' : r.level)}<div class="grow"><div>${esc(p.title)}</div><div class="sm soft">${r.text}</div></div></div>`
      })
      .join('')
    return `<div class="head"><h1>Keys on ${scr(n)}</h1><div class="acts">${gdc(n)}</div></div><div class="lines">${rows || '<div class="ln soft">Nothing plays here this week</div>'}</div>
      ${spare ? `<h2 class="mt-4 mb-2">Only for the party playlists</h2><div class="lines">${spare}</div>` : ''}
      <div class="mt-4" data-keybox="${n}"><h2>Check what is on the projector</h2><label for="keys${n}">On the ${scr(n)} GDC, copy the details of a film with its KDM list, then press Ctrl+V anywhere on this page. Several films at once is fine, and so is only the part from KDM Annotation down.</label>
        <div class="d-flex"><textarea class="form-control mr-2" rows="1" id="keys${n}" data-x="keys" placeholder="Paste a key"></textarea><button type="button" class="btn btn-outline-secondary" data-act="pastekeys" data-scr="${n}">Check</button></div>
        <div class="mt-2" role="status">${keyMsg || (k ? `<span class="soft sm">Key page ${pastedAt(k.at)}</span>` : '')}</div></div>
      ${foot(nextBtn())}`
  }

  function buildJob(plan, pl, n, nextBtn) {
    const t = doubleChecked(pl, n)
    const id = checkKey(pl, n)
    const list = pl.party ? [] : bases(plan, pl)
    const base = list.find((b) => b.id === baseOf[pl.id]) || list[0]
    const diff = base && PB.diffPlaylists(base.items, pl.items)
    // opens on whichever is less work, or on the whole list when the length is off, so the missing clip shows
    const view = base ? viewOf[pl.id] || (diff.steps.length <= 6 && !(t && !t.ok) ? 'changes' : 'full') : 'full'
    const seg = base ? `<div class="seg" role="group" aria-label="What to show">${[['changes', 'What changed'], ['full', 'Whole list']].map(([v, text]) => `<button type="button" data-act="buildview" data-pl="${esc(pl.id)}" data-view="${v}" aria-pressed="${view === v}">${text}</button>`).join('')}</div>` : ''
    const warns = pl.warnings.filter((w) => w.level !== 'info' && w.kind !== 'keys')
    const stale = staleRows().filter((x) => x.name === pl.name)
    const out = pasteOut[id]
    return `<div class="head"><h1>${esc(pl.name)} ${copyBtn(pl.name, 'Copy name')}</h1><div class="acts">${seg}${pl.party ? '' : `<a class="btn btn-outline-secondary" href="${esc(go('edit', pl.id))}">Edit</a>`}${gdc(n)}</div></div>
      ${pl.party ? partyHtml(pl, n, t) : ''}${stale.map((x) => `<div class="text-danger">Saved version: ${esc(x.text)}</div>`).join('')}${warns.map((w) => `<div class="${w.level === 'error' ? 'text-danger' : 'text-warning'}">${esc(w.text)}</div>`).join('')}
      ${foundHtml(t)}${view === 'changes' ? changesHtml(pl, id, list, base, diff) : fullList(pl, id, t)}
      ${foot(`<label class="mb-0" for="total">GDC total should be <b class="big">${U.fmtHMS(pl.totalTC)}</b></label><input type="text" class="form-control" id="total" data-total data-pl="${esc(pl.id)}" data-scr="${n}" autocomplete="off" placeholder="Paste the playlist, or type its total" title="In the GDC playlist editor highlight the whole playlist, times included, copy it, and press Ctrl+V anywhere on this page" value="${esc((t && t.val) || '')}">
        <span id="totalMsg" role="status" class="${out ? '' : t ? (t.ok ? 'text-success' : 'text-danger') : ''}">${out || (t ? esc(t.problems ? (t.problems.length === 1 ? '1 thing to fix' : t.problems.length + ' things to fix') : t.text) : '')}</span>${nextBtn(t && !t.ok ? 'btn-outline-secondary' : '', t && !t.ok ? 'Skip for now' : '')}`)}`
  }
  const partyHtml = (pl, n, t) => {
    const before = t && t.ok ? '' : partyFromBefore(pl)
    return `<p class="soft mb-2">A short backup to load if something goes wrong. No ads, and it doesn't go on the schedule.</p>
      ${before === 'same' ? '<p class="text-warning mb-2">This film also played last week, so it should still be on GDC. Paste it below to make sure.</p>' : before === 'other' ? '<p class="text-warning mb-2">Last week used another version of this film, so an old PARTY playlist has to be fixed or built again.</p>' : ''}
      ${partyIssues(pl, n).map((x) => `<p class="text-warning mb-2">${esc(x)}</p>`).join('')}`
  }
  // what a pasted playlist turned up, above the list
  const foundHtml = (t) =>
    t && t.problems ? `<div class="alert alert-danger py-2 mt-2"><b>Fix on GDC, then paste it again</b><ul class="mb-0 pl-4">${t.problems.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : t && t.notes && t.notes.length ? `<div class="soft sm mb-2">${t.notes.map(esc).join('. ')}</div>` : ''
  function fullList(pl, id, t) {
    const keys = clipKeys(pl)
    const done = keys.map((k) => ticked(id, k) || !!(t && t.ok))
    const cur = done.indexOf(false)
    return `<div class="lines">${pl.items
      .map((it, i) => {
        const gone = t && !t.ok ? (t.rows ? t.rows[i] : t.off < 0 && Math.abs(it.runtime + t.off) <= 2 && 'Probably missing') : ''
        return `<div class="ln clip ${gone ? 'gone' : done[i] ? 'done' : i === cur ? 'cur' : ''}">${gone ? mark('error') : t && t.ok ? mark('ok') : tick(id, keys[i], it.label)}<div class="n">${clipName(it)}</div><div class="c">${cplText(it)}</div><div class="q">${gone ? `<b>${esc(gone)}</b>` : cueTags(it)}</div><div class="len">${U.fmtHMS(it.runtime).replace(/^0:0?/, '')}</div></div>`
      })
      .join('')}</div>`
  }
  function changesHtml(pl, id, list, base, d) {
    const group = id + '#chg'
    const rows = []
    const key = (x) => `${base.id}|${x.op}|${x.item.cpl}`
    const taken = new Set()
    for (const x of d.steps) {
      if (taken.has(x)) continue
      // same kind of clip out and in is one swap
      const mate = x.op === 'remove' && d.steps.find((y) => y.op === 'add' && !taken.has(y) && y.item.label === x.item.label)
      if (mate) taken.add(mate)
      rows.push({ out: x.op === 'remove' ? x : null, put: mate || (x.op === 'remove' ? null : x), key: key(x) + (mate ? key(mate) : '') })
    }
    const first = base.same ? 'open|' + base.id : 'copy|' + base.id
    const all = d.steps.length || !base.same ? [first, ...rows.map((r) => r.key)] : []
    const cur = all.findIndex((k) => !ticked(group, k))
    const line = (i, k, label, html) => `<div class="ln chg ${ticked(group, k) ? 'done' : i === cur ? 'cur' : ''}">${tick(group, k, label)}<div class="n">${esc(label)}</div>${html}</div>`
    const put = (r) => {
      const x = r.put
      const where = r.out ? 'Put in the same spot' : x.op === 'cues' ? 'Fix its cues' : x.after ? `Put in after ${clipName(x.after)}` : 'Put in at the very top'
      const cues = x.item.cues.length ? cueTags(x.item) : x.op === 'cues' ? '<span class="soft sm">it should have none</span>' : ''
      return `<div><div class="sm text-success">${where}</div>${cplText(x.item)}<div>${cues}</div></div>`
    }
    return `<div class="from"><label for="base" class="mb-0">Start from</label><select id="base" class="custom-select" data-act="base" data-pl="${esc(pl.id)}">${list.map((b) => `<option value="${esc(b.id)}" ${b === base ? 'selected' : ''}>${esc(b.name)}, ${b.shared} clips the same</option>`).join('')}</select><span class="soft">${d.steps.length ? `${d.kept} of ${pl.items.length} clips stay` : 'Nothing is different'}</span></div>
      <div class="lines">${all.length ? line(0, first, base.same ? 'Open it on GDC' : 'Copy it and rename the copy', `<div></div><div>${base.same ? '' : copyable(pl.name, 'mono')}</div>`) : ''}
      ${rows.map((r, i) => line(i + 1, r.key, (r.put || r.out).item.label.replace(/^Trailer \d+: /, ''), `<div>${r.out ? `<div class="sm text-danger">Take out</div>${cplText(r.out.item)}` : ''}</div>${r.put ? put(r) : '<div></div>'}`)).join('')}</div>`
  }

  /* ---- what is on the GDC schedule, from the pasted list view */
  const bookedOn = (plan, n) => (Object.keys(state.booked[n] || {}).length ? PB.checkSchedule(plan, n, state.booked[n]) : null)
  function entryState(book, e) {
    const x = book && book.entries.get(e)
    return !x ? '' : x.bad.length ? 'error' : x.waiting.length ? '' : 'ok'
  }
  // 'Sat 12/26 to Wed 12/30, Fri 1/1'. A day without shows does not break a stretch when plan days are given.
  function daysText(days) {
    const out = []
    for (const d of days) {
      const last = out[out.length - 1]
      if (last && U.addDays(last[1], 1) === d) last[1] = d
      else out.push([d, d])
    }
    return out.map(([a, b]) => (a === b ? dayLabel(a) : `${dayLabel(a)} to ${dayLabel(b)}`)).join(', ')
  }
  function bookedHtml(book) {
    if (!book) return ''
    const li = (list) => `<ul class="mb-0 pl-4">${list.map((x) => `<li>${esc(x.text)} <span class="soft">(${daysText(x.days)})</span></li>`).join('')}</ul>`
    return `${book.problems.length ? `<div class="alert alert-danger py-2"><b>Fix on GDC, then paste it again</b>${li(book.problems)}</div>` : ''}${book.notes.length ? `<div class="alert alert-warning py-2"><b>Look at this</b>${li(book.notes)}</div>` : ''}
      ${book.checked.length ? `<p class="${book.problems.length ? 'soft' : 'text-success'} mb-2">${book.problems.length ? 'Read' : 'Verified'} ${daysText(book.checked)}.${book.waiting.length ? ` <span class="text-warning">Waiting on ${daysText(book.waiting)}.</span>` : ' That is the whole run.'}</p>` : ''}`
  }
  function schedulePaste(n, text) {
    const days = PB.readSchedule(text)
    bookMsg = ''
    const all = Object.keys(days).sort()
    const sum = (screen, got) => PB.checkSchedule(lastPlan, screen, got)
    if (!all.length || !all.some((d) => days[d].length)) bookMsg = '<span class="text-danger">No schedule found in that text. On GDC pick list, then highlight from a date down to the last show.</span>'
    else if (!sum(n, days).checked.length) bookMsg = `<span class="text-danger">That is ${daysText([all[0]])}${all.length > 1 ? ` to ${dayLabel(all[all.length - 1])}` : ''}, and this plan has no days in there.</span>`
    else if (sum(n, days).problems.length && !sum(3 - n, days).problems.length && lastPlan.schedule.some((e) => e.screen === 3 - n)) bookMsg = `<span class="text-danger">That is the schedule of ${scr(3 - n)}, not ${scr(n)}.</span>`
    if (bookMsg) return paint()
    // a new paste replaces the days it covers, the other month stays
    state.booked[n] = Object.assign({}, state.booked[n], days)
    keepQuiet()
  }
  function scheduleJob(plan, n, nextBtn) {
    const book = bookedOn(plan, n)
    const list = plan.schedule.filter((e) => e.screen === n)
    const isDone = (e) => ticked('sched#' + n, showKey(e)) || entryState(book, e) === 'ok'
    const cur = list.findIndex((e) => !isDone(e))
    const saved = savedState(plan)
    const rows = list
      .map((e, i) => {
        const st = entryState(book, e)
        const part = book && !st && book.entries.get(e)
        return `<div class="ln sched ${st === 'error' ? 'gone' : isDone(e) ? 'done' : i === cur ? 'cur' : ''}">${st ? mark(st) : tick('sched#' + n, showKey(e), `${e.pl.name} at ${e.startClock}`)}<div><span class="lab">Playlist</span>${copyable(e.pl.name)}</div><div><span class="lab">Start date</span><span class="nowrap">${DOW[U.dow(e.startDate)]} ${copyable(mdy(e.startDate))}</span></div><div class="time"><span class="lab">Start time</span>${copyable(e.startClock)}</div>
        <div><span class="lab">Repeat More</span>${e.extraDays ? `Every day, ${copyable(String(e.extraDays))} more<div class="soft sm">through ${dayLabel(e.endDate)}</div>` : 'No repeat'}</div><div class="sm soft"><span class="lab">For the</span>${U.fmt12(e.showtimeSec)} show, out ${U.fmt12(e.endSec)}${e.pl.draft ? '<div class="text-warning">Draft, waiting on SV ads</div>' : e.verify.ok ? '' : `<div class="text-danger">${esc(e.verify.msg)}</div>`}${part && part.waiting.length && book.checked.length ? `<div class="text-warning">Not checked: ${daysText(part.waiting)}</div>` : ''}</div></div>`
      })
      .join('')
    return `<div class="head"><h1>Enter ${list.length} start time${list.length > 1 ? 's' : ''}</h1><div class="acts"><button type="button" class="btn btn-outline-secondary" data-act="print">Print booth sheet</button>${gdc(n)}</div></div>
      <p class="soft">In GDC: Playback, Schedule, New. Use Repeat More with Everyday, and type the seconds exactly. Click anything to copy it.</p>
      ${bookedHtml(book)}
      <div class="lines"><div class="ln sched hd"><span></span><span>Playlist</span><span>Start date</span><span>Start time</span><span>Repeat More</span><span>For the</span></div>${rows}</div>
      ${calcCard()}
      ${foot(`<input type="text" class="form-control" id="booked" data-scr="${n}" autocomplete="off" aria-label="Paste the GDC schedule" placeholder="Paste the GDC schedule to check it" title="On GDC pick list, highlight from the first date down to the last show, copy, and press Ctrl+V anywhere on this page. When the run goes into the next month, paste that month after it."><span role="status">${bookMsg || `${mark(saved.level)} ${saved.text}${saved.level === 'ok' ? '' : ' <a href="#plan">Save it on Plan</a>'}`}</span>${nextBtn()}`)}`
  }

  /* ---- timeline: one row per screen. The darker start of a show is the preshow, the gap shows the turnaround */
  function timeline(rows, now) {
    const all = rows.flatMap((r) => r.shows)
    const from = Math.floor(Math.min(...all.map((s) => s.start)) / 1800) * 1800
    const to = Math.ceil(Math.max(...all.map((s) => s.end)) / 1800) * 1800
    const pc = (x) => ((x / (to - from)) * 100).toFixed(2) + '%'
    const pos = (a, b) => `left:${pc(a - from)};width:${pc(b - a)}`
    const hours = []
    for (let h = Math.ceil(from / 3600) * 3600; h < to; h += 3600) hours.push(`<span style="left:${pc(h - from)}">${U.fmt12(h).replace(':00', '')}</span>`)
    const row = (r) =>
      `<div class="tl-name">${scr(r.n)}</div><div class="tl-track">${r.shows
        .map((s, i) => {
          const prev = r.shows[i - 1]
          const gap = prev && s.start > prev.end ? `<div class="tl-gap tl-${s.status || 'ok'}" style="${pos(prev.end, s.start)}">${Math.round((s.start - prev.end) / 60)} min</div>` : ''
          return `${gap}<div class="tl-show ${now != null && now >= s.start && now < s.end ? 'on' : now != null && now >= s.end ? 'past' : ''}" style="${pos(s.start, s.end)}" title="${esc(s.title)}, playlist starts ${U.fmt12(s.start, true)}, ends ${U.fmt12(s.end, true)}"><i style="width:${(((s.feature - s.start) / (s.end - s.start)) * 100).toFixed(1)}%"></i><b>${esc(s.title)}</b><small>${U.fmt12(s.sec)} show, out ${U.fmt12(s.end)}</small></div>`
        })
        .join('')}</div>`
    const line = now != null && now > from && now < to ? `<div class="tl-now" style="left:${pc(now - from)}"></div>` : ''
    return `<div class="tl"><div></div><div class="tl-hours">${hours.join('')}</div>${rows.map(row).join('')}<div class="tl-over">${line}</div></div>`
  }

  /* ---- tonight */
  const clockSec = (c) => U.parseDur(c)
  // every show of the saved plans on one screen and day. Plans are newest first, so a newer one wins a showtime.
  function savedShows(n, day) {
    const out = []
    for (const p of livePlans) {
      if ((p.closed || []).includes(day)) continue
      for (const x of p.shows || []) {
        if (x.screen !== n || day < x.startDate || day > x.endDate || out.some((o) => o.showtime === x.showtime)) continue
        const pl = recent.find((q) => q.planId === p.id && q.name === x.playlist) || {}
        const start = clockSec(x.startClock)
        let end = clockSec(x.showEnd)
        if (end < start) end += 86400
        const sec = U.parseHM(x.showtime)
        out.push({ showtime: x.showtime, title: pl.title || x.playlist, start, end, sec, feature: sec + CFG.leadMin * 60 })
      }
    }
    return out.sort((a, b) => a.sec - b.sec)
  }
  const nowSec = () => {
    const d = new Date()
    return d.getHours() * 3600 + d.getMinutes() * 60
  }
  function nowPane(n) {
    const today = todayISO()
    const now = nowSec()
    const shows = savedShows(n, today)
    const cur = shows.find((s) => s.end > now)
    const playing = cur && now >= cur.start
    let next = playing ? shows[shows.indexOf(cur) + 1] : cur
    let day = today
    for (let i = 1; !next && i <= 14; i++) {
      day = U.addDays(today, i)
      next = savedShows(n, day)[0]
    }
    const shut = livePlans.some((p) => (p.closed || []).includes(today)) || state.closed.includes(today)
    const start = next && `<b>${day === today ? '' : dayLabel(day) + ' '}${U.fmt12(next.sec)}</b> ${esc(next.title)}, playlist starts ${U.fmt12(next.start)}`
    return `<section class="pane"><div class="d-flex justify-content-between"><h2>${scr(n)}</h2>${gdc(n, 'sm')}</div>
      <div class="now">${playing ? esc(cur.title) : shut ? 'Closed today' : 'Nothing on right now'}</div>
      ${playing ? `<div class="soft">${now < cur.feature ? `Preshow is on, feature at ${U.fmt12(cur.feature)}` : `Feature is on, out at ${U.fmt12(cur.end)}`}</div><div class="prog"><i style="width:${(((now - cur.start) / (cur.end - cur.start)) * 100).toFixed(1)}%"></i></div>` : ''}
      <div class="mt-2">${start ? `Next: ${start}` : '<span class="soft">No saved week has another show here in the next two weeks.</span>'}</div></section>`
  }
  const todo = (level, name, text, href) => `<li><a class="ln" href="${esc(href)}">${mark(level)}<span class="grow"><span>${name}</span><small>${text}</small></span></a></li>`
  function tonightPage(plan) {
    const today = todayISO()
    const pls = plan.playlists
    const rows = [1, 2].map((n) => ({ n, shows: savedShows(n, today) })).filter((r) => r.shows.length)
    const saved = savedState(plan)
    const steps = !pls.length
      ? [todo('', 'Pick the films', 'Nothing is planned for this week yet', '#plan')]
      : [
          todo('ok', 'Films picked', esc(plan.films.map((f) => f.title).join(', ')), '#plan'),
          todo(saved.level === 'ok' ? 'ok' : '', 'Save the week', saved.text, '#plan'),
          ...[1, 2].map((n) => {
            const jobs = jobsFor(plan, n)
            const open = jobs.filter((j) => !j.done)
            return todo(open.some((j) => j.level === 'error') ? 'error' : open.length ? '' : 'ok', `Set up ${scr(n)}`, open.length ? `${jobs.length - open.length} of ${jobs.length} done. Next: ${esc(open[0].name)}` : 'All done', '#cinema' + n)
          }),
        ]
    const where = (f) => {
      const pl = pls.find((p) => f.text.startsWith(p.name))
      return pl ? go('edit', pl.id) : '#plan'
    }
    const look = staleRows()
      .map((x) => todo('error', esc(x.name), esc(x.text), '#plan'))
      .concat(plan.flags.filter((f) => f.level !== 'info').map((f) => todo(f.level === 'error' ? 'error' : 'warn', esc(f.text), '', where(f))))
    if (/text-warning/.test(sheetAge())) look.unshift(`<li><div class="ln">${mark('warn')}<span class="grow">${sheetAge()}</span></div></li>`)
    return `<div class="page"><div class="panes">${nowPane(1)}${nowPane(2)}</div>
      ${rows.length ? `<section class="pane"><h2>${dayLabel(today)}</h2>${timeline(rows, nowSec())}<p class="soft sm mb-0 mt-2">From the week you saved, not from the projectors. The darker part is preshow.</p></section>` : ''}
      <div class="panes"><section class="pane"><h2>Getting ${esc(weekText())} ready</h2><ol class="todo">${steps.join('')}</ol></section>
      <section class="pane"><h2>Needs a look</h2>${look.length ? `<ul class="todo">${look.slice(0, 14).join('')}</ul>` : '<p class="text-success mb-0 mt-2">Nothing right now</p>'}</section></div></div>`
  }
  const weekText = () => {
    const a = state.films.map((f) => f.start).filter(Boolean).sort()[0]
    const b = state.films.map((f) => f.end).filter(Boolean).sort().slice(-1)[0]
    return a && b ? rangeLabel(a, b) : 'the week'
  }

  /* ---- plan */
  function planPage(plan) {
    return `<div class="side"><div class="det"><div class="head"><h1>${esc(weekText())}</h1></div>
      ${staleHtml()}${filmsCard()}${daysStrip()}${flagsHtml(plan)}
      ${plan.theater.length ? daysHtml(plan) : '<p class="soft mt-4">Pick a feature and the day shows up here.</p>'}
      ${rulesHtml()}${dataNotes()}${saveBar(plan)}</div>
      <aside><h2>Playlists you'll build</h2>${plan.playlists.map((pl) => planPlaylist(plan, pl)).join('') || '<p class="soft">None yet.</p>'}${plan.parties.length ? `<div class="plp"><b>Party playlists</b><div class="soft sm">A backup of every film, on both screens</div><div class="sm mt-1">${plan.parties.map((p) => esc(p.name)).join('<br>')}</div></div>` : ''}</aside></div>`
  }
  function planPlaylist(plan, pl) {
    const warns = pl.warnings.filter((w) => w.level !== 'info')
    const errs = warns.filter((w) => w.level === 'error').length
    const trailers = pl.trailers.map((t) => t.title).join(', ')
    const before = plan.playlists.find((p) => p !== pl && p.film === pl.film && p.start < pl.start && p.trailers.map((t) => t.key).join() === pl.trailers.map((t) => t.key).join())
    return `<div class="plp"><div class="d-flex justify-content-between align-items-start"><div><b>${esc(pl.name)}</b><div class="soft sm">${esc(rangeLabel(pl.start, pl.end))}, ${U.fmtHMS(pl.preshowSec).replace(/^0:/, '')} preshow</div></div><a class="btn btn-sm btn-outline-secondary" href="${esc(go('edit', pl.id))}">Edit</a></div>
      <div class="sm mt-1">${before ? `Same trailers as ${esc(before.name)}` : esc(trailers) || 'No trailers'}</div>${pl.edited ? '<div class="soft sm">Edited by hand</div>' : ''}
      ${errs ? `<div class="sm text-danger">${errs} thing${errs > 1 ? 's' : ''} to fix</div>` : warns.length ? `<div class="sm text-warning">${warns.length} thing${warns.length > 1 ? 's' : ''} to look at</div>` : ''}</div>`
  }
  function daysHtml(plan) {
    const swap = plan.theater.some((g) => g.shows.some((s) => s.swapped))
    const days = plan.theater
      .map((g) => {
        const by = (n) => g.shows.filter((s) => s.screen === n).sort((a, b) => a.start - b.start)
        const rows = [1, 2].map((n) => ({ n, shows: by(n).map((s) => ({ title: s.film.title, start: s.start, feature: s.featureStart, end: s.end, sec: s.showSec, status: s.status })) })).filter((r) => r.shows.length)
        const exact = [1, 2].flatMap(by).map((s) => `<tr><td>${scr(s.screen)}${s.swapped ? ' <span class="soft">swapped</span>' : ''}</td><td>${U.fmt12(s.showSec)}</td><td>${esc(s.film.title)}</td><td>${U.fmt12(s.start, true)}</td><td>${U.fmt12(s.end, true)}</td><td class="${s.status === 'ok' ? '' : s.status === 'tight' ? 'text-warning' : 'text-danger'}">${s.gapBefore == null ? '' : `${Math.round(s.gapBefore / 60)} min`}</td></tr>`).join('')
        return `<div class="mb-3">${plan.theater.length > 1 ? `<div class="mb-1"><b>${esc(rangeLabel(g.from, g.to))}</b></div>` : ''}${timeline(rows)}
          <details class="sm mt-2" data-id="exact"><summary>Exact times</summary><div class="table-responsive"><table class="table table-sm mb-0"><thead><tr><th>Screen</th><th>Showtime</th><th>Film</th><th>Preshow starts</th><th>Show ends</th><th>Turnaround before</th></tr></thead><tbody>${exact}</tbody></table></div></details></div>`
      })
      .join('')
    return `<h2 class="mt-4">What a day looks like</h2>${swap ? '<p class="soft sm mb-2">Some films swapped screens to leave more time between shows.</p>' : ''}${days}`
  }
  const rulesHtml = () => `<details class="sm mb-3" data-id="therules"><summary>The rules this uses</summary><p class="soft mt-2">
      Feature starts ${CFG.leadMin}:00 after the posted showtime. Preshow aims for ${CFG.preshowIdealMin} min (${CFG.preshowMinMin} minimum). Each Projector Flat, Scope or F-200 cue pauses the playlist ${CFG.pauseSec}s and is counted.
      Turnaround target is ${CFG.gapIdealMin} min, minimum ${CFG.gapHardMin}. Short on time cuts trailers first (keeps one), then the late SV ad, then the last trailer, and never touches a playlist you edited.
      SV weeks start Monday and restart at the first Monday of the calendar year. A film can run at most ${CFG.maxRunDays} days.</p></details>`

  /* ---- edit one playlist */
  let picked = '' // the trailer clicked on the edit page
  function editPage(plan, arg) {
    const pl = plan.playlists.find((p) => p.id === arg)
    if (!pl) return '<div class="empty"><h1>That playlist is not in the plan anymore</h1><a class="btn btn-primary" href="#plan">Go to Plan</a></div>'
    const at = `data-film="${pl.film.id}" data-pl="${esc(pl.id)}"`
    const cur = pl.items.find((it) => it.kind === 'trailer' && it.trailerKey === picked)
    const order = pl.trailers.map((t) => t.key)
    const elig = PB.eligibleTrailers(ctx, pl.film)
      .filter((t) => !order.includes(t.key))
      .sort((a, b) => (a.releaseDate && a.releaseDate >= pl.start ? 0 : 1) - (b.releaseDate && b.releaseDate >= pl.start ? 0 : 1) || (a.releaseDate || '9').localeCompare(b.releaseDate || '9'))
    const rows = pl.items
      .map((it) => {
        const tr = it.kind === 'trailer'
        const name = `${clipName(it)}${it.note ? ` <span class="soft sm">${esc(it.note)}</span>` : ''}`
        return `<div class="ln edit ${tr && it.trailerKey === picked ? 'cur' : ''}" ${tr ? `draggable="true" data-drag="${esc(it.trailerKey)}" ${at}` : ''}><span class="grip" ${tr ? 'title="Drag to reorder"' : ''}>${tr ? '\u22ee\u22ee' : ''}</span>${tr ? `<button type="button" class="n" data-act="pick" data-key="${esc(it.trailerKey)}" aria-pressed="${it.trailerKey === picked}">${name}</button>` : `<div class="n">${name}</div>`}<div class="q">${cueTags(it)}</div><div class="len">${U.fmtHMS(it.runtime).replace(/^0:0?/, '')}</div>
          ${it.kind === 'feature' ? '<span></span>' : `<button type="button" class="plain" data-act="dropclip" ${at} data-slot="${it.slot}" data-key="${esc(it.trailerKey || it.extraId || '')}" aria-label="Take out ${esc(it.label)}">Take out</button>`}</div>`
      })
      .join('')
    const option = (t) => `<div class="ln"><div class="grow"><div>${esc(t.title)}</div><div class="soft sm">${esc(t.rating || 'NR')}${t.releaseDate ? `, ${t.releaseDate >= pl.start ? 'opens' : 'opened'} ${U.fmtShortDate(t.releaseDate)}` : ''}</div></div><button type="button" class="btn btn-sm btn-outline-secondary" data-act="${cur ? 'swap' : 'addtrailer'}" ${at} data-key="${esc(cur ? cur.trailerKey : '')}" data-to="${esc(t.key)}" aria-label="${cur ? 'Swap in' : 'Add'} ${esc(t.title)}">${cur ? 'Swap' : 'Add'}</button></div>`
    const spot = cur ? order.indexOf(cur.trailerKey) : -1
    const move = (d, text) => `<button type="button" class="btn btn-outline-secondary" data-act="move" ${at} data-key="${esc(cur.trailerKey)}" data-d="${d}" ${order[spot + d] ? '' : 'disabled'}>${text}</button>`
    const show = plan.schedule.find((e) => e.pl === pl)
    const warns = pl.warnings.filter((w) => w.level !== 'info' && w.kind !== 'keys')
    const bad = warns.find((w) => w.level === 'error')
    return `<div class="side"><div class="det"><a href="#plan" class="sm">Back to Plan</a><div class="head"><h1>${esc(pl.name)}</h1><div class="acts">${[...pl.screenList].map((n) => `<a class="btn btn-outline-secondary" href="${esc(go('cinema' + n, pl.id))}">Build on ${scr(n)}</a>`).join('')}</div></div>
      ${trailerBanner(pl)}${warns.map((w) => `<div class="${w.level === 'error' ? 'text-danger' : 'text-warning'}">${esc(w.text)}</div>`).join('')}
      ${pl.shortOnTime && !pl.trimmed && pl.edited ? `<div class="text-warning">Short on time, but this one is edited by hand so nothing was cut. <a href="#" data-act="trimnow" ${at}>Cut it down for me</a></div>` : ''}
      <div class="lines mt-2">${rows}</div>
      ${pl.removed.length ? `<p class="mt-3">Taken out: ${pl.removed.map((x) => `${esc(x.label)}${x.auto ? ' <span class="soft">(short on time)</span>' : ''} <a href="#" data-act="putback" ${at} data-slot="${x.slot}">put back</a>`).join(', ')}</p>` : ''}
      ${foot(`${mark(bad ? 'error' : pl.draft || warns.length ? 'warn' : 'ok')}<span>Preshow ${U.fmtHMS(pl.preshowSec).replace(/^0:/, '')}, total ${U.fmtHMS(pl.totalTC)}.${show ? ` The ${U.fmt12(show.showtimeSec)} show starts its playlist at <b>${U.fmt12(show.startSec == null ? clockSec(show.startClock) : show.startSec, true)}</b>.` : ''}</span><a class="btn btn-primary next" href="#plan">Done</a>`)}</div>
      <aside>${cur ? `<h2>${clipName(cur)}</h2><p class="soft sm">${esc(cur.note)}</p><div class="acts">${move(-1, 'Move up')}${move(1, 'Move down')}</div><h2 class="mt-4">Swap it for</h2>` : '<h2>Add a trailer</h2><p class="soft sm mb-1">Or click a trailer in the list to swap or move it.</p>'}
        <div class="lines pick">${elig.map(option).join('') || '<p class="soft sm mt-2">No other trailer fits this rating.</p>'}</div>
        ${cur ? '<button type="button" class="plain mt-2" data-act="pick" data-key="">Add a trailer instead</button>' : ''}
        <h2 class="mt-4">Add another clip</h2><div class="addclip"><input class="form-control" data-x="cpl" list="cplList" aria-label="CPL name" placeholder="CPL name from GDC"><div class="d-flex mt-2"><input class="form-control mr-2" data-x="len" style="width:84px" aria-label="Length" placeholder="0:42"><select class="custom-select mr-2" data-x="where" aria-label="Where">${Object.keys(PB.EXTRA_SPOTS).map((k) => `<option value="${k}" ${k === 'after_feature' ? 'selected' : ''}>${PB.EXTRA_SPOTS[k]}</option>`).join('')}</select><button type="button" class="btn btn-outline-secondary" data-act="addclip" ${at}>Add</button></div><div class="text-danger sm" data-x="err" role="alert"></div></div>
        <p class="soft sm mt-3">Trailers and clips you take out only change this SV week. A clip you add goes on every playlist of this film in this run. Use the same format as what plays around it.</p>
        <datalist id="cplList">${knownClips().map((c) => `<option value="${esc(c.cpl)}">`).join('')}</datalist></aside></div>`
  }

  // is what is on the screen the same as what was saved?
  function savedState(plan) {
    const match = (pl) => recent.find((p) => p.name === pl.name && p.start === pl.start && p.end === pl.end)
    const found = plan.playlists.map(match)
    if (!found.some(Boolean)) return { level: 'warn', text: 'Not saved yet' }
    const same = plan.playlists.every((pl, i) => found[i] && found[i].items.map((x) => x.cpl).join('|') === pl.items.map((x) => x.cpl).join('|'))
    const id = Math.max(...found.filter(Boolean).map((p) => p.planId))
    return same ? { level: 'ok', text: `Saved as #${id}` } : { level: 'warn', text: `Changed since you saved #${id}` }
  }

  // saved plans whose days overlap this one, a new save takes over from them
  function overlapping(plan) {
    const a = plan.playlists.map((p) => p.start).sort()[0]
    const b = plan.playlists.map((p) => p.end).sort().slice(-1)[0]
    return livePlans.filter((p) => p.start <= b && p.end >= a)
  }

  function saveBar(plan) {
    if (!plan.playlists.length) return ''
    const can = meta.canSave
    const old = overlapping(plan)
    const now = savedState(plan)
    return foot(`<span id="saveMsg" role="status">${saveMsg || `${mark(now.level)} ${now.text}`}</span>
      <input class="form-control" id="noteBox" aria-label="Note" placeholder="Note (optional)" value="${esc(noteText)}">
      ${old.length ? `<label class="mb-0 sm"><input type="checkbox" id="replaceBox" checked> replaces ${old.map((p) => '#' + p.id).join(', ')}</label>` : ''}
      <button type="button" class="btn btn-primary next" data-act="save" ${can ? '' : 'disabled title="Saving is off while using sample data"'}>Save week</button>`)
  }

  function planLabel(plan) {
    const titles = plan.films.map((f) => f.title).join(' + ')
    const a = plan.films.map((f) => f.start).sort()[0]
    const b = plan.films.map((f) => f.end).sort().slice(-1)[0]
    const svw = plan.playlists.length ? 'SVW' + String(plan.playlists[0].svw).padStart(2, '0') : ''
    return `${svw} · ${titles} · ${U.fmtShortDate(a)}–${U.fmtShortDate(b)}`
  }

  async function savePlan() {
    if (!lastPlan || !lastPlan.playlists.length) return
    if (lastPlan.flags.some((f) => f.level === 'error') && !confirm('This plan has errors. Save it anyway?')) return
    const box = document.getElementById('replaceBox')
    const replaces = box && box.checked ? overlapping(lastPlan).map((p) => p.id) : []
    const msg = document.getElementById('saveMsg')
    if (msg) msg.textContent = 'Saving…'
    try {
      const r = await fetch('data/plans', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: planLabel(lastPlan), note: noteText, input: state, plan: PB.summarize(lastPlan), fetchedAt: meta.fetchedAt, replaces }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status)
      saveMsg = `${mark('ok')} Saved as #${j.id}`
      noteText = ''
      await loadRecent()
    } catch (e) {
      saveMsg = `<span class="text-danger">Not saved. ${esc(e.message)}</span>`
    }
    render()
  }

  /* ---- 1. films */
  function filmsCard() {
    const opts = (sel) =>
      `<option value="">Pick a feature…</option>` +
      ctx.features
        .map((f) => `<option value="${esc(f.key)}" ${f.key === sel ? 'selected' : ''}>${esc(f.title)} (${esc(f.rating || 'NR')} · ${f.framing === 'F200' ? 'F-200' : f.framing.toLowerCase()})</option>`)
        .join('')
    const rows = state.films
      .map((f) => {
        const feat = ctx.features.find((x) => x.key === f.featureKey)
        const slotBtns = state.slots
          .map((s) => {
            const on = f.slots.includes(s.id)
            return `<button type="button" class="slot" data-act="slot" data-film="${f.id}" data-slot="${s.id}" aria-pressed="${on}">${U.fmt12(U.parseHM(s.time)).replace(' PM', '')}</button>`
          })
          .join('')
        const ratingSel = ['', 'G', 'PG', 'PG-13', 'R'].map((r) => `<option value="${r}" ${f.ratingOverride === r ? 'selected' : ''}>${r || 'rating: auto'}</option>`).join('')
        const quick = [['tue', 'Tue'], ['thu', 'Thu'], ['sun', 'Sun'], ['7', '7 days']].map(([q, t]) => `<a href="#" data-act="endq" data-q="${q}" data-film="${f.id}">${t}</a>`).join(' ')
        return `<div class="film">
          <div><select class="custom-select" data-act="feature" data-film="${f.id}" aria-label="Film">${opts(f.featureKey)}</select>
            ${feat ? `<div class="soft sm mt-1">${U.fmtHMS(feat.runtime || 0)} long${feat.openDate ? ', opens ' + U.fmtShortDate(feat.openDate) : ''} <details class="d-inline-block ml-2" ${f.ratingOverride || U.rank(feat.rating) === -1 ? 'open' : ''}><summary>Wrong rating?</summary><select class="custom-select custom-select-sm mt-1" data-act="rating" data-film="${f.id}" aria-label="Rating">${ratingSel}</select></details></div>` : ''}
            ${f.exclude.length ? `<div class="soft sm">Skipping trailers: ${f.exclude.map((k) => esc((ctx.trailers.find((t) => t.key === k) || {}).title || k)).join(', ')} <a href="#" data-act="unexclude" data-film="${f.id}">undo</a></div>` : ''}</div>
          <div class="slots" role="group" aria-label="Showtimes">${slotBtns}</div>
          <div class="dates"><div class="d-flex align-items-center"><input type="date" class="form-control" value="${f.start}" data-act="start" data-film="${f.id}" aria-label="First day"><span class="mx-2">to</span><input type="date" class="form-control" value="${f.end}" ${f.start ? `min="${f.start}" max="${U.addDays(f.start, CFG.maxRunDays - 1)}"` : ''} data-act="end" data-film="${f.id}" aria-label="Last day"></div><div class="soft sm mt-1 quick">End on ${quick}</div></div>
          ${state.films.length > 1 ? `<button type="button" class="plain" data-act="remove" data-film="${f.id}" aria-label="Remove this film">Remove</button>` : '<span></span>'}
        </div>`
      })
      .join('')
    const times = state.slots
      .map((s) => `<label class="mr-3 mb-0 nowrap">${scr(s.screen)} <input type="time" value="${s.time}" data-act="slottime" data-slot="${s.id}" class="form-control d-inline-block" style="width:130px"></label>`)
      .join('')
    return `<div class="films">${rows}</div>
      <div class="d-flex flex-wrap align-items-center mt-3"><button type="button" class="btn btn-outline-secondary mr-4" data-act="addfilm">Add film</button>
        <details class="sm" data-id="times"><summary>Change the showtimes themselves</summary><div class="mt-2">${times}</div></details>
        ${state.slotsTouched ? '<a href="#" class="ml-3 sm" data-act="resetslots">Reset which film plays when</a>' : ''}</div>`
  }

  function daysStrip() {
    const a = state.films.map((f) => f.start).filter(Boolean).sort()[0]
    const b = state.films.map((f) => f.end).filter(Boolean).sort().slice(-1)[0]
    if (!a || !b || U.daysBetween(a, b) > 20) return ''
    const btn = (d) => {
      const shut = state.closed.includes(d)
      return `<button type="button" class="btn ${shut ? 'btn-danger' : 'btn-outline-secondary'}" aria-pressed="${shut}" data-act="closeday" data-day="${d}" title="${shut ? 'Closed. Click to open' : 'Open. Click if the theatre is closed'}">${dayLabel(d)}${shut ? ' closed' : ''}</button>`
    }
    return `<h2 class="mt-4">Closed days</h2><p class="soft sm mb-2">Click a day the theatre is closed.</p><div class="days">${U.dateRange(a, b).map(btn).join('')}</div>`
  }

  function trailerBanner(pl) {
    const ws = weekSource(filmOf(pl.film.id), pl.week)
    const link = (act, text) => `<a href="#" data-act="${act}" data-film="${pl.film.id}" data-pl="${esc(pl.id)}">${text}</a>`
    const line = (html) => `<p class="soft sm mb-1">${html}</p>`
    if (ws.source === 'history') return line(`Same SV week as saved #${ws.from.planId}, so it keeps those trailers and you can reuse that playlist. ${link('freshtrailers', 'Pick fresh ones instead')}`)
    if (ws.source === 'custom') return line(`Edited by hand, so nothing gets swapped or refilled for you. ${link('resetweek', 'Undo my edits')}`)
    if (ws.from) return line(`Fresh automatic picks. ${link('resetweek', `Reuse the trailers from saved #${ws.from.planId}`)}`)
    return ''
  }

  /* ---- manual calculator */
  function calcResult() {
    const c = state.calc
    const showSec = U.parseHM(c.showtime)
    const feat = ctx.features.find((x) => x.key === c.featureKey)
    const tc = (parseInt(c.min, 10) || 0) * 60 + (parseInt(c.sec, 10) || 0)
    if (showSec == null) return '<div class="soft sm">Enter the posted showtime.</div>'
    if (c.min === '' && c.sec === '') return '<div class="soft sm">Enter how far into the playlist the feature starts (minutes and seconds).</div>'
    const pauses = c.pauses === '' ? (feat ? PB.pausesFor(feat.framing) : 0) : parseInt(c.pauses, 10)
    const m = PB.manualTimes(CFG, { showSec, featureTC: tc, pauses, runtime: feat ? feat.runtime : null, ffec: feat ? feat.ffec : null, afterSec: U.parseDur(c.after) || 0 })
    const row = (label, val, big) => `<tr><td>${label}</td><td class="mono nowrap ${big ? 'big-time' : ''}">${val == null ? '<span class="soft">pick the feature CPL</span>' : copyable(U.fmtClock(val))}</td></tr>`
    const short = m.preshowSec < CFG.preshowMinMin * 60 ? `<div class="small text-warning mt-1">Preshow is ${U.fmtHMS(m.preshowSec)}, shorter than your ${CFG.preshowMinMin} min minimum.</div>` : ''
    return `<table class="table table-sm table-bordered mb-1" style="max-width:420px"><tbody>
      ${row('Schedule it at', m.startSec, true)}
      ${row('Feature starts', m.featureStartSec)}
      ${row('Feature ends', m.featureEndSec)}
      ${row('Show ends (after the 5s black)', m.endSec)}
      ${m.creditsSec == null ? '' : row('Credits cue lands at', m.creditsSec)}
      </tbody></table>
      <div class="sm soft">Preshow ${U.fmtHMS(m.preshowSec)} (${U.fmtHMS(tc)} of clips${pauses ? ` + ${pauses} reframe pause${pauses > 1 ? 's' : ''} of ${CFG.pauseSec}s` : ''}).${feat ? '' : ' Pick the feature CPL for the end times.'}</div>${short}`
  }
  function calcCard() {
    const c = state.calc
    const feats = ctx.features
      .map((f) => `<option value="${esc(f.key)}" ${f.key === c.featureKey ? 'selected' : ''}>${esc(f.title)} (${esc(f.rating || 'NR')} · ${f.framing === 'F200' ? 'F-200' : f.framing.toLowerCase()})</option>`)
      .join('')
    const pauseOpt = (v, t) => `<option value="${v}" ${String(c.pauses) === v ? 'selected' : ''}>${t}</option>`
    return `<details class="card my-4" data-id="calc"><summary class="card-header py-2">Work out a start time by hand</summary>
      <div class="card-body">
        <div class="form-row align-items-end">
          <div class="col-auto mb-2"><label class="small mb-0">Posted showtime</label><input type="time" class="form-control form-control-sm" style="width:120px" value="${esc(c.showtime)}" data-calc="showtime"></div>
          <div class="col-auto mb-2"><label class="small mb-0">Feature starts at (into the playlist)</label>
            <div class="input-group input-group-sm"><input type="number" min="0" max="120" class="form-control" style="width:70px" placeholder="min" value="${esc(c.min)}" data-calc="min"><div class="input-group-append"><span class="input-group-text">min</span></div>
            <input type="number" min="0" max="59" class="form-control" style="width:70px" placeholder="sec" value="${esc(c.sec)}" data-calc="sec"><div class="input-group-append"><span class="input-group-text">sec</span></div></div></div>
          <div class="col-md-4 mb-2"><label class="small mb-0">Feature CPL</label><select class="custom-select custom-select-sm" data-calc="featureKey"><option value="">Pick the feature…</option>${feats}</select></div>
          <div class="col-auto mb-2"><label class="small mb-0">Reframe pauses before it</label><select class="custom-select custom-select-sm" data-calc="pauses">${pauseOpt('', 'from the CPL')}${pauseOpt('0', '0 (scope)')}${pauseOpt('1', '1 (flat)')}${pauseOpt('2', '2 (F-200)')}</select></div>
          <div class="col-auto mb-2"><label class="small mb-0">Extra after the feature</label><input class="form-control form-control-sm" style="width:110px" placeholder="0:42" value="${esc(c.after)}" data-calc="after"></div>
        </div>
        <div id="calcOut">${calcResult()}</div>
      </div></details>`
  }

  /* ---- saved playlists that no longer match the sheet */
  function staleRows() {
    const today = todayISO()
    return recent.flatMap((p) => PB.savedProblems(ctx, CFG, p, [], p.closed, today).map((text) => ({ name: p.name, planId: p.planId, text })))
  }
  function staleHtml() {
    const rows = staleRows()
    return rows.length ? `<div class="alert alert-danger py-2"><b>Saved playlists that need a look</b><ul class="mb-0 pl-3">${rows.slice(0, 12).map((x) => `<li><b>${esc(x.name)}</b> (#${x.planId}): ${esc(x.text)}</li>`).join('')}</ul></div>` : ''
  }

  /* ---- flags */
  function flagsHtml(plan) {
    const f = plan.flags.filter((x) => x.level !== 'info')
    if (!f.length) return plan.playlists.length ? `<p class="mt-4 mb-0">${mark('ok')} Every feature starts ${CFG.leadMin}:00 after its showtime.</p>` : ''
    const errs = f.filter((x) => x.level === 'error')
    const warns = f.filter((x) => x.level === 'warn')
    return (
      (errs.length ? `<div class="alert alert-danger mt-4 py-2"><b>Fix these</b><ul class="mb-0 pl-3">${errs.map((x) => `<li>${esc(x.text)}</li>`).join('')}</ul></div>` : '') +
      (warns.length ? `<div class="alert alert-warning mt-4 py-2"><b>Look at these</b><ul class="mb-0 pl-3">${warns.map((x) => `<li>${esc(x.text)}</li>`).join('')}</ul></div>` : '')
    )
  }

  /* ---- playlists: checks and comparing */
  // every ad and trailer CPL on the sheet, so a known clip fills in its own length
  function knownClips() {
    const out = ctx.ads.map((a) => ({ cpl: a.cpl, runtime: a.runtime }))
    ctx.trailers.forEach((t) => [t.scope, t.flat].forEach((v) => v && out.push(v)))
    return out.filter((c, i) => out.findIndex((x) => x.cpl === c.cpl) === i)
  }
  /* ---- checks that belong to the exact content of a playlist */
  const signature = (pl) => pl.items.map((i) => i.cpl + ':' + Math.round(i.runtime)).join('|')
  const checkKey = (pl, n) => `${pl.name}#${n}`
  function doubleChecked(pl, n) {
    const t = state.totals[checkKey(pl, n)]
    return t && t.sig === signature(pl) ? t : null
  }
  // the key as it is on the projector itself, from the pasted KDM page
  function installedKey(pl, n) {
    const k = state.keyText[n]
    if (!k) return { level: 'warn', text: `${scr(n)}: not checked on the projector` }
    const spans = PB.keyInPaste(k.text, pl.film.feature.cpl, ctx.features.map((f) => f.cpl).concat(ctx.kdms.map((x) => x.cpl)))
    const when = `pasted ${new Date(k.at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
    if (!spans.length) return { level: 'error', text: `${scr(n)}: key is NOT on the projector (${when})` }
    const shows = lastPlan.schedule.filter((e) => e.pl === pl && e.screen === n)
    const at = (day, sec) => `${sec >= 86400 ? U.addDays(day, 1) : day} ${U.fmtClock(sec).slice(0, 5)}`
    const from = shows.map((e) => at(e.startDate, e.featureStartSec)).sort()[0]
    const to = shows.map((e) => at(e.endDate, Math.ceil(e.featureEndSec))).sort().slice(-1)[0]
    if (spans.some((x) => x.from && x.from <= from && x.to >= to)) return { level: 'ok', text: `${scr(n)}: on the projector, covers the whole run (${when})` }
    if (spans.every((x) => !x.from)) return { level: 'warn', text: `${scr(n)}: on the projector, but no dates could be read from the paste` }
    return { level: 'error', text: `${scr(n)}: key on the projector does not cover ${from} to ${to}` }
  }
  /* ---- what changed: how to get this playlist out of one that already exists */
  function bases(plan, pl) {
    const list = plan.playlists.filter((p) => p !== pl && p.start < pl.start).map((p) => ({ id: 'plan:' + p.id, name: p.name + ' (this week)', start: p.start, title: p.title, end: p.end, items: p.items }))
    const seen = new Set()
    for (const p of recent) {
      if (!p.items || !p.items.length || seen.has(p.name)) continue
      seen.add(p.name)
      list.push({ id: `saved:${p.planId}:${p.name}`, same: p.name === pl.name, name: `${p.name} (saved #${p.planId})`, start: p.start, title: p.title, end: p.end, items: p.items })
    }
    const mine = new Set(pl.items.map((i) => i.cpl))
    list.forEach((b) => (b.shared = b.items.filter((i) => mine.has(i.cpl)).length))
    // this same playlist as you saved it: first when you changed it since (edit it in place), last when nothing changed
    const own = (b) => (!b.same ? 0 : PB.diffPlaylists(b.items, pl.items).steps.length ? 1 : -1)
    return list.sort((a, b) => own(b) - own(a) || (a.start > pl.start) - (b.start > pl.start) || b.shared - a.shared || b.end.localeCompare(a.end)).slice(0, 12)
  }
  // Paper copy for the booth: the schedule first, then every playlist top to bottom. Only shows up when printing.
  function printSheet() {
    const plan = lastPlan
    const sched = [1, 2]
      .map((n) => {
        const es = plan.schedule.filter((e) => e.screen === n)
        return es.length
          ? `<h3>${scr(n)}</h3><table><tr><th>Playlist</th><th>First day</th><th>Start time</th><th>Repeat</th><th>Showtime</th><th>Feature</th><th>Show ends</th></tr>${es
              .map((e) => `<tr><td>${esc(e.pl.name)}${e.pl.draft ? ' (DRAFT)' : ''}</td><td>${dayLabel(e.startDate)}</td><td><b>${e.startClock}</b></td><td>${e.extraDays ? `${e.extraDays} (thru ${dayLabel(e.endDate)})` : 'no'}</td><td>${U.fmt12(e.showtimeSec)}</td><td>${U.fmtClock(e.featureStartSec)}</td><td>${U.fmtClock(e.endSec)}</td></tr>`)
              .join('')}</table>`
          : ''
      })
      .join('')
    const lists = plan.playlists
      .map(
        (pl) => `<section><h3>${esc(pl.name)}${pl.draft ? ' (DRAFT)' : ''} <small>${pl.screenList.map(scr).join(' + ')} · ${esc(rangeLabel(pl.start, pl.end))} · total <b>${U.fmtHMS(pl.totalTC)}</b></small></h3>
        <table><tr><th></th><th>#</th><th>Clip</th><th>CPL</th><th>Length</th><th>Cues</th></tr>${pl.items
          .map((it, i) => `<tr><td class="tick"></td><td>${i + 1}</td><td>${esc(it.label)}</td><td class="c">${it.flight ? 'GEN or GPG' : esc(it.cpl)}</td><td>${U.fmtHMS(it.runtime)}</td><td>${it.cues.map((c) => esc(c.label) + (c.at ? ' @ ' + U.fmtTC(c.at) : '')).join(', ')}</td></tr>`)
          .join('')}</table></section>`
      )
      .join('')
    const closed = plan.closed.filter((d) => plan.films.some((f) => f.start <= d && d <= f.end))
    document.getElementById('printSheet').innerHTML = `<h2>${esc(planLabel(plan))}</h2>${closed.length ? `<p>Closed: ${closed.map(dayLabel).join(', ')}</p>` : ''}${sched}${lists}`
    window.print()
  }

  /* ---- 5. ingest and keys */
  // Runs on the GDC page when you click the bookmark. It only hides folder names on your screen: it never clicks, loads or
  // sends anything, so the delivery server sees nothing different. Click it again to turn it off.
  function gdcFilter() {
    const W = window
    if (W.__pbOff) return W.__pbOff()
    const raw = prompt('Paste the list from the playlist builder (Copy list)')
    if (!raw) return
    const want = raw.split(/[\s,]+/).filter((x) => x.length > 5).map((x) => x.toLowerCase())
    const own = (e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim()
    const same = (a, b) => a === b || (a.length > 11 && b.startsWith(a)) || (b.length > 11 && a.startsWith(b))
    const box = document.createElement('div')
    box.style.cssText = 'position:fixed;top:8px;right:8px;z-index:99999;background:#14532d;color:#fff;padding:8px 12px;border-radius:6px;font:13px sans-serif;max-width:380px'
    document.body.appendChild(box)
    const hidden = new Set()
    let busy = false
    const run = () => {
      if (busy) return
      busy = true
      const all = [...document.querySelectorAll('body *')].filter((e) => e !== box && own(e))
      const root = all.find((e) => /\[\s*ROOT\s*\]/.test(own(e)))
      let tree = root
      while (tree && tree.parentElement && tree.parentElement !== document.body && !/_(TLR|TSR|TRL|FTR|ADV)/i.test(tree.textContent)) tree = tree.parentElement
      const got = new Set()
      if (tree)
        all.filter((e) => tree.contains(e) && !e.closest('table') && /^[^\s]+_[^\s]+_/.test(own(e))).forEach((e) => {
          const name = own(e).replace(/(\.\.\.|\u2026)$/, '').toLowerCase()
          const hit = want.filter((w) => same(name, w))
          let row = e
          while (row.parentElement && row.parentElement !== tree && row.parentElement.textContent.trim() === e.textContent.trim()) row = row.parentElement
          hit.forEach((h) => got.add(h))
          if (hit.length) {
            if (hidden.delete(row)) row.style.removeProperty('display')
          } else if (!hidden.has(row)) {
            row.style.setProperty('display', 'none', 'important')
            hidden.add(row)
          }
        })
      const miss = want.filter((w) => !got.has(w))
      const text = tree ? 'Showing ' + got.size + ' of ' + want.length + ' folders.' + (miss.length ? ' Not seen (open the trailer folder first): ' + miss.join(', ') : '') : 'Open the QNAP source first, then click the bookmark again.'
      if (box.textContent !== text) box.textContent = text
      setTimeout(() => (busy = false), 0)
    }
    const eye = new MutationObserver((m) => m.some((x) => x.target !== box && !box.contains(x.target)) && run())
    W.__pbOff = () => {
      eye.disconnect()
      hidden.forEach((r) => r.style.removeProperty('display'))
      box.remove()
      delete W.__pbOff
    }
    run()
    eye.observe(document.body, { childList: true, subtree: true })
  }

  function dataNotes() {
    if (!ctx.warnings.length) return ''
    return `<details class="sm soft mb-3"><summary>${ctx.warnings.length} note(s) about the sheet data</summary><ul class="mb-0">${ctx.warnings.slice(0, 80).map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>`
  }

  /* -------------------------------------------------------------- events */
  function restoreOpen() {
    document.querySelectorAll('details[data-id]').forEach((d) => {
      if (openPlaylists.has(d.dataset.id)) d.open = true
      d.addEventListener('toggle', () => (d.open ? openPlaylists.add(d.dataset.id) : openPlaylists.delete(d.dataset.id)))
    })
  }
  const filmOf = (id) => state.films.find((f) => f.id === id)
  const playlistKeys = (plId) => {
    const pl = lastPlan && lastPlan.playlists.find((p) => p.id === plId)
    return pl ? pl.trailers.map((t) => t.key) : []
  }
  const playlistOf = (id) => lastPlan.playlists.concat(lastPlan.parties).find((p) => p.id === id)
  // Any edit locks that SV week in exactly as it looks right now, so nothing gets refilled or cut behind your back.
  // An empty list stays empty.
  function lockWeek(f, plId, keys) {
    const pl = playlistOf(plId)
    f.weeks[pl.week] = { mode: 'custom', trailerKeys: keys || playlistKeys(plId), removed: [...new Set(weekSource(f, pl.week).removed.concat(pl.removed.map((x) => x.slot)))], forceTrim: false }
    return f.weeks[pl.week]
  }
  // for a change that hits every playlist of the film
  function lockAll(f) {
    const seen = new Set()
    for (const pl of lastPlan.playlists) {
      if (pl.film.id !== f.id || seen.has(pl.week)) continue
      seen.add(pl.week)
      lockWeek(f, pl.id)
    }
  }
  function addClip(f, el) {
    const box = el.closest('.addclip')
    const get = (k) => box.querySelector(`[data-x="${k}"]`)
    const name = get('cpl').value.trim()
    const known = knownClips().find((c) => c.cpl === name)
    const typed = get('len').value.trim()
    const runtime = typed ? U.parseDur(typed) : known ? known.runtime : null
    if (!name || !(runtime > 0)) {
      get('err').textContent = name ? 'Needs a length, like 0:42 or 42 (seconds).' : 'Needs a name.'
      return false
    }
    const where = get('where').value
    // a clip before the feature changes the preshow, so lock the trailers first or the automatic pick would drop one to make room
    if (where !== 'after_feature') lockAll(f)
    f.extras = extrasOf(f).concat({ id: 'x' + idSeq++, label: 'Added clip', cpl: name, runtime, where })
    return true
  }

  document.addEventListener('click', (ev) => {
    const copyEl = ev.target.closest('[data-copy]')
    if (copyEl) {
      ev.preventDefault()
      ev.stopPropagation()
      copyText(copyEl.dataset.copy)
      copyEl.classList.add('copied')
      setTimeout(() => copyEl.classList.remove('copied'), 700)
      return
    }
    const el = ev.target.closest('[data-act]')
    if (!el) return
    const act = el.dataset.act
    if (['feature', 'start', 'end', 'rating', 'slottime', 'base', 'job'].includes(act)) return // handled on change
    ev.preventDefault()
    if (act === 'save') return savePlan()
    if (act === 'print') return printSheet()
    if (act === 'bookmark') return alert('Drag this button to your bookmarks bar. It is meant to be clicked on the GDC page.')
    if (act === 'draftmine' || act === 'drafttheirs')
      return getDraft().then((d) => {
        draftNote = ''
        if (act === 'draftmine') draftRev = d.rev
        else useDraft(d)
        render()
      })
    if (act === 'pick') {
      picked = picked === el.dataset.key ? '' : el.dataset.key
      return paint()
    }
    if (act === 'tick') {
      const { group, key } = el.dataset
      const list = state.ticks[group] || []
      state.ticks[group] = list.includes(key) ? list.filter((k) => k !== key) : list.concat(key)
      return keepQuiet()
    }
    if (act === 'buildview') {
      viewOf[el.dataset.pl] = el.dataset.view
      return paint()
    }
    saveMsg = ''
    const f = filmOf(el.dataset.film)
    if (act === 'closeday') {
      const d = el.dataset.day
      state.closed = (state.closed.includes(d) ? state.closed.filter((x) => x !== d) : state.closed.concat(d)).sort()
    } else if (act === 'movekeys') return moveKeys(Number(el.dataset.scr))
    else if (act === 'newdata') return load(false)
    else if (act === 'pastekeys') return keyPaste(Number(el.dataset.scr), el.closest('[data-keybox]').querySelector('[data-x=keys]').value)
    else if (act === 'addfilm') {
      const top = state.films[0]
      state.films.push(Object.assign(newFilm(), { start: top.start, end: top.end }))
      applyDefaultSlots()
    } else if (act === 'remove') {
      state.films = state.films.filter((x) => x.id !== el.dataset.film)
      applyDefaultSlots()
    } else if (act === 'slot' && f) {
      state.slotsTouched = true
      const s = el.dataset.slot
      f.slots = f.slots.includes(s) ? f.slots.filter((x) => x !== s) : f.slots.concat(s)
    } else if (act === 'resetslots') {
      state.slotsTouched = false
      applyDefaultSlots()
    } else if (act === 'endq' && f && f.start) {
      const q = el.dataset.q
      if (q === '7') f.end = U.addDays(f.start, CFG.maxRunDays - 1)
      else {
        const want = { tue: 2, thu: 4, sun: 0 }[q]
        for (let i = 1; i < CFG.maxRunDays; i++) {
          const d = U.addDays(f.start, i)
          if (U.dow(d) === want) {
            f.end = d
            break
          }
        }
      }
      f.endTouched = true
      syncDates(f)
    } else if (act === 'dropclip' && f) {
      const { slot, key, pl } = el.dataset
      if (slot === 'extra') {
        const extra = extrasOf(f).find((x) => x.id === key)
        if (extra && extra.where !== 'after_feature') lockAll(f)
        f.extras = extrasOf(f).filter((x) => x.id !== key)
      } else if (slot === 'trailer') lockWeek(f, pl, playlistKeys(pl).filter((k) => k !== key))
      else {
        const w = lockWeek(f, pl)
        w.removed = [...new Set(w.removed.concat(slot))]
      }
    } else if (act === 'swap' && f) {
      lockWeek(f, el.dataset.pl, playlistKeys(el.dataset.pl).map((k) => (k === el.dataset.key ? el.dataset.to : k)))
      picked = el.dataset.to
    } else if (act === 'addtrailer' && f) {
      const keys = playlistKeys(el.dataset.pl)
      const rel = (k) => (ctx.trailers.find((t) => t.key === k) || {}).releaseDate || ''
      // keep the furthest-out-first order the playlist normally has
      let at = keys.findIndex((k) => rel(k) < rel(el.dataset.to))
      if (at === -1) at = keys.length
      keys.splice(at, 0, el.dataset.to)
      lockWeek(f, el.dataset.pl, keys)
    } else if (act === 'move' && f) {
      const keys = playlistKeys(el.dataset.pl)
      const from = keys.indexOf(el.dataset.key)
      const to = from + Number(el.dataset.d)
      if (from < 0 || to < 0 || to >= keys.length) return
      keys.splice(to, 0, keys.splice(from, 1)[0])
      lockWeek(f, el.dataset.pl, keys)
    } else if (act === 'putback' && f) {
      const w = lockWeek(f, el.dataset.pl)
      w.removed = w.removed.filter((x) => x !== el.dataset.slot)
    } else if (act === 'addclip' && f) {
      if (!addClip(f, el)) return
    } else if (act === 'trimnow' && f) {
      lockWeek(f, el.dataset.pl).forceTrim = true
    } else if (act === 'unexclude' && f) {
      f.exclude = []
    } else if (act === 'freshtrailers' && f) {
      f.weeks[playlistOf(el.dataset.pl).week] = { mode: 'auto' }
    } else if (act === 'resetweek' && f) {
      delete f.weeks[playlistOf(el.dataset.pl).week]
    }
    render()
  })

  document.addEventListener('change', (ev) => {
    const el = ev.target.closest('[data-act]')
    if (!el) return
    const act = el.dataset.act
    const f = filmOf(el.dataset.film)
    saveMsg = ''
    if (act === 'feature' && f) {
      f.featureKey = el.value
      f.exclude = []
      f.weeks = {}
      f.extras = null
      f.ratingOverride = ''
    } else if (act === 'start' && f) {
      f.start = el.value
      // the run ends on the first Thursday after the start, unless you set the end yourself and it still fits
      const fits = f.end && f.end >= f.start && U.daysBetween(f.start, f.end) < CFG.maxRunDays
      if (f.start && (!f.endTouched || !fits)) {
        f.end = PB.endForStart(f.start)
        f.endTouched = false
      }
      syncDates(f)
    } else if (act === 'end' && f) {
      f.end = el.value
      f.endTouched = true
      syncDates(f)
    } else if (act === 'rating' && f) f.ratingOverride = el.value
    else if (act === 'base') baseOf[el.dataset.pl] = el.value
    else if (act === 'job') return void (location.hash = el.value)
    else if (act === 'slottime') {
      const s = state.slots.find((x) => x.id === el.dataset.slot)
      if (s && el.value) s.time = el.value
    } else return
    render()
  })
  // ticks and check results are not plan edits, so Undo skips them
  function keepQuiet() {
    lastJson = JSON.stringify(state)
    store(lastJson)
    paint()
  }

  document.addEventListener('input', (ev) => {
    if (ev.target.id === 'noteBox') noteText = ev.target.value
    if (ev.target.id === 'total') {
      autoColons(ev.target, /^delete/.test(ev.inputType || ''))
      totalCheck(ev.target, false)
    }
    const field = ev.target.dataset && ev.target.dataset.calc
    if (field) {
      state.calc[field] = ev.target.value
      save()
      document.getElementById('calcOut').innerHTML = calcResult() // update in place so typing is not interrupted
    }
  })
  document.getElementById('undoBtn').addEventListener('click', () => {
    if (!undoStack.length) return
    const { ticks, totals, keyText, keys, booked } = state
    state = Object.assign(JSON.parse(undoStack.pop()), { ticks, totals, keyText, keys, booked })
    lastJson = ''
    render()
  })
  document.getElementById('refreshBtn').addEventListener('click', () => load(true).then(() => PBAdmin.refresh()))

  // Type only the digits: 23139 turns into 2:31:39 along the way. A 0 first means the hour has two digits, like GDC shows it (02:31:39).
  function autoColons(el, deleting) {
    const digits = (x) => x.replace(/\D/g, '')
    const before = digits(el.value.slice(0, el.selectionStart)).length
    const d = digits(el.value)
    const h = d[0] === '0' ? 2 : 1
    const parts = [d.slice(0, h), d.slice(h, h + 2), d.slice(h + 2, h + 4)]
    let out = parts.filter(Boolean).join(':')
    // the next colon is there right away, but not when you are deleting, or backspace would never get past it
    if (!deleting && (d.length === h || d.length === h + 2)) out += ':'
    if (out === el.value) return
    el.value = out
    let at = 0
    for (let n = 0; at < out.length && n < before; at++) if (out[at] !== ':') n++
    if (!deleting && out[at] === ':') at++
    el.setSelectionRange(at, at)
  }
  // Checks by itself as soon as a whole h:mm:ss is typed. left = the box was left, so say so when it can't be read.
  function totalCheck(el, left) {
    const pl = playlistOf(el.dataset.pl)
    const id = checkKey(pl, el.dataset.scr)
    const val = el.value.trim()
    const whole = /^\d{1,2}:\d\d:\d\d$/.test(val)
    const old = doubleChecked(pl, el.dataset.scr)
    if (old && (old.val || '') === val) return
    if (!whole) {
      if (!val && old && old.val) {
        // only a typed total is cleared by emptying the box, the result of a paste stays
        delete state.totals[id]
        return keepQuiet()
      }
      if (left && val && !/^\d{1,2}:\d\d:\d\d[:.]\d*$/.test(val)) document.getElementById('totalMsg').textContent = 'Type it like 2:58:41'
      return
    }
    const res = PB.checkTotal(pl, U.parseDur(val))
    state.totals[id] = { ok: res.ok, off: res.off, text: res.text, val, sig: signature(pl) }
    pasteOut[id] = res.ok ? '<span class="text-success">Total length matches.</span> <span class="soft sm">Paste the playlist to check the order and cues too.</span>' : ''
    keepQuiet()
  }
  document.addEventListener('focusout', (ev) => ev.target.id === 'total' && ev.target.isConnected && totalCheck(ev.target, true))
  function pasteCheck(pl, n, text) {
    const id = checkKey(pl, n)
    const known = knownClips().map((c) => c.cpl).concat(ctx.features.map((f) => f.cpl))
    const p = PB.checkPaste(pl, text, known)
    delete pasteOut[id]
    if (!p.ok) {
      // the right text for another playlist is easy to do with two tabs open
      const twin = lastPlan.playlists.concat(lastPlan.parties).find((x) => x !== pl && x.screenList.includes(n) && ((r) => r.ok && r.timed)(PB.checkPaste(x, text, known)))
      if (twin) return (pasteOut[id] = `<span class="text-danger">That is ${esc(twin.name)}, not this one</span>`), paint()
      if (p.unreadable) return (pasteOut[id] = `<span class="text-danger">${esc(p.problems[0])}</span>`), paint()
    }
    const good = p.timed ? `All good: ${p.clips} clips, ${p.cues} cues and every length` : 'Every clip is there and in order' + (p.cuesSeen ? ', cues too' : '')
    state.totals[id] = { ok: p.ok, text: p.ok ? good : p.problems.join('. '), sig: signature(pl), rows: p.rows, notes: p.notes }
    if (!p.ok) {
      state.totals[id].problems = p.problems
      viewOf[pl.id] = 'full' // so the red lines show
    }
    if (!p.timed) pasteOut[id] = `<span class="${p.ok ? 'text-success' : 'text-danger'}">${esc(p.ok ? good : p.problems.length + ' to fix')}.</span> <span class="soft sm">No timecodes in that text${p.cuesSeen ? '' : ' and no cues, so check the cues yourself'}. Highlight the times too for the full check.</span>`
    keepQuiet()
  }
  // Keys pasted from GDC. Each film in the text replaces what was known about that film on this screen, the others stay.
  let keyMsg = ''
  let bookMsg = ''
  const cplNames = {} // lower case -> as GDC writes it
  let wrongScreen = null // keys that were pasted on the page of the other projector
  function keyPaste(n, text) {
    const found = PB.readKeys(text)
    keyMsg = ''
    wrongScreen = null
    if (!found.length) {
      // the whole KDM page as a list, for a GDC version that copies like that
      const names = ctx.features.map((f) => f.cpl)
      if (names.some((c) => PB.keyInPaste(text, c, names).length)) state.keyText[n] = { at: new Date().toISOString(), text: text.slice(0, 40000) }
      else keyMsg = '<span class="text-danger">No key found in that text. Copy it from KDM Annotation down to the end of Stated Validity.</span>'
      return keepQuiet()
    }
    const films = {}
    found.forEach((k) => (cplNames[k.cpl.toLowerCase()] = k.cpl))
    for (const k of found) (films[k.cpl.toLowerCase()] = films[k.cpl.toLowerCase()] || []).push(...(k.none ? [] : [{ id: k.id, from: k.from, to: k.to }]))
    // a key is made for one server, so the same key on both screens means one of the two was the wrong page
    const other = state.keys[3 - n] || {}
    const ids = new Set(Object.values(other).flatMap((x) => x.keys.map((k) => k.id)).filter(Boolean))
    if (Object.values(films).flat().some((k) => ids.has(k.id))) {
      wrongScreen = { n, films }
      keyMsg = `<span class="text-danger">You already pasted that key for ${scr(3 - n)}. A key only works on one server, so this has to come from the ${scr(n)} GDC page.</span> <button type="button" class="btn btn-sm btn-outline-secondary" data-act="movekeys" data-scr="${n}">It is for ${scr(n)}, the other one was wrong</button>`
      return paint()
    }
    storeKeys(n, films)
  }
  function storeKeys(n, films) {
    state.keys[n] = state.keys[n] || {}
    for (const c in films) state.keys[n][c] = { at: new Date().toISOString(), keys: films[c] }
    const known = new Map(ctx.features.map((f) => [f.cpl.toLowerCase(), f]))
    const here = new Set(lastPlan.parties.map((p) => p.film.feature.cpl.toLowerCase()))
    const name = (c) => esc(known.has(c) ? known.get(c).title : cplNames[c] || c)
    const list = Object.keys(films)
    const extra = list.filter((c) => !here.has(c))
    const mine = list.filter((c) => here.has(c))
    keyMsg = `${mine.length ? `<span class="text-success">Read ${mine.map(name).join(', ')}.</span> ` : ''}${extra.length ? `<span class="${mine.length ? 'soft' : 'text-warning'}">Not playing this week: ${extra.map(name).join(', ')}.</span>` : ''}`
    keepQuiet()
  }
  function moveKeys(n) {
    if (!wrongScreen || wrongScreen.n !== n) return
    const ids = new Set(Object.values(wrongScreen.films).flat().map((k) => k.id))
    const other = state.keys[3 - n] || {}
    for (const c in other) if (other[c].keys.some((k) => ids.has(k.id))) delete other[c]
    const { films } = wrongScreen
    wrongScreen = null
    storeKeys(n, films)
  }

  // Ctrl+V works anywhere on a playlist job, except in another text box
  document.addEventListener('paste', (ev) => {
    const keyBox = document.querySelector('[data-keybox]')
    const box = document.getElementById('total')
    if (keyBox && (ev.target.dataset.x === 'keys' || !/^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName))) {
      const text = (ev.clipboardData && ev.clipboardData.getData('text')) || ''
      if (!text.trim()) return
      ev.preventDefault()
      return keyPaste(Number(keyBox.dataset.keybox), text)
    }
    const bookBox = document.getElementById('booked')
    if (bookBox && (ev.target === bookBox || !/^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName))) {
      const text = (ev.clipboardData && ev.clipboardData.getData('text')) || ''
      ev.preventDefault()
      return text.trim() ? schedulePaste(Number(bookBox.dataset.scr), text) : undefined
    }
    if (!box || (ev.target !== box && /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName))) return
    const text = (ev.clipboardData && ev.clipboardData.getData('text')) || ''
    if (ev.target === box && text.trim().length < 12) return // just a total
    ev.preventDefault()
    if (text.trim()) pasteCheck(playlistOf(box.dataset.pl), Number(box.dataset.scr), text)
  })

  // drag a trailer onto another one to put it in that spot
  document.addEventListener('dragstart', (ev) => {
    const row = ev.target.closest && ev.target.closest('[data-drag]')
    if (!row) return
    dragging = row.dataset
    ev.dataTransfer.effectAllowed = 'move'
    ev.dataTransfer.setData('text/plain', row.dataset.drag)
  })
  const dropRow = (ev) => {
    const row = dragging && ev.target.closest && ev.target.closest('[data-drag]')
    return row && row.dataset.pl === dragging.pl && row.dataset.drag !== dragging.drag ? row : null
  }
  document.addEventListener('dragover', (ev) => {
    document.querySelectorAll('.drop-here').forEach((x) => x.classList.remove('drop-here'))
    const row = dropRow(ev)
    if (!row) return
    ev.preventDefault()
    row.classList.add('drop-here')
  })
  document.addEventListener('drop', (ev) => {
    const row = dropRow(ev)
    if (!row) return
    ev.preventDefault()
    const keys = playlistKeys(dragging.pl)
    const to = keys.indexOf(row.dataset.drag)
    keys.splice(keys.indexOf(dragging.drag), 1)
    keys.splice(to, 0, dragging.drag)
    lockWeek(filmOf(dragging.film), dragging.pl, keys)
    render()
  })
  document.addEventListener('dragend', () => {
    dragging = null
    document.querySelectorAll('.drop-here').forEach((x) => x.classList.remove('drop-here'))
  })

  function copyText(t) {
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(t).catch(() => fallbackCopy(t))
    else fallbackCopy(t)
  }
  function fallbackCopy(t) {
    const ta = document.createElement('textarea')
    ta.value = t
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try {
      document.execCommand('copy')
    } catch (e) {}
    document.body.removeChild(ta)
  }

  paint()
  PBAdmin.check()
  load(false)
})()
