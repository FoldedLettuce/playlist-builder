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
  let lastJson = ''
  const baseOf = {} // playlist id -> which playlist the "what changed" view compares with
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
    if (!s.view) s.view = 'full' // or 'changes'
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
  const mark = (json) => {
    let h = json.length
    for (let i = 0; i < json.length; i++) h = (h * 31 + json.charCodeAt(i)) | 0
    return h
  }
  const setSync = (json) => {
    draftSent = json
    try {
      localStorage.setItem('pb-sync', JSON.stringify({ rev: draftRev, mark: mark(json) }))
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
  const showDraftNote = () => (document.getElementById('draftNote').innerHTML = draftNote)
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
      const unsent = sync && local && mark(local) !== sync.mark
      if (state.reopened || (unsent && sync.rev === d.rev)) draftRev = d.rev
      else if (unsent && d.state) {
        draftRev = d.rev
        draftNote = conflictNote
      } else useDraft(d)
    } catch (e) {
      draftRev = null
    }
  }
  // coming back to the tab: pick up what somebody did on the other computer, unless there is something unsent here
  window.addEventListener('focus', async () => {
    if (draftRev === null || JSON.stringify(state) !== draftSent) return
    try {
      const d = await getDraft()
      if (d.rev !== draftRev && JSON.stringify(state) === draftSent) {
        useDraft(d)
        render()
      }
    } catch (e) {}
  })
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
    try {
      const r = await fetch('data/rows' + (force ? '?refresh=1' : ''), { credentials: 'same-origin' })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      meta = await r.json()
      ctx = PB.loadData(meta.rows)
      await loadRecent()
      if (draftRev === null) await loadDraft()
      document.getElementById('dataStatus').innerHTML = `${{ sample: 'SAMPLE data', sheet: 'Sheet', script: 'Live from the script' }[meta.source]} · ${ctx.features.length} features · ${ctx.trailers.length} trailers · ${sheetAge()}`
      rollWeek()
      applyDefaultSlots() // a fresh browser starts with the default showtimes picked
      // drop selections that vanished from the sheet
      state.films.forEach((f) => {
        if (f.featureKey && !ctx.features.some((x) => x.key === f.featureKey)) f.featureKey = ''
      })
      render()
    } catch (e) {
      document.getElementById('app').innerHTML = `<div class="alert alert-danger">Could not load the sheet data (${esc(e.message)}). Try Refresh, and check the server log if it keeps happening.</div>`
    } finally {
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
    if (meta.source === 'sample') return 'loaded ' + new Date(meta.fetchedAt).toLocaleTimeString()
    if (!meta.scriptSeen) return '<span class="text-warning">script has not checked in yet</span>'
    const min = Math.max(0, Math.round((Date.now() - new Date(meta.scriptSeen)) / 60000))
    const ago = min < 60 ? `${min} min` : min < 2880 ? `${Math.round(min / 60)} hr` : `${Math.round(min / 1440)} days`
    return min > 45 ? `<span class="text-warning">&#9888; script last ran ${ago} ago, the data may be old</span>` : `script ran ${ago} ago`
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
  function render() {
    if (!ctx) return
    save()
    const input = {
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
    let plan
    try {
      plan = PB.buildPlan(ctx, input)
    } catch (e) {
      console.error(e)
      document.getElementById('app').innerHTML = `<div class="alert alert-danger">Something went wrong building the plan: ${esc(e.message)}</div>`
      return
    }
    lastPlan = plan
    document.getElementById('banner').innerHTML =
      meta.source === 'sample'
        ? `<div class="alert alert-warning py-2"><b>SAMPLE DATA.</b> Names and dates come from your real sheet, but every run length is a placeholder, so the times below are for testing only (and saving is switched off). The real data shows up as soon as the trailer script uploads (see the README).</div>`
        : ''
    const html = [
      '<div id="draftNote">' + draftNote + '</div>',
      staleHtml(),
      filmsCard(),
      flagsHtml(plan),
      saveBar(plan),
      plan.schedule.length || plan.playlists.length ? theaterCard(plan) + playlistsCard(plan) + scheduleCard(plan) : emptyState(),
      ingestCard(),
      dataNotes(),
      calcCard(),
    ].join('')
    document.getElementById('app').innerHTML = html
    restoreOpen()
    document.getElementById('undoBtn').disabled = !undoStack.length
    document.getElementById('footnote').innerHTML = `<details><summary>The rules this uses</summary>
      Feature starts <b>${CFG.leadMin}:00</b> after the posted showtime. Preshow aims for ${CFG.preshowIdealMin} min (${CFG.preshowMinMin} minimum). Each Projector Flat / Scope / F-200 cue pauses the playlist ${CFG.pauseSec}s and is counted.
      Turnaround target is ${CFG.gapIdealMin} min, minimum ${CFG.gapHardMin}. Short on time cuts trailers first (keeps one), then the late SV ad, then the last trailer, and never touches a playlist you edited.
      SV weeks start Monday and restart at the first Monday of the calendar year. A film can run at most ${CFG.maxRunDays} days.</details>`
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
    return `<div class="d-flex align-items-center mb-3">
      <input class="form-control form-control-sm mr-2" style="max-width:320px" id="noteBox" placeholder="Optional note for the history" value="${esc(noteText)}">
      <button class="btn btn-sm btn-success" data-act="save" ${can ? '' : 'disabled title="Saving is off while using sample data"'}>&#128190; Save this plan</button>
      ${old.length ? `<label class="small mb-0 ml-3"><input type="checkbox" id="replaceBox" checked> replaces saved plan ${old.map((p) => '#' + p.id).join(', ')}</label>` : ''}
      <span class="ml-3 small" id="saveMsg">${saveMsg || '<span class="text-muted">Save it once it is final. That keeps its trailers off the delete list and carries them over next week.</span>'}</span></div>`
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
      saveMsg = `<span class="status-ok">&#10003; Saved as #${j.id}</span>`
      noteText = ''
      await loadRecent()
    } catch (e) {
      saveMsg = `<span class="status-bad">Not saved: ${esc(e.message)}</span>`
    }
    render()
  }

  function emptyState() {
    return `<div class="card"><div class="card-body text-center text-muted py-5">Pick a feature above and your playlists and schedule times show up here.</div></div>`
  }

  /* ---- 1. films */
  function filmsCard() {
    const opts = (sel) =>
      `<option value="">Pick a feature…</option>` +
      ctx.features
        .map((f) => `<option value="${esc(f.key)}" ${f.key === sel ? 'selected' : ''}>${esc(f.title)} (${esc(f.rating || 'NR')} · ${f.framing === 'F200' ? 'F-200' : f.framing.toLowerCase()})</option>`)
        .join('')
    const rows = state.films
      .map((f, i) => {
        const feat = ctx.features.find((x) => x.key === f.featureKey)
        const slotBtns = state.slots
          .map((s) => {
            const on = f.slots.includes(s.id)
            return `<button type="button" class="btn btn-sm slot-btn ${on ? 'btn-primary' : 'btn-outline-secondary'}" data-act="slot" data-film="${f.id}" data-slot="${s.id}">${U.fmt12(U.parseHM(s.time)).replace(' ', '')}<br><small>#${s.screen}</small></button>`
          })
          .join(' ')
        const ratingSel = ['', 'G', 'PG', 'PG-13', 'R'].map((r) => `<option value="${r}" ${f.ratingOverride === r ? 'selected' : ''}>${r || 'rating: auto'}</option>`).join('')
        return `<div class="film-row bg-white rounded border p-2 mb-2">
          <div class="form-row align-items-center">
            <div class="col-lg-4 mb-2"><select class="custom-select" data-act="feature" data-film="${f.id}">${opts(f.featureKey)}</select>
              ${feat ? `<div class="small text-muted mt-1">${U.fmtHMS(feat.runtime || 0)} runtime · ${feat.framing === 'F200' ? 'F-200 flat' : feat.framing.toLowerCase()}${feat.openDate ? ' · opens ' + U.fmtShortDate(feat.openDate) : ''}</div>` : ''}</div>
            <div class="col-lg-3 mb-2">
              <div class="input-group input-group-sm">
                <input type="date" class="form-control" value="${f.start}" data-act="start" data-film="${f.id}">
                <div class="input-group-prepend input-group-append"><span class="input-group-text">to</span></div>
                <input type="date" class="form-control" value="${f.end}" ${f.start ? `min="${f.start}" max="${U.addDays(f.start, CFG.maxRunDays - 1)}"` : ''} data-act="end" data-film="${f.id}">
              </div>
              <div class="mt-1 small">end: <a href="#" data-act="endq" data-q="tue" data-film="${f.id}">Tue</a> · <a href="#" data-act="endq" data-q="thu" data-film="${f.id}">Thu</a> · <a href="#" data-act="endq" data-q="sun" data-film="${f.id}">Sun</a> · <a href="#" data-act="endq" data-q="7" data-film="${f.id}">7 days</a> <span class="text-muted">(max 7)</span></div>
            </div>
            <div class="col-lg-3 mb-2">${slotBtns}</div>
            <div class="col-lg-2 mb-2 d-flex">
              <div class="flex-grow-1">
                <details class="small" ${f.ratingOverride || (feat && U.rank(feat.rating) === -1) ? 'open' : ''}><summary class="text-muted">wrong rating?</summary><select class="custom-select custom-select-sm mt-1" data-act="rating" data-film="${f.id}">${ratingSel}</select></details>
              </div>
              ${state.films.length > 1 ? `<a href="#" class="ml-2 x-btn" data-act="remove" data-film="${f.id}" title="Remove film">&#10005;</a>` : ''}
            </div>
          </div>
          ${f.exclude.length ? `<div class="small text-muted">Skipping trailers: ${f.exclude.map((k) => esc((ctx.trailers.find((t) => t.key === k) || {}).title || k)).join(', ')} <a href="#" data-act="unexclude" data-film="${f.id}">(undo)</a></div>` : ''}
        </div>`
      })
      .join('')
    const times = state.slots
      .map((s) => `<span class="mr-3 nowrap">#${s.screen} <input type="time" value="${s.time}" data-act="slottime" data-slot="${s.id}" class="form-control form-control-sm d-inline-block" style="width:110px"></span>`)
      .join('')
    return `<div class="card mb-3"><div class="card-body">
      <div class="section-title mb-2">1. What's playing</div>
      ${rows}
      ${daysStrip()}
      <div class="d-flex align-items-center">
        <button class="btn btn-sm btn-outline-primary" data-act="addfilm">+ Add film</button>
        <details class="ml-4 small"><summary class="text-muted">Showtimes (default 3:30 / 4:00 / 6:30 / 7:00)</summary><div class="mt-2">${times}</div></details>
        ${state.slotsTouched ? `<a href="#" class="ml-3 small" data-act="resetslots">reset showtime picks</a>` : ''}
      </div>
    </div></div>`
  }

  function daysStrip() {
    const a = state.films.map((f) => f.start).filter(Boolean).sort()[0]
    const b = state.films.map((f) => f.end).filter(Boolean).sort().slice(-1)[0]
    if (!a || !b || U.daysBetween(a, b) > 20) return ''
    const btn = (d) => {
      const shut = state.closed.includes(d)
      return `<button type="button" class="btn btn-sm ${shut ? 'btn-danger' : 'btn-outline-secondary'} mr-1 mb-1" data-act="closeday" data-day="${d}" title="${shut ? 'Closed. Click to open' : 'Open. Click if the theatre is closed'}">${dayLabel(d)}${shut ? '<br><small>closed</small>' : ''}</button>`
    }
    return `<div class="mb-2"><span class="small text-muted mr-2">Closed any day? Click it:</span>${U.dateRange(a, b).map(btn).join('')}</div>`
  }

  function trailerBanner(pl) {
    const ws = weekSource(filmOf(pl.film.id), pl.week)
    const link = (act, text) => `<a href="#" data-act="${act}" data-film="${pl.film.id}" data-pl="${esc(pl.id)}">${text}</a>`
    const line = (html) => `<div class="small text-muted mb-1">${html}</div>`
    if (ws.source === 'history') return line(`&#128279; Same SV week as saved plan #${ws.from.planId}, so it keeps those trailers and you can reuse that playlist. ${link('freshtrailers', 'Pick fresh ones instead')}`)
    if (ws.source === 'custom') return line(`&#9998; Edited by hand, so nothing gets swapped or refilled for you. ${link('resetweek', 'Undo my edits')}`)
    if (ws.from) return line(`Fresh automatic picks. ${link('resetweek', `Reuse the trailers from saved plan #${ws.from.planId}`)}`)
    return ''
  }

  /* ---- manual calculator */
  function calcResult() {
    const c = state.calc
    const showSec = U.parseHM(c.showtime)
    const feat = ctx.features.find((x) => x.key === c.featureKey)
    const tc = (parseInt(c.min, 10) || 0) * 60 + (parseInt(c.sec, 10) || 0)
    if (showSec == null) return '<div class="text-muted small">Enter the posted showtime.</div>'
    if (c.min === '' && c.sec === '') return '<div class="text-muted small">Enter how far into the playlist the feature starts (minutes and seconds).</div>'
    const pauses = c.pauses === '' ? (feat ? PB.pausesFor(feat.framing) : 0) : parseInt(c.pauses, 10)
    const m = PB.manualTimes(CFG, { showSec, featureTC: tc, pauses, runtime: feat ? feat.runtime : null, ffec: feat ? feat.ffec : null, afterSec: U.parseDur(c.after) || 0 })
    const row = (label, val, big) => `<tr><td>${label}</td><td class="mono nowrap ${big ? 'big-time' : ''}">${val == null ? '<span class="text-muted">pick the feature CPL</span>' : copyable(U.fmtClock(val))}</td></tr>`
    const short = m.preshowSec < CFG.preshowMinMin * 60 ? `<div class="small text-warning mt-1">Preshow is ${U.fmtHMS(m.preshowSec)}, shorter than your ${CFG.preshowMinMin} min minimum.</div>` : ''
    return `<table class="table table-sm table-bordered bg-white mb-1" style="max-width:420px"><tbody>
      ${row('Schedule it at', m.startSec, true)}
      ${row('Feature starts', m.featureStartSec)}
      ${row('Feature ends', m.featureEndSec)}
      ${row('Show ends (after the 5s black)', m.endSec)}
      ${m.creditsSec == null ? '' : row('Credits cue lands at', m.creditsSec)}
      </tbody></table>
      <div class="small text-muted">Preshow ${U.fmtHMS(m.preshowSec)} (${U.fmtHMS(tc)} of clips${pauses ? ` + ${pauses} reframe pause${pauses > 1 ? 's' : ''} of ${CFG.pauseSec}s` : ''}).${feat ? '' : ' Pick the feature CPL for the end times.'}</div>${short}`
  }
  function calcCard() {
    const c = state.calc
    const feats = ctx.features
      .map((f) => `<option value="${esc(f.key)}" ${f.key === c.featureKey ? 'selected' : ''}>${esc(f.title)} (${esc(f.rating || 'NR')} · ${f.framing === 'F200' ? 'F-200' : f.framing.toLowerCase()})</option>`)
      .join('')
    const pauseOpt = (v, t) => `<option value="${v}" ${String(c.pauses) === v ? 'selected' : ''}>${t}</option>`
    return `<details class="card mb-3" data-id="calc"><summary class="card-header py-2"><span class="section-title">6. Manual playlist calculator</span>
        <small class="text-muted"> (building one by hand? type where the feature starts and the showtime)</small></summary>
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
  function staleHtml() {
    const today = todayISO()
    const rows = []
    for (const p of recent) for (const t of PB.savedProblems(ctx, CFG, p, [], p.closed, today)) rows.push(`<li><b>${esc(p.name)}</b> (saved plan #${p.planId}): ${esc(t)}</li>`)
    return rows.length ? `<div class="alert alert-danger py-2"><b>Saved playlists that need a look</b><ul class="mb-0 pl-3">${rows.slice(0, 12).join('')}</ul></div>` : ''
  }

  /* ---- flags */
  function flagsHtml(plan) {
    const f = plan.flags.filter((x) => x.level !== 'info')
    if (!f.length) return plan.playlists.length ? `<div class="alert alert-success py-2">All timing checks passed. Every feature starts ${CFG.leadMin}:00 after its showtime.</div>` : ''
    const errs = f.filter((x) => x.level === 'error')
    const warns = f.filter((x) => x.level === 'warn')
    return (
      (errs.length ? `<div class="alert alert-danger py-2"><b>Needs your attention</b><ul class="mb-0 pl-3">${errs.map((x) => `<li>${esc(x.text)}</li>`).join('')}</ul></div>` : '') +
      (warns.length ? `<div class="alert alert-warning py-2"><b>Heads up</b><ul class="mb-0 pl-3">${warns.map((x) => `<li>${esc(x.text)}</li>`).join('')}</ul></div>` : '')
    )
  }

  /* ---- 2. theatre plan */
  // one bar per screen: light = preshow, dark = feature, the gap in between is coloured by how tight the turnaround is
  function timeline(g) {
    const from = Math.floor(Math.min(...g.shows.map((s) => s.start)) / 1800) * 1800
    const to = Math.ceil(Math.max(...g.shows.map((s) => s.end)) / 1800) * 1800
    const pos = (a, b) => `left:${(((a - from) / (to - from)) * 100).toFixed(2)}%;width:${(((b - a) / (to - from)) * 100).toFixed(2)}%`
    const hours = []
    for (let h = Math.ceil(from / 3600) * 3600; h < to; h += 3600) hours.push(`<span style="left:${(((h - from) / (to - from)) * 100).toFixed(2)}%">${U.fmt12(h).replace(':00', '')}</span>`)
    const row = (n) => {
      const list = g.shows.filter((s) => s.screen === n).sort((a, b) => a.start - b.start)
      const bars = list
        .map((s, i) => {
          const prev = list[i - 1]
          const gap = prev && s.start > prev.end ? `<div class="tl-gap tl-${s.status}" style="${pos(prev.end, s.start)}" title="${Math.round(s.gapBefore / 60)} min turnaround"></div>` : ''
          return `${gap}<div class="tl-pre" style="${pos(s.start, s.featureStart)}" title="Preshow starts ${U.fmt12(s.start, true)}"></div>
            <div class="tl-feat" style="${pos(s.featureStart, s.end)}" title="${esc(s.film.title)}, feature ${U.fmt12(s.featureStart)} to ${U.fmt12(s.featureEnd)}">${esc(s.film.title)}</div>`
        })
        .join('')
      return `<div class="tl-row"><div class="tl-name">${scr(n)}</div><div class="tl-track">${bars}</div></div>`
    }
    return `<div class="tl mb-2">${row(1)}${row(2)}<div class="tl-row"><div class="tl-name"></div><div class="tl-hours">${hours.join('')}</div></div></div>`
  }

  function theaterCard(plan) {
    const blocks = plan.theater
      .map((g) => {
        const rows = g.shows
          .slice()
          .sort((a, b) => a.screen - b.screen || a.showSec - b.showSec)
          .map((s) => {
            const gap = s.gapBefore == null ? '—' : `${Math.round(s.gapBefore / 60)} min`
            const cls = s.status === 'ok' ? 'status-ok' : s.status === 'tight' ? 'status-tight' : 'status-bad'
            return `<tr><td>${scr(s.screen)}${s.swapped ? ' <span class="badge badge-warning">swapped</span>' : ''}</td><td class="mono">${U.fmt12(s.showSec)}</td><td>${esc(s.film.title)}</td><td class="mono">${U.fmt12(s.start, true)}</td><td class="mono">${U.fmt12(s.end, true)}</td><td class="${cls}">${gap}</td></tr>`
          })
          .join('')
        return `<div class="mb-3"><div class="font-weight-bold mb-1">${esc(rangeLabel(g.from, g.to))}</div>
          ${timeline(g)}
          <table class="table table-sm table-bordered bg-white mb-0"><thead class="thead-light"><tr><th>Screen</th><th>Showtime</th><th>Film</th><th>Preshow starts</th><th>Show ends</th><th>Turnaround before preshow</th></tr></thead><tbody>${rows}</tbody></table></div>`
      })
      .join('')
    return `<div class="card mb-3"><div class="card-body"><div class="section-title mb-2">2. Theatre plan <small class="text-muted font-weight-normal">(who plays where, swaps worked out for you)</small></div>${blocks}</div></div>`
  }

  /* ---- 3. playlists */
  // every ad and trailer CPL on the sheet, so a known clip fills in its own length
  function knownClips() {
    const out = ctx.ads.map((a) => ({ cpl: a.cpl, runtime: a.runtime }))
    ctx.trailers.forEach((t) => [t.scope, t.flat].forEach((v) => v && out.push(v)))
    return out.filter((c, i) => out.findIndex((x) => x.cpl === c.cpl) === i)
  }
  /* ---- ready checks, one light per playlist */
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
  function readyChecks(pl) {
    const of = (kind) => pl.warnings.filter((w) => w.kind === kind && w.level !== 'info')
    const line = (name, list, good) => ({ name, level: list.some((w) => w.level === 'error') ? 'error' : list.length ? 'warn' : 'ok', text: list.length ? list.map((w) => w.text).join('. ') : good })
    const shows = lastPlan.schedule.filter((e) => e.pl === pl)
    const bad = shows.filter((e) => !e.verify.ok)
    const timing = of('timing').concat(bad.map((e) => ({ level: 'error', text: e.verify.msg })), pl.shortOnTime ? [{ level: 'warn', text: 'Tight turnaround' }] : [])
    const reported = pl.items.some((i) => (ctx.clips.get(i.cpl) || {}).on)
    const out = [
      line('Ads', of('ads'), 'all there'),
      reported ? line('Content', of('content'), 'on every projector it plays on') : { name: 'Content', level: 'warn', text: 'the script has not reported which projector has what yet' },
      ctx.kdmListed ? line('Key file', of('keys'), 'covers the run') : { name: 'Key file', level: 'warn', text: 'no key list in the sheet' },
      line('Timing', timing, 'feature starts on the dot'),
    ]
    for (const n of pl.screenList) out.push(Object.assign({ name: 'Key loaded' }, installedKey(pl, n)))
    for (const n of pl.screenList) {
      const t = doubleChecked(pl, n)
      out.push({ name: 'Built right', level: !t ? 'warn' : t.ok ? 'ok' : 'error', text: `${scr(n)}: ${t ? t.text : 'not double-checked yet'}` })
    }
    return out
  }
  const worst = (checks) => (checks.some((c) => c.level === 'error') ? 'error' : checks.some((c) => c.level === 'warn') ? 'warn' : 'ok')

  /* ---- what changed: how to get this playlist out of one that already exists */
  function bases(plan, pl) {
    const list = plan.playlists.filter((p) => p !== pl && p.start < pl.start).map((p) => ({ id: 'plan:' + p.id, name: p.name + ' (this plan)', title: p.title, end: p.end, items: p.items }))
    const seen = new Set()
    for (const p of recent) {
      if (!p.items || !p.items.length || seen.has(p.name)) continue
      seen.add(p.name)
      list.push({ id: `saved:${p.planId}:${p.name}`, same: p.name === pl.name, name: `${p.name} (saved #${p.planId})`, title: p.title, end: p.end, items: p.items })
    }
    const mine = new Set(pl.items.map((i) => i.cpl))
    list.forEach((b) => (b.shared = b.items.filter((i) => mine.has(i.cpl)).length))
    // this same playlist as you saved it: first when you changed it since (edit it in place), last when nothing changed
    const own = (b) => (!b.same ? 0 : PB.diffPlaylists(b.items, pl.items).steps.length ? 1 : -1)
    return list.sort((a, b) => own(b) - own(a) || b.shared - a.shared || b.end.localeCompare(a.end)).slice(0, 12)
  }
  function changesHtml(plan, pl) {
    const list = bases(plan, pl)
    if (!list.length) return '<div class="small text-muted my-2">Nothing saved to compare with yet. Save a plan and next week shows only what is different.</div>'
    const base = list.find((b) => b.id === baseOf[pl.id]) || list[0]
    const d = PB.diffPlaylists(base.items, pl.items)
    const name = (it) => (it.flight ? `${esc(it.label)} (GEN or GPG)` : it.cpl ? copyable(it.cpl, 'cpl mono') : '')
    const step = (x) => {
      if (x.op === 'remove') return `<li class="chg-out">Take out <b>${esc(x.item.label)}</b> ${name(x.item)}</li>`
      const cues = x.item.cues.length ? ` <span class="text-muted">cues:</span> ${x.item.cues.map((c) => `<span class="badge badge-dark tag-cue">&#9889; ${esc(c.label)}</span>${c.at ? ' @ ' + U.fmtTC(c.at) : ''}`).join(' ')}` : ''
      if (x.op === 'cues') return `<li>Fix the cues on <b>${esc(x.item.label)}</b>${cues || ' <span class="text-muted">(it should have none)</span>'}</li>`
      return `<li class="chg-in">Add <b>${esc(x.item.label)}</b> ${name(x.item)} <span class="text-muted">${x.after ? 'after ' + esc(x.after.label) : 'at the very top'}</span>${cues}</li>`
    }
    return `<div class="my-2"><div class="d-flex flex-wrap align-items-center mb-2"><span class="mr-2">Start from</span>
      <select class="custom-select custom-select-sm w-auto" style="max-width:420px" data-act="base" data-pl="${esc(pl.id)}">${list.map((b) => `<option value="${esc(b.id)}" ${b === base ? 'selected' : ''}>${esc(b.name)} · ${b.shared} clips the same</option>`).join('')}</select></div>
      ${d.steps.length ? `<ol class="chg pl-4 mb-2"><li>${base.same ? 'Open it and edit it' : `Copy it and name it ${copyable(pl.name)}`}</li>${d.steps.map(step).join('')}<li>Total should be <b class="mono">${U.fmtHMS(pl.totalTC)}</b></li></ol>` : `<div class="status-ok mb-2">${base.same ? 'Nothing changed since you saved it' : `Identical. Copy it and name it ${copyable(pl.name)}`}</div>`}
      <div class="small text-muted">${d.kept} of ${pl.items.length} clips stay.</div></div>`
  }

  function doubleCheckHtml(pl) {
    const row = (n) => {
      const t = doubleChecked(pl, n)
      const out = pasteOut[checkKey(pl, n)]
      return `<div class="dc border rounded p-2 mb-2" data-scr="${n}"><div class="form-row align-items-end">
        <div class="col-auto"><b>${scr(n)}</b><div class="small text-muted">should be <span class="mono">${U.fmtHMS(pl.totalTC)}</span></div></div>
        <div class="col-auto"><label class="small mb-0">Total length GDC shows</label><input class="form-control form-control-sm mono" style="width:120px" data-x="total" placeholder="${U.fmtHMS(pl.totalTC)}" inputmode="numeric"></div>
        <div class="col-auto"><button type="button" class="btn btn-sm btn-outline-primary" data-act="totalcheck" data-pl="${esc(pl.id)}" data-scr="${n}">Check length</button></div>
        <div class="col-md-4"><label class="small mb-0">or paste the playlist from GDC</label><textarea class="form-control form-control-sm" rows="1" data-x="paste" placeholder="copy the playlist on the Edit page, paste here"></textarea></div>
        <div class="col-auto"><button type="button" class="btn btn-sm btn-outline-primary" data-act="pastecheck" data-pl="${esc(pl.id)}" data-scr="${n}">Check paste</button></div></div>
        ${t ? `<div class="mt-1 ${t.ok ? 'status-ok' : 'status-bad'}">${t.ok ? '&#10003;' : '&#10007;'} ${esc(t.text)}</div>` : ''}
        ${out ? `<div class="mt-1 small">${out}</div>` : ''}</div>`
    }
    return `<details class="mt-2" data-id="dc:${esc(pl.id)}"><summary class="font-weight-bold">Double-check what you built</summary><div class="mt-2">${pl.screenList.map(row).join('')}</div></details>`
  }

  function playlistsCard(plan) {
    const cards = plan.playlists
      .map((pl) => {
        const id = pl.id
        const builtOn = pl.screenList.map((n) => `<span class="badge badge-info mr-1">${scr(n)}</span>`).join('')
        const warns = pl.warnings.filter((w) => w.level !== 'info')
        const checks = readyChecks(pl)
        const light = worst(checks)
        const changes = state.view === 'changes'
        const elig = PB.eligibleTrailers(ctx, pl.film)
          .filter((t) => !pl.trailers.some((x) => x.key === t.key))
          .sort((a, b) => (a.releaseDate && a.releaseDate >= pl.start ? 0 : 1) - (b.releaseDate && b.releaseDate >= pl.start ? 0 : 1) || (a.releaseDate || '9').localeCompare(b.releaseDate || '9'))
        const optHtml = elig.map((t) => `<option value="${esc(t.key)}">${esc(t.title)} · ${esc(t.rating || 'NR')}${t.releaseDate ? ' · ' + (t.releaseDate >= pl.start ? 'opens ' : 'opened ') + U.fmtShortDate(t.releaseDate) : ''}</option>`).join('')
        const swap = (it) =>
          optHtml ? ` <select class="custom-select custom-select-sm d-inline-block w-auto ml-2" style="max-width:130px" data-act="swap" data-film="${pl.film.id}" data-pl="${esc(pl.id)}" data-key="${esc(it.trailerKey)}"><option value="">swap…</option>${optHtml}</select>` : ''
        const rows = pl.items
          .map((it, i) => {
            const cues = it.cues
              .map((c) => {
                const at = c.at ? `<span class="text-muted"> @ ${it.kind === 'feature' && c.label === 'Credits' ? 'FFEC' : 'end of clip'} ${U.fmtTC(c.at)}</span>` : ''
                return `<div><span class="badge badge-dark tag-cue">&#9889; ${esc(c.label)}</span>${at}${c.pause ? ` <span class="text-muted small">(pauses ${c.pause}s)</span>` : ''}</div>`
              })
              .join('')
            const x =
              it.kind === 'feature'
                ? ''
                : ` <span class="x-btn" data-act="dropclip" data-film="${pl.film.id}" data-pl="${esc(pl.id)}" data-slot="${it.slot}" data-key="${esc(it.trailerKey || it.extraId || '')}" title="Take this out">&#10005;</span>${it.kind === 'trailer' ? swap(it) : ''}`
            const rowCls = it.kind === 'feature' ? 'table-primary' : it.kind === 'trailer' || it.kind === 'extra' ? '' : 'text-muted'
            return `<tr class="${rowCls}"${it.kind === 'trailer' ? ` draggable="true" data-drag="${esc(it.trailerKey)}" data-film="${pl.film.id}" data-pl="${esc(pl.id)}"` : ''}><td class="nowrap">${it.kind === 'trailer' ? '<span class="grip" title="Drag to reorder">&#8942;&#8942;</span> ' : ''}${i + 1}</td><td class="mono nowrap">${U.fmtTC(it.tc)}</td>
              <td>${esc(it.label)}${x}${it.note ? `<div class="small text-muted">${esc(it.note)}</div>` : ''}</td>
              <td class="cpl mono">${it.flight ? `Coke Flight ${esc(it.flight)} ad <span class="text-muted">(GEN or GPG)</span>` : it.cpl ? copyable(it.cpl) : '<span class="text-danger">?</span>'}</td>
              <td class="mono nowrap">${U.fmtHMS(it.runtime)}</td><td>${cues}</td></tr>`
          })
          .join('')
        return `<details class="card mb-2" data-id="${esc(id)}" ${warns.some((w) => w.level === 'error') ? 'open' : ''}>
          <summary class="card-header py-2 d-flex flex-wrap align-items-center">
            <span class="light light-${light} mr-2" title="${{ ok: 'Ready', warn: 'Not finished', error: 'Needs fixing' }[light]}"></span>
            <span class="font-weight-bold mr-3">${copyable(pl.name)}</span>${pl.draft ? '<span class="badge badge-warning mr-2">DRAFT TIMES</span>' : ''}
            ${builtOn}
            <span class="text-muted small ml-2">${esc(rangeLabel(pl.start, pl.end))} · ${pl.rating} · ${pl.framing === 'F200' ? 'F-200' : pl.framing.toLowerCase()} · preshow ${U.fmtHMS(pl.preshowSec)} · ${pl.trailers.length} trailers · total ${U.fmtHMS(pl.totalTC)}</span>
            ${warns.length ? `<span class="badge badge-${warns.some((w) => w.level === 'error') ? 'danger' : 'warning'} ml-2">${warns.length} note${warns.length > 1 ? 's' : ''}</span>` : ''}
          </summary>
          <div class="card-body p-2">
            <div class="checks border rounded p-2 mb-2">${checks.map((c) => `<div><span class="light light-${c.level}"></span> <b>${c.name}</b> <span class="small">${esc(c.text)}</span></div>`).join('')}</div>
            ${warns.filter((w) => !w.kind).map((w) => `<div class="small ${w.level === 'error' ? 'text-danger' : 'text-warning'}">&#9888; ${esc(w.text)}</div>`).join('')}
            ${trailerBanner(pl)}
            <div class="small text-muted mb-1">Build it on: ${pl.screenList.map((n) => `<a href="http://${CFG.screens[n].ip}" target="_blank" rel="noopener">${scr(n)} (${CFG.screens[n].ip})</a>`).join(' and ')}. Click a name to copy it.</div>
            ${changes ? changesHtml(plan, pl) : ''}
            <div class="table-responsive ${changes ? 'd-none' : ''}"><table class="table table-sm table-bordered bg-white mb-0">
              <thead class="thead-light"><tr><th>#</th><th>Starts at</th><th>Clip</th><th>CPL / package name</th><th>Length</th><th>Cues to add</th></tr></thead>
              <tbody>${rows}</tbody></table></div>
            ${pl.removed.length ? `<div class="small mt-2">Taken out: ${pl.removed.map((x) => `${esc(x.label)}${x.auto ? ' <span class="text-muted">(short on time)</span>' : ''} <a href="#" data-act="putback" data-film="${pl.film.id}" data-pl="${esc(pl.id)}" data-slot="${x.slot}">put back</a>`).join(' · ')}</div>` : ''}
            ${pl.shortOnTime && !pl.trimmed && pl.edited ? `<div class="small mt-2 text-warning">Short on time, but this one is edited by hand so nothing was cut. <a href="#" data-act="trimnow" data-film="${pl.film.id}" data-pl="${esc(pl.id)}">Cut it down for me</a></div>` : ''}
            ${optHtml ? `<div class="mt-2"><select class="custom-select custom-select-sm w-auto" style="max-width:260px" data-act="addtrailer" data-film="${pl.film.id}" data-pl="${esc(pl.id)}"><option value="">+ add a trailer…</option>${optHtml}</select></div>` : ''}
            <div class="addclip form-row align-items-end mt-2">
              <div class="col-md-5 mb-1"><label class="small mb-0">Add any clip (CPL name)</label><input class="form-control form-control-sm" data-x="cpl" list="cplList" placeholder="paste the CPL name or call it whatever"></div>
              <div class="col-auto mb-1"><label class="small mb-0">Length</label><input class="form-control form-control-sm" data-x="len" style="width:90px" placeholder="0:42"></div>
              <div class="col-auto mb-1"><label class="small mb-0">Where</label><select class="custom-select custom-select-sm" data-x="where">${Object.keys(PB.EXTRA_SPOTS).map((k) => `<option value="${k}" ${k === 'after_feature' ? 'selected' : ''}>${PB.EXTRA_SPOTS[k]}</option>`).join('')}</select></div>
              <div class="col-auto mb-1"><button type="button" class="btn btn-sm btn-outline-primary" data-act="addclip" data-film="${pl.film.id}" data-pl="${esc(pl.id)}">+ Add</button></div>
              <div class="col-12 small text-danger" data-x="err"></div>
              <div class="col-12 small text-muted">Drag a trailer by the dots to move it. Swaps and deletes only change this SV week. Added clips go on every playlist of this film in this run and count at their length with no reframe pause, so use the same format as what plays around them.</div>
            </div>
            ${doubleCheckHtml(pl)}
          </div></details>`
      })
      .join('')
    return `<div class="card mb-3"><div class="card-body"><div class="section-title mb-2">3. Build these playlists <small class="text-muted font-weight-normal">(in Playback &gt; Edit, top to bottom)</small>
      <span class="btn-group btn-group-sm ml-3">${[['full', 'Full list'], ['changes', 'What changed']].map(([v, t]) => `<button type="button" class="btn ${state.view === v ? 'btn-primary' : 'btn-outline-primary'}" data-act="view" data-view="${v}">${t}</button>`).join('')}</span></div>${cards}
      <datalist id="cplList">${knownClips().map((c) => `<option value="${esc(c.cpl)}">`).join('')}</datalist></div></div>`
  }

  /* ---- 4. schedule */
  function scheduleCard(plan) {
    const groups = [1, 2]
      .map((n) => {
        const es = plan.schedule.filter((e) => e.screen === n)
        if (!es.length) return ''
        const rows = es
          .map((e) => {
            const v = e.verify
            const off = v.checks[0].off
            const offTxt = Math.abs(off) > 0.05 ? ` <span class="text-muted small">(${off > 0 ? '+' : ''}${off.toFixed(1)}s)</span>` : ''
            return `<tr>
              <td>${copyable(e.pl.name)}</td>
              <td class="nowrap">${copyable(mdy(e.startDate))} <span class="text-muted small">${DOW[U.dow(e.startDate)]}</span></td>
              <td class="big-time mono nowrap">${copyable(e.startClock)}</td>
              <td class="text-center">${e.extraDays ? copyable(String(e.extraDays)) : '<span class="text-muted">—</span>'}${e.extraDays ? `<div class="small text-muted">thru ${DOW[U.dow(e.endDate)]} ${U.fmtShortDate(e.endDate)}</div>` : ''}</td>
              <td class="mono nowrap">${U.fmt12(e.showtimeSec)}</td>
              <td class="mono nowrap">${U.fmtClock(e.featureStartSec)}${offTxt}</td>
              <td class="mono nowrap">${U.fmtClock(e.featureEndSec)}</td>
              <td class="mono nowrap">${U.fmtClock(e.endSec)}</td>
              <td class="${e.pl.draft ? 'status-tight' : v.ok ? 'status-ok' : 'status-bad'}">${e.pl.draft ? 'DRAFT, waiting on SV ads' : v.ok ? '&#10003; OK' : '&#10007; ' + esc(v.msg)}</td></tr>`
          })
          .join('')
        return `<div class="mb-3"><div class="font-weight-bold mb-1">${scr(n)} <a class="small font-weight-normal" href="http://${CFG.screens[n].ip}" target="_blank" rel="noopener">open GDC page</a></div>
          <div class="table-responsive"><table class="table table-sm table-bordered bg-white mb-0">
          <thead class="thead-light"><tr><th>Show (playlist)</th><th>Start date</th><th>Start time (24h)</th><th>Repeat on next</th><th>Posted showtime</th><th>Feature starts</th><th>Feature ends</th><th>Show ends</th><th>Check</th></tr></thead>
          <tbody>${rows}</tbody></table></div></div>`
      })
      .join('')
    return `<div class="card mb-3"><div class="card-body"><div class="section-title mb-1">4. Schedule it <small class="text-muted font-weight-normal">(Playback &gt; Schedule &gt; New. Repeat More, "Everyday")</small>
      <button type="button" class="btn btn-sm btn-outline-primary ml-3" data-act="print">&#128424; Print booth sheet</button></div>
      <div class="small text-muted mb-2">Set the seconds exactly as shown. Then check the week view once everything's in.</div>${groups}</div></div>`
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

  function ingestCard() {
    const lists = [1, 2]
      .map((n) => {
        const list = ctx.ingest.filter((x) => !x.on.includes(n))
        if (!list.length) return `<div class="col-lg-6 mb-3"><b>${scr(n)}</b><div class="small status-ok">Nothing to ingest</div></div>`
        return `<div class="col-lg-6 mb-3"><b>${scr(n)}</b> <span class="small text-muted">${list.length} to ingest</span>
          <span class="btn btn-sm btn-outline-primary ml-2 copy-btn" data-copy="${esc(list.map((x) => x.cpl).join(' '))}">Copy list</span>
          <ol class="small pl-4 mt-1 mb-0">${list.map((x) => `<li>${esc(x.title)}${x.on.length ? ` <span class="text-muted">(already on ${scr(x.on[0])})</span>` : ''}${x.notes ? ` <span class="text-muted">${esc(x.notes)}</span>` : ''}<div class="cpl mono">${copyable(x.cpl)}</div></li>`).join('')}</ol></div>`
      })
      .join('')
    const keys = [1, 2]
      .map((n) => {
        const k = state.keyText[n]
        return `<div class="col-lg-6 mb-2" data-keybox><label class="small mb-0"><b>${scr(n)}</b> keys (<a href="http://${CFG.screens[n].ip}" target="_blank" rel="noopener">open GDC</a>, Content &gt; KDM, select all, copy)</label>
          <textarea class="form-control form-control-sm" rows="2" data-x="keys" placeholder="paste here"></textarea>
          <button type="button" class="btn btn-sm btn-outline-primary mt-1" data-act="pastekeys" data-scr="${n}">Check keys</button>
          <span class="small text-muted ml-2">${k ? 'last pasted ' + new Date(k.at).toLocaleString([], { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never pasted'}</span></div>`
      })
      .join('')
    return `<details class="card mb-3" data-id="ingest"><summary class="card-header py-2"><span class="section-title">5. Ingest and keys</span> <small class="text-muted">(${ctx.ingest.length} trailer files to ingest)</small></summary>
      <div class="card-body"><div class="row">${lists}</div>
      <div class="small mb-3"><b>Skip the folder hunt:</b> drag <a class="btn btn-sm btn-warning" style="color:#212529" href="javascript:${esc(encodeURIComponent('(' + gdcFilter.toString() + ')()'))}" data-act="bookmark">GDC folder filter</a> to your bookmarks bar once.
        Then on GDC open the QNAP source and the trailer folder, click the bookmark and paste the copied list. Every other folder disappears from your screen. It only hides names in your browser, it doesn't click or load anything.</div>
      <div class="font-weight-bold">Keys that are really on the projector</div><div class="row">${keys}</div></div></details>`
  }

  function dataNotes() {
    if (!ctx.warnings.length) return ''
    return `<details class="small text-muted mb-3"><summary>${ctx.warnings.length} note(s) about the sheet data</summary><ul class="mb-0">${ctx.warnings.slice(0, 80).map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>`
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
  const playlistOf = (id) => lastPlan.playlists.find((p) => p.id === id)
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
    if (['feature', 'start', 'end', 'rating', 'slottime', 'swap', 'addtrailer', 'base'].includes(act)) return // handled on change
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
    saveMsg = ''
    const f = filmOf(el.dataset.film)
    if (act === 'closeday') {
      const d = el.dataset.day
      state.closed = (state.closed.includes(d) ? state.closed.filter((x) => x !== d) : state.closed.concat(d)).sort()
    } else if (act === 'view') state.view = el.dataset.view
    else if (act === 'totalcheck' || act === 'pastecheck') return runCheck(act, el)
    else if (act === 'pastekeys') {
      const text = el.closest('[data-keybox]').querySelector('[data-x=keys]').value.trim()
      if (!text) return
      state.keyText[el.dataset.scr] = { at: new Date().toISOString(), text: text.slice(0, 40000) }
    } else if (act === 'addfilm') {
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
    else if (act === 'swap' && f && el.value) {
      lockWeek(f, el.dataset.pl, playlistKeys(el.dataset.pl).map((k) => (k === el.dataset.key ? el.value : k)))
    } else if (act === 'addtrailer' && f && el.value) {
      const keys = playlistKeys(el.dataset.pl)
      const rel = (k) => (ctx.trailers.find((t) => t.key === k) || {}).releaseDate || ''
      // keep the furthest-out-first order the playlist normally has
      let at = keys.findIndex((k) => rel(k) < rel(el.value))
      if (at === -1) at = keys.length
      keys.splice(at, 0, el.value)
      lockWeek(f, el.dataset.pl, keys)
    } else if (act === 'slottime') {
      const s = state.slots.find((x) => x.id === el.dataset.slot)
      if (s && el.value) s.time = el.value
    } else return
    render()
  })

  document.addEventListener('input', (ev) => {
    if (ev.target.id === 'noteBox') noteText = ev.target.value
    const field = ev.target.dataset && ev.target.dataset.calc
    if (field) {
      state.calc[field] = ev.target.value
      save()
      document.getElementById('calcOut').innerHTML = calcResult() // update in place so typing is not interrupted
    }
  })
  document.getElementById('undoBtn').addEventListener('click', () => {
    if (!undoStack.length) return
    state = JSON.parse(undoStack.pop())
    lastJson = ''
    render()
  })
  document.getElementById('refreshBtn').addEventListener('click', () => load(true))

  function runCheck(act, el) {
    const pl = playlistOf(el.dataset.pl)
    const id = checkKey(pl, el.dataset.scr)
    const box = el.closest('.dc')
    let res
    if (act === 'totalcheck') {
      const sec = U.parseDur(box.querySelector('[data-x=total]').value.trim().replace(/^(\d+:\d+:\d+)[:.]\d+$/, '$1'))
      if (sec == null) return (pasteOut[id] = 'Type it like 2:58:41'), render()
      res = PB.checkTotal(pl, sec)
      pasteOut[id] = res.ok ? 'This catches missing, extra and wrong clips. It can\'t see the order or the cues.' : ''
    } else {
      const p = PB.checkPaste(pl, box.querySelector('[data-x=paste]').value, knownClips().map((c) => c.cpl).concat(ctx.features.map((f) => f.cpl)))
      if (p.unreadable) return (pasteOut[id] = `<span class="status-bad">${esc(p.problems[0])}</span>`), render()
      const cues = pl.items.flatMap((it) => it.cues.map((c) => `${c.label} on ${it.label}`))
      res = { ok: p.ok, text: p.ok ? 'Every clip is there and in order' + (p.cuesSeen ? ', cues too' : '') : p.problems.join('. ') }
      pasteOut[id] = p.cuesSeen ? '' : `No cues in that text, so check these yourself: ${esc(cues.join(', '))}`
    }
    state.totals[id] = { ok: res.ok, text: res.text, sig: signature(pl) }
    render()
  }

  // drag a trailer onto another one to put it in that spot
  let dragging = null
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

  load(false)
})()
