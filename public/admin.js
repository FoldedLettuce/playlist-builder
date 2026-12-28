/* The admin pages. Nothing secret in here: every list comes from /manage/api and needs the login. app.js decides which page shows. */
window.PBAdmin = (function () {
  'use strict'
  const U = PB.util
  const BASE = '/manage'
  const self = { onChange: () => {} }
  let view = null // the element the current page draws in
  let page = ''
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const dl = (iso) => `${DOW[U.dow(iso)]} ${U.fmtShortDate(iso)}`
  const range = (a, b) => (a === b ? dl(a) : `${dl(a)} – ${dl(b)}`)
  const mdy = (iso) => iso.slice(5, 7) + '/' + iso.slice(8, 10) + '/' + iso.slice(0, 4)
  let plans = []

  async function api(path, opts) {
    const r = await fetch(BASE + '/api/' + path, Object.assign({ credentials: 'same-origin' }, opts))
    if (r.status === 401 && path !== 'login') {
      self.onChange('out')
      throw new Error('login')
    }
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status)
    return j
  }

  const head = (title, text, right) => `<div class="head mb-1"><h1>${title}</h1>${right ? `<div class="acts">${right}</div>` : ''}</div>${text ? `<p class="soft">${text}</p>` : ''}`

  self.check = async () => {
    const r = await fetch(BASE + '/api/session', { credentials: 'same-origin' }).catch(() => null)
    self.onChange(r && r.ok ? 'in' : r && r.status === 401 ? 'out' : 'off')
  }
  self.logout = () => fetch(BASE + '/api/logout', { method: 'POST', credentials: 'same-origin' })
  // next = the page that asked for the login
  self.login = (el, next) => {
    page = 'login'
    if (el.querySelector('#lf')) return
    el.innerHTML = `<form id="lf" class="login"><h1>Admin login</h1><label for="pw">Password</label><input type="password" class="form-control mb-3" id="pw" autocomplete="current-password">
      <button class="btn btn-primary">Log in</button><div class="text-danger mt-3" role="alert" id="loginErr"></div></form>`
    document.getElementById('pw').focus()
    document.getElementById('lf').addEventListener('submit', async (e) => {
      e.preventDefault()
      try {
        await api('login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: document.getElementById('pw').value }) })
        self.onChange('in', next && next !== 'login' ? next : 'trailers')
      } catch (err) {
        document.getElementById('loginErr').textContent = err.message
      }
    })
  }
  self.show = async (name, el, arg) => {
    // the builder repaints often, an admin page only when it was opened
    if (page === name + '/' + arg && el.firstElementChild === view) return
    page = name + '/' + arg
    const mine = page
    view = document.createElement('div')
    view.innerHTML = '<p class="soft">Loading…</p>'
    el.replaceChildren(view)
    try {
      if (name === 'trailers') await trailers()
      else if (name === 'rules') await rules(arg)
      else if (name === 'pc') await pc()
      else if (name === 'roadmap') await roadmap()
      else if (arg) await detail(arg)
      else {
        plans = await api('plans')
        if (page === mine) list()
      }
    } catch (e) {
      if (e.message !== 'login' && page === mine) view.innerHTML = `<div class="alert alert-danger">${esc(e.message)}</div>`
    }
  }

  // Called every minute by app.js and by the Refresh button. Only draws again when something is different, and what was open stays open.
  let shown = '' // the data on the page now
  const same = (d, quiet) => {
    const s = JSON.stringify(d)
    if (quiet && s === shown) return true
    shown = s
    return false
  }
  self.refresh = async () => {
    const mine = page
    if (!view || !view.isConnected) return
    const open = [...view.querySelectorAll('details')].map((x) => x.open)
    try {
      if (mine.startsWith('trailers/')) await trailers(true)
      else if (mine.startsWith('pc/')) await pc(true)
      else if (mine === 'history/') {
        const d = await api('plans')
        const box = document.getElementById('flt')
        if (page !== mine || !box || document.activeElement === box || JSON.stringify(d) === JSON.stringify(plans)) return
        plans = d
        list(box.value)
      }
      if (page === mine) view.querySelectorAll('details').forEach((x, i) => open[i] && (x.open = true))
    } catch (e) {
      // the next try is in a minute
    }
  }

  function list(filter) {
    const f = (filter || '').toLowerCase()
    const rows = plans
      .filter((p) => !f || (p.label + ' ' + p.playlists + ' ' + p.note).toLowerCase().includes(f))
      .map(
        (p) => `<tr class="plan-row" data-id="${p.id}"><td><a href="#history/${p.id}">#${p.id}</a></td><td class="nowrap">${esc(new Date(p.saved_at).toLocaleString())}</td><td>${esc(p.label)}${p.replaced_by ? ` <span class="badge badge-secondary">replaced by #${p.replaced_by}</span>` : ''}${p.note ? `<div class="sm soft">${esc(p.note)}</div>` : ''}</td>
        <td class="sm">${esc((p.playlists || '').split(' | ').join(', '))}</td>
        <td>${p.error_count ? `<span class="badge badge-danger">${p.error_count} error${p.error_count > 1 ? 's' : ''}</span> ` : ''}${p.warn_count ? `<span class="badge badge-warning">${p.warn_count} warn</span>` : ''}${!p.error_count && !p.warn_count ? '<span class="text-success">&#10003;</span>' : ''}</td></tr>`
      )
      .join('')
    view.innerHTML = `${head('Saved weeks', 'Every week ever saved. They can\'t be changed or deleted.', `<a class="btn btn-outline-secondary" href="${BASE}/api/export">Export all</a>`)}<input class="form-control mb-3" id="flt" aria-label="Filter" placeholder="Film, playlist name or SVW" value="${esc(filter || '')}">
      <table class="table table-sm table-bordered"><thead class="thead-light"><tr><th>ID</th><th>Saved</th><th>Week</th><th>Playlists</th><th>Flags</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="soft text-center py-4">Nothing saved yet. Save one on Plan.</td></tr>'}</tbody></table>`
    const inp = document.getElementById('flt')
    inp.addEventListener('input', () => {
      const pos = inp.selectionStart
      list(inp.value)
      const n = document.getElementById('flt')
      n.focus()
      n.setSelectionRange(pos, pos)
    })
    document.querySelectorAll('tr.plan-row').forEach((tr) => tr.addEventListener('click', () => (location.hash = 'history/' + tr.dataset.id)))
  }

  async function detail(id) {
    const d = await api('plans/' + id)
    const p = d.plan
    const flags = (p.flags || []).filter((f) => f.level !== 'info')
    const theater = p.theater
      .map(
        (g) => `<div class="mb-2"><b>${esc(range(g.from, g.to))}</b><table class="table table-sm table-bordered mb-0">
        <thead class="thead-light"><tr><th>Screen</th><th>Showtime</th><th>Film</th><th>Preshow starts</th><th>Show ends</th><th>Turnaround</th></tr></thead><tbody>
        ${g.shows
          .slice()
          .sort((a, b) => a.screen - b.screen || a.showtime.localeCompare(b.showtime))
          .map((s) => `<tr><td>Cinema ${s.screen}${s.swapped ? ' <span class="badge badge-warning">swapped</span>' : ''}</td><td class="mono">${U.fmt12(U.parseHM(s.showtime))}</td><td>${esc(s.film)}</td><td class="mono">${s.preshowStart}</td><td class="mono">${s.showEnd}</td><td class="${s.status === 'ok' ? 'text-success' : s.status === 'tight' ? 'text-warning' : 'text-danger'}">${s.gapMin == null ? '—' : s.gapMin + ' min'}</td></tr>`)
          .join('')}</tbody></table></div>`
      )
      .join('')
    const sched = [1, 2]
      .map((n) => {
        const es = p.schedule.filter((e) => e.screen === n)
        if (!es.length) return ''
        return `<div class="mb-3"><b>Cinema ${n}</b><table class="table table-sm table-bordered mb-0"><thead class="thead-light"><tr><th>Show (playlist)</th><th>Start date</th><th>Start time</th><th>Repeat next</th><th>Showtime</th><th>Feature starts</th><th>Feature ends</th><th>Show ends</th><th>Check</th></tr></thead><tbody>
        ${es.map((e) => `<tr><td>${esc(e.playlist)}</td><td>${mdy(e.startDate)}</td><td class="mono"><b>${e.startClock}</b></td><td>${e.extraDays || '—'}</td><td class="mono">${U.fmt12(U.parseHM(e.showtime))}</td><td class="mono">${e.featureStart}</td><td class="mono">${e.featureEnd}</td><td class="mono">${e.showEnd}</td><td class="${e.ok ? 'text-success' : 'text-danger'}">${e.ok ? '&#10003;' : esc(e.msg)}</td></tr>`).join('')}
        </tbody></table></div>`
      })
      .join('')
    const pls = p.playlists
      .map(
        (pl) => `<details class="card mb-2"><summary class="card-header py-2"><b>${esc(pl.name)}</b> <span class="soft sm">${esc(range(pl.start, pl.end))} · ${pl.rating} · ${pl.framing} · preshow ${U.fmtHMS(pl.preshowSec)} · ${pl.items.filter((i) => i.kind === 'trailer').length} trailers</span></summary>
        <div class="card-body"><table class="table table-sm table-bordered mb-0"><thead class="thead-light"><tr><th>#</th><th>Starts at</th><th>Clip</th><th>CPL</th><th>Length</th><th>Cues</th></tr></thead><tbody>
        ${pl.items.map((it) => `<tr class="${it.kind === 'feature' ? 'table-primary' : ''}"><td>${it.n}</td><td class="mono">${U.fmtTC(it.tc)}</td><td>${esc(it.label)}${it.note ? `<div class="sm soft">${esc(it.note)}</div>` : ''}</td><td class="cpl mono">${esc(it.cpl)}</td><td class="mono">${U.fmtHMS(it.runtimeSec)}</td><td>${it.cues.map((c) => `<span class="badge badge-dark">${esc(c.label)}</span>${c.at ? ' @ ' + U.fmtTC(c.at) : ''}`).join(' ')}</td></tr>`).join('')}
        </tbody></table></div></details>`
      )
      .join('')
    view.innerHTML = `<p><a href="#history">All saved weeks</a></p>
      <div class="d-flex align-items-start mb-3"><div><h1>Saved week #${d.id}</h1><div class="mt-1">${esc(d.label)}</div>
      <div class="sm soft">Saved ${esc(new Date(d.savedAt).toLocaleString())} ${d.fetchedAt ? ' with data from ' + esc(new Date(d.fetchedAt).toLocaleString()) : ''}${d.note ? ' · note: ' + esc(d.note) : ''}</div></div>
      <button class="btn btn-primary ml-auto" id="reopen">Open on Plan</button></div>
      ${flags.length ? `<div class="alert alert-warning py-2"><ul class="mb-0 pl-3">${flags.map((f) => `<li>${esc(f.level === 'error' ? 'ERROR: ' : '')}${esc(f.text)}</li>`).join('')}</ul></div>` : ''}
      <h2 class="mt-4 mb-2">Shows</h2>${theater}<h2 class="mt-4 mb-2">Schedule</h2>${sched}<h2 class="mt-4 mb-2">Playlists</h2>${pls}`
    document.getElementById('reopen').addEventListener('click', () => {
      try {
        localStorage.setItem('pb-state-v1', JSON.stringify(Object.assign({}, d.input, { reopened: true }))) // keeps its own dates
      } catch (e) {}
      location.hash = 'plan'
      location.reload()
    })
  }

  /* ------------------------------------------------------------ trailers */
  // The lists come from the script's last upload. The rules are edited here and the script picks them up on its next run.
  const ACTIONS = { MAP: 'Use this TMDB ID or date', IGNORE: 'Never download it', ALLOW: 'Download it anyway', KEEP: 'Never delete it' }
  async function trailers(quiet) {
    const d = await api('trailers')
    if (!page.startsWith('trailers') || same(d, quiet)) return
    const table = (name, extra) => {
      const t = d.tabs[name]
      if (!t || !t.rows.length) return '<div class="soft sm py-2">Nothing here.</div>'
      const width = Math.max(t.headers.length, ...t.rows.map((r) => r.length))
      const cells = (r) => Array.from({ length: width }, (_, i) => `<td class="sm" style="word-break:break-word">${esc(r[i] == null ? '' : r[i])}</td>`).join('')
      return `<div class="table-responsive"><table class="table table-sm table-bordered mb-0">${t.headers.length ? `<thead class="thead-light"><tr>${t.headers.map((h) => `<th>${esc(h)}</th>`).join('')}${extra ? '<th></th>' : ''}</tr></thead>` : ''}
        <tbody>${t.rows.map((r) => `<tr>${cells(r)}${extra ? `<td class="nowrap">${extra(r)}</td>` : ''}</tr>`).join('')}</tbody></table></div>`
    }
    const ruled = (slug, action) => d.rules.some((x) => x.slug === String(slug).toUpperCase() && x.action === action)
    const btn = (slug, action, text) =>
      ruled(slug, action)
        ? `<span class="text-success mr-2">${{ MAP: 'TMDB ID set', IGNORE: 'Ignored', ALLOW: 'Will download' }[action]} from the next run</span>`
        : action === 'MAP'
          ? `<a class="btn btn-sm btn-outline-primary mr-1" href="#rules/${esc(encodeURIComponent(slug))}">${text}</a>`
          : `<button class="btn btn-sm btn-outline-primary mr-1" data-rule="${action}" data-slug="${esc(slug)}">${text}</button>`
    // the script's guess is only a guess, so picking the film always goes through its TMDB ID
    const review = () => {
      const t = d.tabs['Needs Review']
      const rows = t ? t.rows.filter((x) => x[0]) : []
      if (!rows.length) return ''
      return `<section class="block"><h2>Which film is this?</h2><div class="lines">${rows.map((x) => `<div class="ln"><div class="grow"><div>${esc(x[2] || x[0])}?</div><div class="mono soft">${esc(x[1] || x[0])}</div></div><div class="nowrap">${btn(x[0], 'MAP', 'Pick the film')}${btn(x[0], 'IGNORE', 'Ignore')}</div></div>`).join('')}</div></section>`
    }
    const count = (name) => (d.tabs[name] ? d.tabs[name].rows.filter((r) => r.some((x) => x !== '') && !/:$/.test(r[0])).length : 0)
    const box = (name, title, open, extra) => (open ? `<section class="block"><h2>${title} <span class="soft font-weight-normal">${count(name)}</span></h2>${table(name, extra)}</section>` : `<details class="card mb-2"><summary class="card-header py-2"><b>${title}</b> <span class="soft">${count(name)}</span></summary><div class="card-body">${table(name, extra)}</div></details>`)
    const seen = d.scriptSeen ? `Script last ran ${esc(new Date(d.scriptSeen).toLocaleString())}` : 'The script has not checked in yet'
    if (!Object.keys(d.tabs).length) {
      view.innerHTML = `${head('Trailers')}<div class="alert alert-info">Nothing uploaded yet. The script sends its lists here on the first run after it is <a href="#pc">connected</a>. ${seen}.</div>`
      return
    }
    view.innerHTML = `${head('Trailers', `${seen}. Changes here apply on its next run.`)}
      ${review()}
      ${box('Download', 'To download', true)}${box('Delete', 'To delete', true)}
      ${box('Auto-Ignored', 'Skipped automatically', false, (r) => btn(r[0], 'ALLOW', 'Download anyway'))}
      ${box('Available', 'Available', false)}${box('Currently Downloaded', 'On the projectors', false)}${box('Special Ads', 'Special ads', false)}${box('Status', 'Status', false)}`
    view.querySelectorAll('[data-rule]').forEach((b) =>
      b.addEventListener('click', () => {
        if (b.dataset.rule === 'IGNORE' && !confirm(`Ignore ${b.dataset.slug}? No trailer of that film will be downloaded.`)) return
        saveRule('POST', { slug: b.dataset.slug, action: b.dataset.rule }).then((err) => (err ? alert(err) : trailers()))
      })
    )
  }

  /* ---------------------------------------------------------- theatre PC */
  async function pc(quiet) {
    const [d, pair] = await Promise.all([api('trailers'), api('pairing')])
    if (!page.startsWith('pc') || same([d, pair], quiet)) return
    const when = (t) => esc(new Date(t).toLocaleString())
    const way = pair.way
    const wayHtml = !way ? '' : `<div>${way.via === 'token' ? '<span class="text-success">&#10003;</span> Connected with the shared token from the .env files. ' : ''}<span class="sm soft">Last came in through <span class="mono">${esc(way.path)}</span>, ${when(way.at)}.${way.path === '/api/in-use' ? ' That is the old address, so the <span class="mono">/api/*</span> proxy rule is not working yet.' : ''}</span></div>`
    const pairHtml = `<div class="card mb-3" id="pairing"><div class="card-body">
      ${wayHtml}
      ${pair.pending.map((k) => `<div class="alert alert-warning py-2 mb-2"><b>${esc(k.name)}</b> wants to connect (${esc(k.ip)}, ${when(k.askedAt)}). Its code is <b class="mono" style="font-size:1.2rem">${k.code}</b>. Only approve it if Discord shows the same code.
        <button class="btn btn-sm btn-success ml-2" data-approve="${k.id}">Codes match, approve</button> <button class="btn btn-sm btn-outline-danger" data-unpair="${k.id}">Reject</button></div>`).join('')}
      ${pair.paired.map((k) => `<div><span class="text-success">&#10003;</span> Connected: <b>${esc(k.name)}</b> <span class="mono small">${k.code}</span> <span class="sm soft">${k.lastSeen ? 'last seen ' + when(k.lastSeen) : 'approved, connects on its next run'}</span> <button class="btn btn-sm btn-outline-danger ml-2" data-unpair="${k.id}">Disconnect</button></div>`).join('')}
      ${pair.open ? (pair.pending.length ? '' : way ? '<div class="sm soft">Open for a new computer to ask, for up to an hour. One that is already connected does not ask.</div>' : '<div class="sm soft">Waiting for the theatre PC to ask. It does that on its next run (every 15 minutes) and posts its code to Discord.</div>') : `<button class="btn btn-outline-secondary mt-1" data-pairopen>Pair a computer</button> <span class="sm soft">New computers can't ask right now. This opens it for an hour.</span>`}</div></div>`
    const wirePairing = () => {
      const go = async (method, body) => {
        try {
          await api('pairing', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        } catch (e) {
          alert(e.message)
        }
        pc()
      }
      view.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', () => go('POST', { approve: b.dataset.approve })))
      view.querySelectorAll('[data-pairopen]').forEach((b) => b.addEventListener('click', () => go('POST', { open: true })))
      view.querySelectorAll('[data-unpair]').forEach((b) => b.addEventListener('click', () => confirm('Remove this computer? It can\'t upload anymore until it is paired again.') && go('DELETE', { id: b.dataset.unpair })))
    }
    view.innerHTML = `${head('Theatre PC', d.scriptSeen ? `The script last ran ${when(d.scriptSeen)}.` : 'The script has not checked in yet.')}${pairHtml}`
    wirePairing()
  }

  /* --------------------------------------------------------------- rules */
  // returns the error text, or '' when it worked
  async function saveRule(method, body) {
    try {
      await api('rules', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      return ''
    } catch (e) {
      return e.message
    }
  }
  async function rules(slug, msg) {
    const d = await api('trailers')
    if (!page.startsWith('rules')) return
    view.innerHTML = `${head('Rules', 'What the trailer script does with a film. The slug is the first part of the DCP name. Changes apply on the next run.')}
      ${d.rulesReady ? '' : '<div class="alert alert-info">Your Slug Rules move over from the sheet on the next script run.</div>'}
      <form id="ruleForm" class="form-row align-items-end mb-2">
        <div class="col-md-3 mb-2"><label class="mb-0">Slug</label><input class="form-control" name="slug" value="${esc(slug || '')}"></div>
        <div class="col-md-3 mb-2"><label class="mb-0">What to do</label><select class="custom-select" name="action">${Object.keys(ACTIONS).map((a) => `<option value="${a}">${ACTIONS[a]}</option>`).join('')}</select></div>
        <div class="col-md-2 mb-2"><label class="mb-0">TMDB ID</label><input class="form-control" name="tmdb" inputmode="numeric"></div>
        <div class="col-md-2 mb-2"><label class="mb-0">Release date</label><input type="date" class="form-control" name="release"></div>
        <div class="col-md-2 mb-2"><label class="mb-0">Note</label><input class="form-control" name="note"></div>
        <div class="col-12"><button class="btn btn-primary">Save rule</button> <span class="text-danger ml-2" role="alert">${esc(msg || '')}</span></div></form>
      <div class="table-responsive mt-4"><table class="table table-sm table-bordered"><thead class="thead-light"><tr><th>Slug</th><th>What to do</th><th>TMDB ID</th><th>Release date</th><th>Note</th><th></th></tr></thead><tbody>${d.rules.map((x) => `<tr><td class="mono">${esc(x.slug)}</td><td>${esc(ACTIONS[x.action])}</td><td>${esc(x.tmdb)}</td><td>${esc(x.release)}</td><td>${esc(x.note)}</td><td><button class="btn btn-sm btn-outline-danger" data-unrule="${esc(x.action)}" data-slug="${esc(x.slug)}">Remove</button></td></tr>`).join('') || '<tr><td colspan="6" class="soft">No rules yet.</td></tr>'}</tbody></table></div>`
    const form = document.getElementById('ruleForm')
    if (slug) form.elements.tmdb.focus()
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const body = Object.fromEntries(new FormData(form))
      const err = await saveRule('POST', body)
      if (err) form.querySelector('[role=alert]').textContent = err
      else rules('')
    })
    view.querySelectorAll('[data-unrule]').forEach((b) => b.addEventListener('click', async () => confirm(`Remove the rule for ${b.dataset.slug}?`) && rules('', await saveRule('DELETE', { slug: b.dataset.slug, action: b.dataset.unrule }))))
  }

  async function roadmap() {
    const t = await (await fetch(BASE + '/api/roadmap', { credentials: 'same-origin' })).text()
    let html = ''
    let inList = false
    const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>')
    for (const line of t.split('\n')) {
      const h = line.match(/^(#{1,3})\s+(.*)/)
      const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/)
      if (inList && !li) {
        html += '</ul>'
        inList = false
      }
      if (h) html += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`
      else if (li) {
        if (!inList) {
          html += '<ul>'
          inList = true
        }
        html += `<li>${inline(li[1])}</li>`
      } else if (line.trim()) html += `<p>${inline(line)}</p>`
    }
    if (inList) html += '</ul>'
    if (page.startsWith('roadmap')) view.innerHTML = `<div style="max-width:80ch">${html}</div>`
  }

  return self
})()
