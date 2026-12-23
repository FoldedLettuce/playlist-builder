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
  let recent = [] // trailers of recently saved playlists, from /api/recent
  let noteText = ''
  let saveMsg = ''

  /* ---------------------------------------------------------------- state */
  function loadState() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_KEY))
      if (s && Array.isArray(s.films) && Array.isArray(s.slots)) {
        if (!s.calc) s.calc = newCalc()
        return s
      }
    } catch (e) {}
    return { films: [newFilm(), newFilm()], slots: JSON.parse(JSON.stringify(PB.DEFAULT_SLOTS)), slotsTouched: false, calc: newCalc() }
  }
  function save() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(state))
    } catch (e) {}
  }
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
      const r = await fetch('api/rows' + (force ? '?refresh=1' : ''), { credentials: 'same-origin' })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      meta = await r.json()
      ctx = PB.loadData(meta.rows)
      await loadRecent()
      document.getElementById('dataStatus').textContent =
        `${meta.source === 'sample' ? 'SAMPLE data' : 'Sheet'} · ${ctx.features.length} features · ${ctx.trailers.length} trailers · loaded ${new Date(meta.fetchedAt).toLocaleTimeString()}`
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
      const r = await fetch('api/recent?today=' + todayISO(), { credentials: 'same-origin' })
      if (r.ok) recent = (await r.json()).playlists || []
    } catch (e) {
      recent = []
    }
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
        ? `<div class="alert alert-warning py-2"><b>SAMPLE DATA.</b> Names and dates come from your real sheet, but every run length is a placeholder, so the times below are for testing only (and saving is switched off). Add the <span class="mono">Playlist Data</span> tab (see the prompt file), then set <span class="mono">dataSource: 'sheet'</span> in server.js.</div>`
        : ''
    const html = [
      filmsCard(),
      flagsHtml(plan),
      saveBar(plan),
      plan.schedule.length || plan.playlists.length ? theaterCard(plan) + playlistsCard(plan) + scheduleCard(plan) : emptyState(),
      dataNotes(),
      calcCard(),
    ].join('')
    document.getElementById('app').innerHTML = html
    restoreOpen()
    document.getElementById('footnote').innerHTML =
      `Feature starts <b>${CFG.leadMin}:00</b> after the posted showtime. Playlist start = showtime + ${CFG.leadMin}:00 − preshow length. Preshow aims for ${CFG.preshowIdealMin} min (${CFG.preshowMinMin} minimum). ` +
      `Each Projector Flat / Scope / F-200 cue pauses the playlist ${CFG.pauseSec}s and is counted. Turnaround target ≥ ${CFG.gapIdealMin} min, minimum ${CFG.gapHardMin} min. ` +
      `Short on time cuts trailers first (keeps one), then the late SV ad, then the last trailer, and never touches a playlist you edited. SV weeks start Monday and restart at the first Monday of the calendar year. A film can run at most ${CFG.maxRunDays} days.`
  }

  function saveBar(plan) {
    if (!plan.playlists.length) return ''
    const can = meta.canSave
    return `<div class="d-flex align-items-center mb-3">
      <input class="form-control form-control-sm mr-2" style="max-width:320px" id="noteBox" placeholder="Optional note for the history" value="${esc(noteText)}">
      <button class="btn btn-sm btn-success" data-act="save" ${can ? '' : 'disabled title="Saving is off while using sample data"'}>&#128190; Save this plan</button>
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
    const msg = document.getElementById('saveMsg')
    if (msg) msg.textContent = 'Saving…'
    try {
      const r = await fetch('api/plans', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: planLabel(lastPlan), note: noteText, input: state, plan: PB.summarize(lastPlan), fetchedAt: meta.fetchedAt }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status)
      saveMsg = `<span class="status-ok">&#10003; Saved as #${j.id}</span>`
      noteText = ''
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
        const cntSel = [0, 3, 4, 5, 6].map((n) => `<option value="${n}" ${f.trailerCount === n ? 'selected' : ''}>${n ? n + ' trailers' : 'trailers: auto'}</option>`).join('')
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
                <select class="custom-select custom-select-sm mb-1" data-act="rating" data-film="${f.id}">${ratingSel}</select>
                <select class="custom-select custom-select-sm" data-act="count" data-film="${f.id}">${cntSel}</select>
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
      <div class="d-flex align-items-center">
        <button class="btn btn-sm btn-outline-primary" data-act="addfilm">+ Add film</button>
        <details class="ml-4 small"><summary class="text-muted">Showtimes (default 3:30 / 4:00 / 6:30 / 7:00)</summary><div class="mt-2">${times}</div></details>
        ${state.slotsTouched ? `<a href="#" class="ml-3 small" data-act="resetslots">reset showtime picks</a>` : ''}
      </div>
    </div></div>`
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
    return `<details class="card mb-3" data-id="calc"><summary class="card-header py-2"><span class="section-title">5. Manual playlist calculator</span>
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
  function playlistsCard(plan) {
    const cards = plan.playlists
      .map((pl) => {
        const id = pl.id
        const builtOn = pl.screenList.map((n) => `<span class="badge badge-info mr-1">${scr(n)}</span>`).join('')
        const warns = pl.warnings.filter((w) => w.level !== 'info')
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
            return `<tr class="${rowCls}"><td>${i + 1}</td><td class="mono nowrap">${U.fmtTC(it.tc)}</td>
              <td>${esc(it.label)}${x}${it.note ? `<div class="small text-muted">${esc(it.note)}</div>` : ''}</td>
              <td class="cpl mono">${it.flight ? `Coke Flight ${esc(it.flight)} ad <span class="text-muted">(GEN or GPG)</span>` : it.cpl ? copyable(it.cpl) : '<span class="text-danger">?</span>'}</td>
              <td class="mono nowrap">${U.fmtHMS(it.runtime)}</td><td>${cues}</td></tr>`
          })
          .join('')
        return `<details class="card mb-2" data-id="${esc(id)}" ${warns.some((w) => w.level === 'error') ? 'open' : ''}>
          <summary class="card-header py-2 d-flex flex-wrap align-items-center">
            <span class="font-weight-bold mr-3">${copyable(pl.name)}</span>
            ${builtOn}
            <span class="text-muted small ml-2">${esc(rangeLabel(pl.start, pl.end))} · ${pl.rating} · ${pl.framing === 'F200' ? 'F-200' : pl.framing.toLowerCase()} · preshow ${U.fmtHMS(pl.preshowSec)} · ${pl.trailers.length} trailers · total ${U.fmtHMS(pl.totalTC)}</span>
            ${warns.length ? `<span class="badge badge-${warns.some((w) => w.level === 'error') ? 'danger' : 'warning'} ml-2">${warns.length} note${warns.length > 1 ? 's' : ''}</span>` : ''}
          </summary>
          <div class="card-body p-2">
            ${warns.map((w) => `<div class="small ${w.level === 'error' ? 'text-danger' : 'text-warning'}">&#9888; ${esc(w.text)}</div>`).join('')}
            ${trailerBanner(pl)}
            <div class="small text-muted mb-1">Build it on: ${pl.screenList.map((n) => `<a href="http://${CFG.screens[n].ip}" target="_blank" rel="noopener">${scr(n)} (${CFG.screens[n].ip})</a>`).join(' and ')}. Click a name to copy it.</div>
            <div class="table-responsive"><table class="table table-sm table-bordered bg-white mb-0">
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
              <div class="col-12 small text-muted">Swaps and deletes only change this SV week. Added clips go on every playlist of this film in this run and count at their length with no reframe pause, so use the same format as what plays around them.</div>
            </div>
          </div></details>`
      })
      .join('')
    return `<div class="card mb-3"><div class="card-body"><div class="section-title mb-2">3. Build these playlists <small class="text-muted font-weight-normal">(in Playback &gt; Edit, top to bottom)</small></div>${cards}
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
              <td class="${v.ok ? 'status-ok' : 'status-bad'}">${v.ok ? '&#10003; OK' : '&#10007; ' + esc(v.msg)}</td></tr>`
          })
          .join('')
        return `<div class="mb-3"><div class="font-weight-bold mb-1">${scr(n)} <a class="small font-weight-normal" href="http://${CFG.screens[n].ip}" target="_blank" rel="noopener">open GDC page</a></div>
          <div class="table-responsive"><table class="table table-sm table-bordered bg-white mb-0">
          <thead class="thead-light"><tr><th>Show (playlist)</th><th>Start date</th><th>Start time (24h)</th><th>Repeat on next</th><th>Posted showtime</th><th>Feature starts</th><th>Feature ends</th><th>Show ends</th><th>Check</th></tr></thead>
          <tbody>${rows}</tbody></table></div></div>`
      })
      .join('')
    return `<div class="card mb-3"><div class="card-body"><div class="section-title mb-1">4. Schedule it <small class="text-muted font-weight-normal">(Playback &gt; Schedule &gt; New. Repeat More, "Everyday")</small></div>
      <div class="small text-muted mb-2">Set the seconds exactly as shown. Then check the week view once everything's in.</div>${groups}</div></div>`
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
    if (['feature', 'start', 'end', 'rating', 'count', 'slottime', 'swap', 'addtrailer'].includes(act)) return // handled on change
    ev.preventDefault()
    if (act === 'save') return savePlan()
    saveMsg = ''
    const f = filmOf(el.dataset.film)
    if (act === 'addfilm') {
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
    else if (act === 'count' && f) {
      f.trailerCount = parseInt(el.value, 10) || 0
      if (f.trailerCount) mondaysOf(f).forEach((m) => (f.weeks[m] = { mode: 'auto' })) // asking for a number of trailers means fresh automatic picks
    } else if (act === 'swap' && f && el.value) {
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
  document.getElementById('refreshBtn').addEventListener('click', () => load(true))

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
