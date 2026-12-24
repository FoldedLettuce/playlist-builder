/*
 * Playlist & schedule engine.
 * Pure logic, no DOM and no network. Runs in the browser (window.PB) and in Node (require).
 *
 * Big rules baked in (all from the theatre manual + Liam's notes):
 *  - Feature (the film itself) starts EXACTLY leadMin (10) minutes after the posted showtime.
 *  - Playlist start time = showtime + 10:00 - (preshow length, including 10s reframe pauses).
 *  - Trailers: same rating or below, never the film itself, soonest-releasing N are picked
 *    (release >= first day of the playlist) and then played furthest-out first. A film that is
 *    also playing in the theatre (same rating or lower) always gets its trailer, released or not.
 *    The preshow aims for 30 minutes (25 minimum, 35 soft ceiling).
 *  - Playlists are named "SVW## Title" and split at SV week boundaries (Monday) and whenever
 *    an ad changes mid week (suffix .5, .6, ...).
 *  - Short on time (after any swap): trailers are cut down to one to get back to 15 min. Under 5 min the late SV ad
 *    goes too, then the last trailer. A hand-edited playlist is never cut unless you ask for it.
 *  - Theatre swaps if turnaround < 15 min, 5 min is the hard minimum, otherwise flag it.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.PB = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'

  const RATINGS = ['G', 'PG', 'PG-13', 'R', 'NC-17']

  const DEFAULT_SLOTS = [
    { id: 'S1', time: '15:30', screen: 1, block: 0 },
    { id: 'S2', time: '16:00', screen: 2, block: 0 },
    { id: 'S3', time: '18:30', screen: 1, block: 1 },
    { id: 'S4', time: '19:00', screen: 2, block: 1 },
  ]

  const DEFAULT_CFG = {
    leadMin: 10, // feature starts this long after the posted showtime
    maxRunDays: 7, // never schedule a film for more than this many days (bookings aren't known past that)
    gapIdealMin: 15, // ideal minimum between a show ending and the next preshow starting
    gapHardMin: 5, // absolute minimum turnaround
    preshowMinMin: 25, // shortest preshow that still counts as on target
    preshowIdealMin: 30, // the number the picker aims for (3:30 show starts at 3:10, feature at 3:40)
    preshowMaxMin: 35, // soft ceiling, going over is fine and is never warned about (turnaround warnings still apply)
    trailerRange: [2, 7],
    pauseSec: 10, // every Projector Flat / Scope / F-200 cue pauses the playlist this long
    blackStartSec: 60,
    blackEndSec: 5,
    defaultPreshowSec: 31, // only used if the sheet has no PRESHOW row
    defaultRatingCardSec: 6, // only used if the sheet has no RATING_CARD row
    toleranceSec: 0.5,
    timeZone: 'America/Chicago', // the theatre, GDC shows key times in UTC
    screens: {
      1: { name: 'Cinema 1', ip: '10.0.0.187', kdm: 'B15262' }, // kdm = the GDC server serial keys are made for
      2: { name: 'Cinema 2', ip: '10.0.0.188', kdm: 'B15074' },
    },
    names: { blackStart: 'Black MOS 1min', blackEnd: 'Black MOS 5sec' },
  }

  /* ---------------------------------------------------------------- utils */
  const pad = (n) => String(n).padStart(2, '0')

  function normRating(r) {
    if (r == null) return ''
    const s = String(r).trim().toUpperCase().replace(/\s+/g, '')
    if (s === 'PG13') return 'PG-13'
    if (s === 'NC17') return 'NC-17'
    return s
  }
  const rank = (r) => RATINGS.indexOf(normRating(r))

  function parseDate(v) {
    if (v == null || v === '') return null
    if (v instanceof Date) return v.toISOString().slice(0, 10)
    const s = String(v).trim()
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
    if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/)
    if (m) {
      let y = +m[3]
      if (y < 100) y += 2000
      return `${y}-${pad(m[1])}-${pad(m[2])}`
    }
    return null
  }
  const dayNum = (iso) => {
    const [y, m, d] = iso.split('-').map(Number)
    return Math.round(Date.UTC(y, m - 1, d) / 86400000)
  }
  const fromDayNum = (n) => new Date(n * 86400000).toISOString().slice(0, 10)
  const addDays = (iso, n) => fromDayNum(dayNum(iso) + n)
  const dow = (iso) => new Date(dayNum(iso) * 86400000).getUTCDay() // 0 = Sun
  const mondayOf = (iso) => addDays(iso, -((dow(iso) + 6) % 7))
  const daysBetween = (a, b) => dayNum(b) - dayNum(a)
  function dateRange(a, b) {
    const out = []
    for (let d = a; d <= b; d = addDays(d, 1)) out.push(d)
    return out
  }

  // SV week: weeks start Monday. Week 1 = first Monday of the calendar year (of that Monday).
  // Check: Mon 2026-11-23 => SVW47.
  function svWeek(iso) {
    const mon = mondayOf(iso)
    const y = +mon.slice(0, 4)
    const jan1 = `${y}-01-01`
    const firstMon = addDays(jan1, (8 - dow(jan1)) % 7)
    return 1 + daysBetween(firstMon, mon) / 7
  }

  function parseDur(v) {
    if (v == null || v === '') return null
    if (typeof v === 'number') return isFinite(v) ? v : null
    const s = String(v).trim()
    if (/^-?\d+(\.\d+)?$/.test(s)) return parseFloat(s)
    const m = s.match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/)
    if (m) return +(m[1] || 0) * 3600 + +m[2] * 60 + parseFloat(m[3])
    return null
  }
  const parseHM = (s) => {
    const m = String(s).match(/^(\d{1,2}):(\d{2})/)
    return m ? +m[1] * 3600 + +m[2] * 60 : null
  }
  const hms = (sec) => {
    const s = Math.round(sec)
    return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60]
  }
  const fmtHMS = (sec) => {
    const [h, m, s] = hms(sec)
    return `${h}:${pad(m)}:${pad(s)}`
  }
  const fmtTC = (sec) => {
    const [h, m, s] = hms(sec)
    return `${pad(h)}:${pad(m)}:${pad(s)}`
  }
  const fmtClock = (sec) => fmtTC(((Math.round(sec) % 86400) + 86400) % 86400)
  function fmt12(sec, withSec) {
    const [h, m, s] = hms(((Math.round(sec) % 86400) + 86400) % 86400)
    const h12 = h % 12 === 0 ? 12 : h % 12
    return `${h12}:${pad(m)}${withSec ? ':' + pad(s) : ''} ${h < 12 ? 'AM' : 'PM'}`
  }
  const fmtMin = (sec) => {
    const m = Math.round(sec / 60)
    return `${m} min`
  }
  const fmtShortDate = (iso) => {
    const [, m, d] = iso.split('-')
    return `${+m}/${+d}`
  }

  const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  const sameTitle = (a, b) => {
    const x = normTitle(a)
    const y = normTitle(b)
    if (!x || !y) return false
    return x === y || (Math.min(x.length, y.length) >= 6 && (x.startsWith(y) || y.startsWith(x)))
  }

  const normFormat = (f) => {
    const s = String(f || '').trim().toUpperCase().replace(/[\s_]+/g, '')
    if (s === 'S' || s === 'SCOPE') return 'SCOPE'
    if (s === 'F' || s === 'FLAT') return 'FLAT'
    if (s === 'F-200' || s === 'F200') return 'F200'
    return ''
  }

  /* ----------------------------------------------------------- data load */
  /**
   * rawRows: array of objects keyed by the "Playlist Data" tab header names.
   * Returns ctx used by buildPlan.
   */
  const KDM_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/ // theatre local time, so plain string compare works

  // Every show needs a key for that exact CPL, made for the server of the screen it plays on (after any theatre swap),
  // and valid from the feature's start to its end.
  /** What is wrong with the key for one show, or null when a key covers it. from and to are 'YYYY-MM-DD HH:MM'. */
  function keyIssue(ctx, cfg, cplName, screenNo, from, to) {
    if (!ctx.kdmListed) return null
    const cpl = cplName.toLowerCase()
    const screen = cfg.screens[screenNo]
    const all = ctx.kdms.filter((k) => k.cpl.toLowerCase() === cpl)
    const mine = all.filter((k) => k.server === screen.kdm)
    const covers = (k) => k.from <= from && k.to >= to
    if (mine.some(covers)) return null
    const where = `${screen.name} (${screen.kdm})`
    if (mine.length) return `No valid key for ${where} at these times (keys on file run ${[...new Set(mine.map((k) => `${k.from} to ${k.to}`))].sort().join(', ')})`
    if (all.some(covers)) return `No key for ${where}, only the other server has a valid one`
    const slug = cpl.split('_')[0]
    const other = ctx.kdms.some((k) => k.cpl.toLowerCase() !== cpl && k.cpl.toLowerCase().split('_')[0] === slug)
    return `No key for ${cplName} on ${where}` + (other ? ' (there are keys for a different version of this film)' : '')
  }
  const stamp = (day, sec) => `${addDays(day, Math.floor(sec / 86400))} ${fmtClock(sec % 86400).slice(0, 5)}`

  function checkKeys(ctx, cfg, days, flag) {
    const found = new Map()
    for (const dp of days) {
      for (const s of dp.shows) {
        const text = keyIssue(ctx, cfg, s.film.feature.cpl, s.screen, stamp(dp.day, s.featureStart), stamp(dp.day, Math.ceil(s.featureEnd)))
        if (!text) continue
        const id = `${s.pl.name}|${text}`
        if (!found.has(id)) found.set(id, { text, pl: s.pl, shows: [] })
        found.get(id).shows.push(`${fmtShortDate(dp.day)} ${fmt12(s.showSec)}`)
      }
    }
    for (const f of found.values()) {
      const more = f.shows.length > 4 ? ` and ${f.shows.length - 4} more` : ''
      const text = `${f.text}. Affects ${f.shows.slice(0, 4).join(', ')}${more}`
      f.pl.warnings.push({ level: 'error', kind: 'keys', text })
      flag('error', `${f.pl.name}: ${text}`)
    }
  }

  /** Every single show of these schedule entries, first to last. from and to are theatre time, feature start to feature end. */
  function showTimes(entries) {
    return entries
      .flatMap((e) => dateRange(e.startDate, e.endDate).map((day) => ({ day, showSec: e.showtimeSec, from: stamp(day, e.featureStartSec), to: stamp(day, Math.ceil(e.featureEndSec)) })))
      .sort((a, b) => a.from.localeCompare(b.from))
  }
  /** The shows no key covers from start to end. Two keys that follow each other are fine as long as every show fits in one. */
  const keyGaps = (keys, shows) => shows.filter((s) => !keys.some((k) => k.from <= s.from && k.to >= s.to))

  // Every clip has to be on the projector of each screen the playlist is built on (after any theatre swap).
  // Clips the script did not report on (typed in by hand, older data) are left alone.
  function checkContent(ctx, cfg, playlists, flag) {
    for (const pl of playlists)
      for (const n of [...pl.screens].sort()) {
        const miss = pl.items.filter((it) => {
          const c = ctx.clips.get(it.cpl)
          return c && c.on && !c.on.includes(n)
        })
        if (!miss.length) continue
        const level = miss.some((it) => it.kind === 'feature') ? 'error' : 'warn'
        const text = `Not on ${cfg.screens[n].name} yet: ${miss.map((it) => it.label).join(', ')}`
        pl.warnings.push({ level, kind: 'content', text })
        flag(level, `${pl.name}: ${text}`)
      }
  }

  function loadData(rawRows) {
    const warnings = []
    const rows = rawRows.map((r, i) => {
      const o = { _row: i + 2 }
      for (const k in r) o[String(k).trim().toLowerCase().replace(/[\s-]+/g, '_')] = r[k]
      return o
    })
    const features = []
    const trailerMap = new Map()
    const ads = []
    const kdms = []
    const ingest = [] // what the script says still has to be ingested
    const clips = new Map() // cpl -> { runtime, on } (on = screens that have it, null = not reported)
    let kdmListed = false // true once the trailer script reports its keys, so older data never raises false alarms
    const ROLES = ['SV_EARLY', 'SV_LATE', 'COKE', 'CHEVY', 'MARQUEE', 'PRESHOW', 'RATING_CARD']

    rows.forEach((r, order) => {
      const role = String(r.role || '').trim().toUpperCase().replace(/[\s-]+/g, '_')
      if (!role) return
      const cpl = String(r.cpl_name || '').trim()
      if (role === 'KDM') {
        kdmListed = true
        const from = String(r.start_date || '').trim()
        const to = String(r.end_date || '').trim()
        if (KDM_TIME.test(from) && KDM_TIME.test(to)) kdms.push({ cpl, from, to, server: String(r.notes || '').trim() })
        else if (from || to) warnings.push(`Row ${r._row}: KDM "${cpl}" has unreadable dates, ignored`)
        return
      }
      const on = String(r.on_screens || '').split(',').map((x) => parseInt(x, 10)).filter(Boolean)
      if (role === 'INGEST') {
        if (cpl) ingest.push({ cpl, title: String(r.title || ''), notes: String(r.notes || ''), on })
        return
      }
      const runtime = parseDur(r.runtime_sec)
      if (cpl) clips.set(cpl, { runtime, on: on.length ? on : null })
      const format = normFormat(r.format)
      if (role !== 'FEATURE' && role !== 'TRAILER' && !ROLES.includes(role)) {
        warnings.push(`Row ${r._row}: unknown role "${r.role}" ignored`)
        return
      }
      if (!cpl) {
        warnings.push(`Row ${r._row}: ${role} has no cpl_name, skipped`)
        return
      }
      if (runtime == null) warnings.push(`Row ${r._row}: ${role} "${cpl}" has no runtime_sec`)

      if (role === 'FEATURE') {
        features.push({
          key: cpl,
          title: String(r.title || cpl).trim(),
          rating: normRating(r.rating),
          framing: format || 'SCOPE',
          cpl,
          runtime,
          ffec: parseDur(r.ffec_sec),
          openDate: parseDate(r.release_date),
          notes: r.notes || '',
        })
      } else if (role === 'TRAILER') {
        const key = normTitle(r.title)
        const ver = String(r.version || '').trim()
        const vnum = parseInt((ver.match(/\d+/) || ['0'])[0], 10)
        const variant = format === 'SCOPE' ? 'scope' : format === 'FLAT' ? 'flat' : null
        if (!variant) {
          warnings.push(`Row ${r._row}: TRAILER "${cpl}" needs format SCOPE or FLAT`)
          return
        }
        const mapKey = `${key}#${vnum}`
        let t = trailerMap.get(mapKey)
        if (!t) {
          t = {
            key,
            title: String(r.title).trim(),
            version: ver,
            vnum,
            rating: normRating(r.rating),
            rank: rank(r.rating),
            releaseDate: parseDate(r.release_date),
            order,
            scope: null,
            flat: null,
          }
          trailerMap.set(mapKey, t)
        }
        t[variant] = { cpl, runtime }
      } else {
        const rl = String(r.rating || '').trim()
        const ratings =
          !rl || rl.toUpperCase() === 'ALL'
            ? null
            : rl.split(/[,\s]+/).filter(Boolean).map(normRating)
        ads.push({
          role,
          format: format === 'F200' ? 'FLAT' : format || 'ANY',
          ratings,
          start: parseDate(r.start_date),
          end: parseDate(r.end_date),
          cpl,
          runtime,
          onlyFor: r.only_for_title ? String(r.only_for_title) : null,
          exceptFor: String(r.except_titles || '').split(/[,|]/).map((x) => x.trim()).filter(Boolean),
          notes: r.notes || '',
          order,
        })
      }
    })

    // one trailer per film: keep the highest version number
    const best = new Map()
    for (const t of trailerMap.values()) {
      const cur = best.get(t.key)
      if (!cur || t.vnum > cur.vnum || (t.vnum === cur.vnum && t.order > cur.order)) best.set(t.key, t)
    }
    const trailers = [...best.values()].sort((a, b) => a.order - b.order)
    features.sort((a, b) => (b.openDate || '').localeCompare(a.openDate || '') || a.title.localeCompare(b.title))
    return { features, trailers, ads, warnings, kdms, kdmListed, ingest, clips }
  }

  /* ------------------------------------------------------------- ad lookup */
  function findAd(ctx, role, date, rating, wantFmt, title) {
    const c = ctx.ads.filter(
      (a) =>
        a.role === role &&
        (!a.start || a.start <= date) &&
        (!a.end || a.end >= date) &&
        (a.format === 'ANY' || a.format === wantFmt) &&
        (!a.ratings || a.ratings.includes(rating)) &&
        (!a.onlyFor || sameTitle(a.onlyFor, title)) &&
        !a.exceptFor.some((x) => sameTitle(x, title))
    )
    if (!c.length) return { ad: null, ambiguous: [] }
    const key = (a) => [a.onlyFor ? 1 : 0, a.format === wantFmt ? 1 : 0, a.ratings ? 1 : 0, a.start || '']
    const cmp = (a, b) => {
      const ka = key(a)
      const kb = key(b)
      for (let i = 0; i < ka.length; i++) {
        if (ka[i] > kb[i]) return -1
        if (ka[i] < kb[i]) return 1
      }
      return b.order - a.order
    }
    c.sort(cmp)
    const ambiguous = c
      .slice(1)
      .filter((o) => JSON.stringify(key(o)) === JSON.stringify(key(c[0])) && o.cpl !== c[0].cpl)
    return { ad: c[0], ambiguous }
  }

  function adsOnDay(ctx, film, date) {
    const want = film.framing === 'SCOPE' ? 'SCOPE' : 'FLAT'
    const r = film.rating
    const t = film.title
    return {
      early: findAd(ctx, 'SV_EARLY', date, r, 'SCOPE', t),
      late: findAd(ctx, 'SV_LATE', date, r, 'SCOPE', t),
      coke: findAd(ctx, 'COKE', date, r, want, t),
      chevy: findAd(ctx, 'CHEVY', date, r, want, t),
      marquee: findAd(ctx, 'MARQUEE', date, r, want, t),
      preshow: findAd(ctx, 'PRESHOW', date, r, want, t),
      card: findAd(ctx, 'RATING_CARD', date, r, want, t),
    }
  }
  // The SV ads for a new week usually land Wednesday night. Until then the last known pair of that rating stands in, so
  // there is a DRAFT to look at. It is never a real playlist: the missing ad stays an error until the real one shows up.
  function standIn(ctx, role, date, rating) {
    return (
      ctx.ads
        .filter((a) => a.role === role && !a.onlyFor && a.runtime != null && a.start && a.start < date && (!a.ratings || a.ratings.includes(rating)))
        .sort((a, b) => b.start.localeCompare(a.start))[0] || null
    )
  }

  const adSig = (res) =>
    Object.keys(res)
      .map((k) => (res[k].ad ? res[k].ad.cpl : '-'))
      .join('|')

  /* ------------------------------------------------------------- trailers */
  function eligibleTrailers(ctx, film) {
    const fk = film.framing === 'SCOPE' ? 'scope' : 'flat'
    return ctx.trailers.filter((t) => t.rank !== -1 && t.rank <= film.rank && t[fk] && !sameTitle(t.title, film.title))
  }

  /**
   * extra.promo = titles of the other films playing in the theatre during this playlist (same rating or lower).
   * Their trailers are always included, whatever their release date.
   * film.trailerKeys = a hand-picked list (play order). It replaces the automatic pick when it still has usable entries.
   * An empty list means no trailers on purpose.
   */
  // Most worth keeping first: films also playing here, then upcoming same rating, upcoming lower, released same, released lower.
  function keepOrder(list, film, segStart, promoTitles) {
    const group = (t) => {
      if (promoTitles.some((p) => sameTitle(t.title, p))) return 0
      const up = t.releaseDate && t.releaseDate >= segStart
      return (up ? 1 : 3) + (rank(t.rating) < film.rank ? 1 : 0)
    }
    return list
      .map((t, i) => ({ t, i, g: group(t), d: t.releaseDate || '' }))
      .sort((a, b) => a.g - b.g || (a.g >= 3 ? b.d.localeCompare(a.d) : a.d.localeCompare(b.d)) || b.i - a.i)
      .map((x) => x.t)
  }

  function pickTrailers(ctx, film, segStart, n, extra) {
    extra = extra || {}
    const fk = film.framing === 'SCOPE' ? 'scope' : 'flat'
    const cands = eligibleTrailers(ctx, film).filter((t) => !film.exclude.has(t.key))
    const toItem = (t, flags) =>
      Object.assign(
        {
          key: t.key,
          title: t.title,
          version: t.version,
          rating: t.rating,
          releaseDate: t.releaseDate,
          cpl: t[fk].cpl,
          runtime: t[fk].runtime,
          backfill: false,
          lower: false,
          promo: false,
          picked: false,
        },
        flags
      )

    const wanted = Array.isArray(film.trailerKeys) ? film.trailerKeys : []
    let dropped = []
    if (wanted.length) {
      const byKey = new Map(cands.map((t) => [t.key, t]))
      const list = []
      for (const k of wanted) {
        const t = byKey.get(k)
        if (t && !list.some((x) => x.key === k)) list.push(toItem(t, { picked: true }))
        else if (!t) dropped.push(k)
      }
      if (list.length) return { list, available: cands.length, custom: true, dropped }
    } else if (Array.isArray(film.trailerKeys)) return { list: [], available: cands.length, custom: true, dropped } // you deleted them all

    const isUp = (t) => t.releaseDate && t.releaseDate >= segStart
    const soonest = (a, b) => a.releaseDate.localeCompare(b.releaseDate) || a.order - b.order
    const recent = (a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || '') || b.order - a.order
    const promoTitles = extra.promo || []
    const isPromo = (t) => promoTitles.some((p) => sameTitle(t.title, p))
    const promoList = cands.filter(isPromo).sort((a, b) => (a.releaseDate || '').localeCompare(b.releaseDate || '') || a.order - b.order)
    const rest = cands.filter((t) => !isPromo(t))
    // Pools in priority order: same-rating upcoming, lower-rating upcoming,
    // then (only if we have to) already-released same-rating, already-released lower-rating.
    const pools = [
      { list: rest.filter((t) => t.rank === film.rank && isUp(t)).sort(soonest), backfill: false },
      { list: rest.filter((t) => t.rank < film.rank && isUp(t)).sort(soonest), backfill: false },
      { list: rest.filter((t) => t.rank === film.rank && !isUp(t)).sort(recent), backfill: true },
      { list: rest.filter((t) => t.rank < film.rank && !isUp(t)).sort(recent), backfill: true },
    ]
    // trailers of the other films showing here always go in and never get cut by the count
    const chosen = promoList.map((t) => ({ t, backfill: false, promo: true }))
    for (const p of pools) for (const t of p.list) if (chosen.length < n) chosen.push({ t, backfill: p.backfill, promo: false })
    // asc by release then reverse => furthest-out first, ties flip sheet order
    chosen.sort(
      (a, b) =>
        (a.t.releaseDate || '').localeCompare(b.t.releaseDate || '') || a.t.order - b.t.order
    )
    chosen.reverse()
    return {
      list: chosen.map(({ t, backfill, promo }) => toItem(t, { backfill, promo, lower: !promo && t.rank < film.rank })),
      available: cands.length,
      custom: false,
      dropped,
    }
  }

  /* ----------------------------------------------------------- playlists */
  /**
   * Every clip has a slot id (black_start, sv_early, sv_late, coke, chevy, trailer, marquee, preshow, card, feature,
   * black_end, extra). film.removed lists slots you took out by hand, seg.trim.dropLate is the short on time cut.
   * film.extras are clips you added by hand: { id, label, cpl, runtime, where }.
   * When the clip that normally carries a cue is gone, the cue moves to the next clip that can carry it.
   */
  const WAITING = 'not here yet'
  const EXTRA_SPOTS = {
    start: 'Before the SV ads',
    before_trailers: 'Before the trailers',
    after_trailers: 'After the trailers',
    before_feature: 'Right before the feature',
    after_feature: 'After the feature',
  }
  function assemble(ctx, cfg, film, seg, trailers) {
    const warnings = seg.warnings.map((w) => Object.assign({}, w))
    const items = []
    const removed = [] // clips that would be here if they were not taken out
    const trim = seg.trim || {}
    const add = (o) => {
      const byHand = film.removed.has(o.slot)
      if (byHand || (o.slot === 'sv_late' && trim.dropLate)) {
        removed.push({ slot: o.slot, label: o.label, auto: !byHand })
        return null
      }
      const it = Object.assign({ cues: [], note: '' }, o)
      if (it.runtime == null || isNaN(it.runtime)) {
        warnings.push({ level: 'error', kind: 'timing', text: `No runtime for "${it.cpl || it.label}", so times are NOT reliable` })
        it.runtime = 0
        it.missing = true
      }
      items.push(it)
      return it
    }
    const extras = (where) =>
      film.extras
        .filter((x) => x.where === where)
        .forEach((x) => add({ kind: 'extra', slot: 'extra', extraId: x.id, where, label: x.label, cpl: x.cpl, runtime: x.runtime, note: 'Added by hand' }))
    const cue = (it, label, at) =>
      it.cues.push({ label, at: at || 0, pause: /^Projector /.test(label) ? cfg.pauseSec : 0 })
    const A = seg.ads
    const flat = film.framing !== 'SCOPE'

    add({ kind: 'black', slot: 'black_start', label: 'Black MOS 1min', cpl: cfg.names.blackStart, runtime: cfg.blackStartSec })
    extras('start')
    let draft = false
    for (const [res, role, slot, label] of [[A.early, 'SV_EARLY', 'sv_early', 'SV ad (early)'], [A.late, 'SV_LATE', 'sv_late', 'SV ad (late)']]) {
      const est = res.ad ? null : standIn(ctx, role, seg.start, film.rating)
      if (res.ad) add({ kind: 'sv', slot, label, cpl: res.ad.cpl, runtime: res.ad.runtime })
      else if (est && add({ kind: 'sv', slot, label, cpl: `(${WAITING})`, runtime: est.runtime, waiting: true, note: `DRAFT, uses the length of ${est.cpl}` })) draft = true
    }
    const afterSv = items.length // first clip that plays in the film's own framing
    let coke = null
    if (A.coke.ad) {
      const flight = (/-FLT(\d+)-/i.exec(A.coke.ad.cpl) || [])[1] || ''
      coke = add({ kind: 'coke', slot: 'coke', label: flight ? `Coke Flight ${flight} ad` : 'Coke ad', flight, cpl: A.coke.ad.cpl, runtime: A.coke.ad.runtime })
      if (coke) cue(coke, 'Coke')
    }
    let chevy = null
    if (A.chevy.ad) chevy = add({ kind: 'chevy', slot: 'chevy', label: 'Chevy ad', cpl: A.chevy.ad.cpl, runtime: A.chevy.ad.runtime })
    extras('before_trailers')
    const trItems = trailers.map((t, i) =>
      add({
        kind: 'trailer',
        slot: 'trailer',
        label: `Trailer ${i + 1}: ${t.title}`,
        cpl: t.cpl,
        runtime: t.runtime,
        trailerKey: t.key,
        promo: !!t.promo,
        note: `${t.rating || 'NR'} · opens ${t.releaseDate ? fmtShortDate(t.releaseDate) : '?'}${t.promo ? ' · also playing in the theatre' : ''}${t.backfill ? ' · already released' : ''}${t.lower ? ' · lower rating, not enough same-rating' : ''}`,
      })
    )
    extras('after_trailers')
    let marquee = null
    if (A.marquee.ad) marquee = add({ kind: 'marquee', slot: 'marquee', label: 'Marquee ad (last trailer)', cpl: A.marquee.ad.cpl, runtime: A.marquee.ad.runtime })
    const trailersCue = chevy || trItems[0] || marquee
    if (trailersCue) cue(trailersCue, 'Trailers')

    const pre = add({
      kind: 'preshow',
      slot: 'preshow',
      label: 'DeSimone PreShow',
      cpl: A.preshow.ad ? A.preshow.ad.cpl : `(DeSimone PreShow ${flat ? 'flat' : 'scope'})`,
      runtime: A.preshow.ad ? A.preshow.ad.runtime : cfg.defaultPreshowSec,
    })
    if (pre && !A.preshow.ad) warnings.push({ level: 'warn', text: `No PRESHOW row in the sheet, assumed ${cfg.defaultPreshowSec}s` })
    const card = add({
      kind: 'card',
      slot: 'card',
      label: `Rating card ${film.rating}`,
      cpl: A.card.ad ? A.card.ad.cpl : `(${film.rating} rating card ${flat ? 'flat' : 'scope'})`,
      runtime: A.card.ad ? A.card.ad.runtime : cfg.defaultRatingCardSec,
    })
    if (card && !A.card.ad) warnings.push({ level: 'warn', text: `No ${film.rating} RATING_CARD row in the sheet, assumed ${cfg.defaultRatingCardSec}s` })
    extras('before_feature')
    const feat = add({ kind: 'feature', slot: 'feature', label: film.title, cpl: film.feature.cpl, runtime: film.feature.runtime })
    cue(pre || card || feat, 'Feature')
    if (flat) cue(items[afterSv], 'Projector Flat')
    if (film.framing === 'F200') cue(feat, 'Projector F-200', 0)
    if (film.feature.ffec != null && film.feature.ffec < feat.runtime) cue(feat, 'Credits', film.feature.ffec)
    else warnings.push({ level: 'warn', text: 'No FFEC marker time for the feature, so the Credits cue cannot be placed' })
    extras('after_feature')
    const b2 = add({ kind: 'black', slot: 'black_end', label: 'Black MOS 5sec', cpl: cfg.names.blackEnd, runtime: cfg.blackEndSec })
    items[0].cues.unshift({ label: 'Show Start - Scope', at: 0, pause: 0 })
    const lastClip = items[items.length - 1]
    cue(lastClip, 'Show End', b2 ? 0 : lastClip.runtime) // no closing black means it fires as the last clip ends

    // timeline: tc = playlist timecode (what GDC shows), wall = real elapsed time incl. reframe pauses
    let tc = 0
    let wall = 0
    for (const it of items) {
      const pause = it.cues.filter((c) => c.at === 0).reduce((s, c) => s + c.pause, 0)
      it.pause = pause
      wall += pause
      it.tc = tc
      it.wall = wall
      tc += it.runtime
      wall += it.runtime
    }
    const trailerSum = trItems.reduce((s, i) => s + i.runtime, 0)
    return {
      items,
      draft, // true while a stand in length is used for an SV ad
      removed,
      afterSec: tc - feat.tc - feat.runtime, // everything after the feature: clips you added plus the closing black
      warnings,
      trailers,
      preshowSec: feat.wall,
      featureTC: feat.tc,
      featureRuntime: feat.runtime,
      totalTC: tc,
      totalWall: wall,
      trailerSum,
      reliable: !items.some((i) => i.missing),
    }
  }

  /**
   * The backup playlist of a film: "PARTY Title". No ads and no trailers, so staff can load it fast when something goes wrong.
   * Everything is in the film's own framing from the first second, so a Flat film opens with Show Start - Flat here and needs
   * no Projector Flat cue. An F-200 film switches on the film itself. It is on both screens, whichever one the film plays on.
   */
  function partyPlaylist(ctx, cfg, runs, schedule) {
    const film = runs[0]
    const start = runs.map((f) => f.start).sort()[0]
    const end = runs.map((f) => f.end).sort().slice(-1)[0]
    const scope = film.framing === 'SCOPE'
    const warnings = []
    const ad = (role) => findAd(ctx, role, start, film.rating, scope ? 'SCOPE' : 'FLAT', film.title).ad
    const pre = ad('PRESHOW')
    const card = ad('RATING_CARD')
    const word = scope ? 'scope' : 'flat'
    if (!pre) warnings.push({ level: 'warn', text: `No PRESHOW row in the sheet, assumed ${cfg.defaultPreshowSec}s` })
    if (!card) warnings.push({ level: 'warn', text: `No ${film.rating} RATING_CARD row in the sheet, assumed ${cfg.defaultRatingCardSec}s` })
    const cue = (label, at) => ({ label, at: at || 0, pause: /^Projector /.test(label) ? cfg.pauseSec : 0 })
    const feat = film.feature
    const items = [
      { kind: 'black', slot: 'black_start', label: 'Black MOS 1min', cpl: cfg.names.blackStart, runtime: cfg.blackStartSec, cues: [cue(`Show Start - ${scope ? 'Scope' : 'Flat'}`)] },
      { kind: 'preshow', slot: 'preshow', label: 'DeSimone PreShow', cpl: pre ? pre.cpl : `(DeSimone PreShow ${word})`, runtime: pre ? pre.runtime : cfg.defaultPreshowSec, cues: [cue('Feature')] },
      { kind: 'card', slot: 'card', label: `Rating card ${film.rating}`, cpl: card ? card.cpl : `(${film.rating} rating card ${word})`, runtime: card ? card.runtime : cfg.defaultRatingCardSec, cues: [] },
      { kind: 'feature', slot: 'feature', label: film.title, cpl: feat.cpl, runtime: feat.runtime, cues: film.framing === 'F200' ? [cue('Projector F-200')] : [] },
      { kind: 'black', slot: 'black_end', label: 'Black MOS 5sec', cpl: cfg.names.blackEnd, runtime: cfg.blackEndSec, cues: [cue('Show End')] },
    ]
    if (feat.ffec != null && feat.ffec < feat.runtime) items[3].cues.push(cue('Credits', feat.ffec))
    else warnings.push({ level: 'warn', text: 'No FFEC marker time for the feature, so the Credits cue cannot be placed' })
    items.forEach((it) => (it.note = ''))
    const totalTC = items.reduce((s, i) => s + i.runtime, 0)
    const pauses = items.reduce((s, i) => s + i.cues.reduce((x, c) => x + c.pause, 0), 0)
    // what would stop it from playing on a screen, from the first to the last show of the run
    const shows = showTimes(schedule.filter((e) => runs.includes(e.pl.film)))
    const issues = {} // screen -> { miss: clips that are not there, key: what is wrong with the key file }
    for (const n of [1, 2]) {
      const miss = items.filter((it) => ((c) => c && c.on && !c.on.includes(n))(ctx.clips.get(it.cpl)))
      const key = shows.map((s) => keyIssue(ctx, cfg, feat.cpl, n, s.from, s.to)).find(Boolean)
      issues[n] = { miss: miss.length ? `Not on ${cfg.screens[n].name} yet: ${miss.map((it) => it.label).join(', ')}` : '', key: key || '' }
    }
    return { party: true, id: `party|${feat.cpl}`, name: `PARTY ${film.title}`, title: film.title, film, start, end, items, warnings, issues, trailers: [], removed: [], screenList: [1, 2], draft: false, totalTC, totalWall: totalTC + pauses }
  }

  function buildSegmentPlaylist(ctx, cfg, film, seg) {
    const [lo, hi] = cfg.trailerRange
    const ideal = cfg.preshowIdealMin * 60
    const floor = cfg.preshowMinMin * 60
    const ceil = cfg.preshowMaxMin * 60
    const extra = { promo: seg.promo || [] }
    const wantsPicks = Array.isArray(film.trailerKeys)
    // hand picks only count when at least one of them is still usable, otherwise the automatic pick takes over
    const handPicked = wantsPicks && pickTrailers(ctx, film, seg.start, 0, extra).custom
    let counts
    if (handPicked) counts = [0]
    else if (film.trailerCount) counts = [film.trailerCount]
    else {
      counts = []
      for (let n = lo; n <= hi; n++) counts.push(n)
    }
    let best = null
    for (const n of counts) {
      const picked = pickTrailers(ctx, film, seg.start, n, extra)
      const list = picked.list
      if (!list.length && n > counts[0] && best) continue
      const built = assemble(ctx, cfg, film, seg, list)
      const pre = built.preshowSec
      // tiers: under the minimum is worst, over the soft ceiling is next, then closest to the 30 minute target (longer wins a tie)
      const score = [pre < floor ? 1 : 0, pre > ceil ? 1 : 0, list.length < n ? 1 : 0, Math.round(Math.abs(pre - ideal)), pre < ideal ? 1 : 0]
      if (!best || cmpArr(score, best.score) < 0) best = { score, built, n: list.length, available: picked.available, picked }
    }
    let b = best.built
    const full = b.trailers.length
    const fullKeys = b.trailers.map((t) => t.key) // before any short on time cut
    const trim = seg.trim
    if (trim) {
      const keep = new Set(keepOrder(b.trailers, film, seg.start, extra.promo).slice(0, trim.keep))
      b = assemble(ctx, cfg, film, seg, b.trailers.filter((t) => keep.has(t)))
    }
    b.edited = handPicked && !film.follows
    b.fullKeys = fullKeys
    b.trimmed = trim ? { trailers: full - b.trailers.length, late: !!trim.dropLate } : null
    const w = b.warnings
    if (trim) {
      const cut = []
      if (b.trimmed.trailers) cut.push(`${b.trimmed.trailers} trailer${b.trimmed.trailers > 1 ? 's' : ''}`)
      if (trim.dropLate) cut.push('the late SV ad')
      w.push({ level: 'warn', text: `Short on time, so ${cut.join(' and ')} came out. Preshow is now ${fmtHMS(b.preshowSec)}` })
    }
    if (!full && !handPicked) w.push({ level: 'error', text: `No eligible trailers (rating ${film.rating} or below)` })
    if (b.trailers.some((t) => t.backfill))
      w.push({ level: 'warn', text: 'Not enough upcoming trailers, so some already-released ones were used' })
    if (handPicked && best.picked.dropped.length)
      w.push({ level: 'warn', text: `${best.picked.dropped.length} hand-picked trailer(s) are not on the sheet anymore (or not allowed for ${film.rating}), so they were left out` })
    if (wantsPicks && !handPicked)
      w.push({ level: 'warn', text: 'None of the hand-picked trailers are usable anymore, so the automatic picks were used' })
    if (!trim && b.preshowSec < floor)
      w.push({ level: 'warn', text: `Preshow is ${fmtHMS(b.preshowSec)}, shorter than your ${cfg.preshowMinMin} min minimum` })
    return b
  }
  function cmpArr(a, b) {
    for (let i = 0; i < a.length; i++) {
      if (a[i] < b[i]) return -1
      if (a[i] > b[i]) return 1
    }
    return 0
  }

  /* ------------------------------------------------------------ segments */
  function segmentsFor(ctx, cfg, film) {
    const days = film.days
    const segs = []
    for (const d of days) {
      const ads = adsOnDay(ctx, film, d)
      const sig = svWeek(d) + '#' + adSig(ads)
      const last = segs[segs.length - 1]
      if (last && last.sig === sig) last.end = d
      else segs.push({ sig, start: d, end: d, svw: svWeek(d), ads })
    }
    for (const s of segs) {
      // which ad period of its SV week is this? (0 => "SVW47", 1 => "SVW47.5", 2 => ".6" ...)
      const mon = mondayOf(s.start)
      s.week = mon
      s.film = filmForWeek(film, mon)
      const periods = []
      let prev = null
      for (let i = 0; i < 7; i++) {
        const d = addDays(mon, i)
        const sig = adSig(adsOnDay(ctx, film, d))
        if (sig !== prev) periods.push(d)
        prev = sig
      }
      let idx = 0
      periods.forEach((p, i) => {
        if (p <= s.start) idx = i
      })
      s.periodIdx = idx
      s.suffix = idx === 0 ? '' : '.' + (4 + idx)
      s.warnings = []
      const A = s.ads
      const w = (level, text) => s.warnings.push({ level, kind: 'ads', text })
      const gone = s.film.removed
      if (!A.early.ad && !gone.has('sv_early')) w('error', `No SV early ad for ${film.rating} starting ${fmtShortDate(s.start)} (is it ingested and in the sheet?)`)
      if (!A.late.ad && !gone.has('sv_late')) w('error', `No SV late ad for ${film.rating} starting ${fmtShortDate(s.start)} (is it ingested and in the sheet?)`)
      if (!A.coke.ad && !gone.has('coke')) w('warn', `No Coke ad found for ${fmtShortDate(s.start)}`)
      if (!A.chevy.ad && !gone.has('chevy')) w('info', 'No Chevy ad active, first trailer carries the Trailers cue')
      for (const k of Object.keys(A))
        if (A[k].ambiguous.length && !gone.has({ early: 'sv_early', late: 'sv_late' }[k] || k))
          w('warn', `More than one ${k} ad matches (${[A[k].ad.cpl, ...A[k].ambiguous.map((x) => x.cpl)].join(' / ')}), using the first. Check the sheet`)
    }
    return segs
  }

  /* ---------------------------------------------------------------- plan */
  function resolveFilm(ctx, f) {
    const feature = ctx.features.find((x) => x.key === f.featureKey)
    if (!feature) return null
    const rating = normRating(f.ratingOverride || feature.rating)
    return {
      id: f.id,
      feature,
      title: feature.title,
      rating,
      rank: rank(rating),
      framing: feature.framing,
      start: f.start,
      end: f.end,
      slots: f.slots || [],
      trailerCount: f.trailerCount || null,
      exclude: new Set(f.exclude || []),
      trailerKeys: Array.isArray(f.trailerKeys) ? f.trailerKeys.slice() : null,
      removed: new Set((f.removed || []).filter((x) => x !== 'feature')), // the feature itself can't come out, take the film off instead
      extras: (f.extras || []).map((x) => ({
        id: x.id,
        label: String(x.label || x.cpl || 'Added clip'),
        cpl: String(x.cpl || ''),
        runtime: parseDur(x.runtime),
        where: EXTRA_SPOTS[x.where] ? x.where : 'after_feature',
      })),
      // per SV week edits, keyed by that week's Monday: { trailerKeys, removed, canTrim }. They win over the film wide ones.
      weeks: f.weeks || {},
      // hand edited lists and a set trailer count are your call, so they only get cut when you ask
      canTrim: f.canTrim != null ? !!f.canTrim : !Array.isArray(f.trailerKeys) && !f.trailerCount,
    }
  }

  /** The film as it applies to one SV week, with that week's edits on top. */
  function filmForWeek(film, monday) {
    const w = film.weeks[monday]
    if (!w) return film
    const o = Object.assign({}, film)
    if (Array.isArray(w.trailerKeys)) o.trailerKeys = w.trailerKeys.slice()
    if (w.removed) o.removed = new Set(w.removed.filter((x) => x !== 'feature'))
    if (w.canTrim != null) o.canTrim = !!w.canTrim
    return o
  }

  function buildPlan(ctx, input, cfgIn) {
    const cfg = Object.assign({}, DEFAULT_CFG, cfgIn || {})
    const slots = input.slots || DEFAULT_SLOTS
    const slotById = Object.fromEntries(slots.map((s) => [s.id, s]))
    const flags = []
    const flag = (level, text) => {
      if (!flags.some((f) => f.text === text)) flags.push({ level, text })
    }
    const closed = new Set(input.closed || []) // days the theatre is closed, no shows and no repeats on them
    const films = []
    for (const f of input.films || []) {
      if (!f.featureKey) continue
      const film = resolveFilm(ctx, f)
      if (!film) {
        flag('error', `A selected feature is no longer in the sheet`)
        continue
      }
      if (!film.start || !film.end || film.end < film.start) {
        flag('error', `${film.title}: check the start and end dates`)
        continue
      }
      if (daysBetween(film.start, film.end) + 1 > cfg.maxRunDays) {
        flag('error', `${film.title}: that's ${daysBetween(film.start, film.end) + 1} days. Never schedule more than ${cfg.maxRunDays} (set the end date to ${fmtShortDate(addDays(film.start, cfg.maxRunDays - 1))} or earlier)`)
        continue
      }
      if (film.rank === -1) {
        flag('error', `${film.title}: rating is blank in the sheet, pick one so trailers and ads can be chosen`)
        continue
      }
      if (film.feature.runtime == null) {
        flag('error', `${film.title}: the sheet has no runtime for this feature`)
        continue
      }
      film.days = dateRange(film.start, film.end).filter((d) => !closed.has(d))
      if (!film.days.length) {
        flag('error', `${film.title}: every day of the run is marked closed`)
        continue
      }
      film.segments = segmentsFor(ctx, cfg, film)
      films.push(film)
    }

    // Build the playlists after every film is known, so each one can see what else is playing with it.
    // A film showing in the theatre at the same rating or lower gets its trailer on this film's playlist, released or not.
    // It never goes the other way, a higher rated film's trailer is never put on a lower rated film.
    const makePlaylist = (film, seg) => {
      const pl = buildSegmentPlaylist(ctx, cfg, seg.film, seg)
      pl.id = `${film.id}|${seg.start}`
      pl.film = film
      pl.title = film.title
      pl.svw = seg.svw
      pl.suffix = seg.suffix
      pl.name = `SVW${pad(seg.svw)}${seg.suffix} ${film.title}`
      pl.start = seg.start
      pl.end = seg.end
      pl.framing = film.framing
      pl.rating = film.rating
      pl.screens = new Set()
      pl.seg = seg
      pl.week = seg.week
      pl.shortOnTime = false
      seg.playlist = pl
    }
    for (const film of films) {
      for (const seg of film.segments) {
        seg.promo = films
          .filter((o) => o !== film && o.rank !== -1 && o.rank <= film.rank && o.start <= seg.end && o.end >= seg.start)
          .map((o) => o.title)
        // an ad change splits an SV week (SVW47 and SVW47.5) but the trailers stay the same for the whole SV week
        const prev = film.segments[film.segments.indexOf(seg) - 1]
        if (prev && prev.week === seg.week && !Array.isArray(seg.film.trailerKeys) && prev.playlist.fullKeys.length)
          seg.film = Object.assign({}, seg.film, { trailerKeys: prev.playlist.fullKeys, follows: true })
        makePlaylist(film, seg)
      }
    }

    // ---- per-day shows + theatre assignment
    const allDays = new Set()
    films.forEach((f) => f.days.forEach((d) => allDays.add(d)))
    const days = [...allDays].sort()
    const layOutDays = (flag) => {
      const dayPlans = []
      for (const d of days) {
        const shows = []
        const used = {}
        for (const film of films) {
          if (d < film.start || d > film.end) continue
          const seg = film.segments.find((s) => s.start <= d && d <= s.end)
          for (const sid of film.slots) {
            const slot = slotById[sid]
            if (!slot) continue
            if (used[sid]) {
              flag('error', `${used[sid]} and ${film.title} are both on the ${fmt12(parseHM(slot.time))} showtime on ${fmtShortDate(d)}`)
              continue
            }
            used[sid] = film.title
            const pl = seg.playlist
            const showSec = parseHM(slot.time)
            const start = Math.round(showSec + cfg.leadMin * 60 - pl.preshowSec)
            shows.push({
              day: d,
              slot,
              film,
              pl,
              showSec,
              start,
              featureStart: start + pl.preshowSec,
              featureEnd: start + pl.preshowSec + pl.featureRuntime,
              end: start + pl.totalWall,
              screen: slot.screen,
            })
          }
        }
        assignScreens(shows, cfg, (lvl, txt) => flag(lvl, `${fmtShortDate(d)}: ${txt}`))
        dayPlans.push({ day: d, shows })
      }
      return dayPlans
    }

    // ---- short on time: cut one thing at a time from the show with the worst turnaround, then lay the days out again.
    // The feature time never moves, so a shorter preshow simply starts later and the gap in front of it grows.
    const nextCut = (s) => {
      const { pl } = s
      if (!pl.seg.film.canTrim) return null
      const n = pl.trailers.length
      const dropLate = !!(pl.seg.trim && pl.seg.trim.dropLate)
      if (n > 1) return { keep: n - 1, dropLate }
      if (s.gapBefore >= cfg.gapHardMin * 60) return null // the late SV ad and the last trailer only go when there is no other way
      if (!dropLate && pl.items.some((i) => i.slot === 'sv_late')) return { keep: n, dropLate: true }
      return n ? { keep: 0, dropLate } : null
    }
    let dayPlans = layOutDays(() => {})
    for (;;) {
      const short = dayPlans.flatMap((dp) => dp.shows).filter((s) => s.status !== 'ok').sort((a, b) => a.gapBefore - b.gapBefore)
      const show = short.find(nextCut)
      if (!show) break
      show.pl.seg.trim = nextCut(show)
      makePlaylist(show.film, show.pl.seg)
      dayPlans = layOutDays(() => {})
    }
    dayPlans = layOutDays(flag)
    for (const dp of dayPlans) for (const s of dp.shows) if (s.status !== 'ok') s.pl.shortOnTime = true
    for (const film of films)
      for (const { playlist: pl } of film.segments)
        for (const w of pl.warnings) if (w.level !== 'info') flag(w.level, `${pl.name}: ${w.text}`)

    checkKeys(ctx, cfg, dayPlans, flag)

    // ---- schedule entries (group consecutive days)
    const entries = []
    const open = new Map()
    for (const dp of dayPlans) {
      const seenKeys = new Set()
      for (const s of dp.shows) {
        const key = `${s.pl.id}|${s.screen}|${s.slot.id}`
        seenKeys.add(key)
        const cur = open.get(key)
        if (cur && cur.endDate === addDays(dp.day, -1)) {
          cur.endDate = dp.day
          cur.days++
        } else {
          const e = { key, pl: s.pl, screen: s.screen, slot: s.slot, film: s.film, first: s, startDate: dp.day, endDate: dp.day, days: 1 }
          entries.push(e)
          open.set(key, e)
        }
        s.pl.screens.add(s.screen)
      }
    }
    for (const e of entries) {
      const s = e.first
      e.extraDays = e.days - 1
      e.startSec = s.start
      e.startClock = fmtClock(s.start)
      e.showtime = s.slot.time
      e.showtimeSec = s.showSec
      e.featureStartSec = s.featureStart
      e.featureEndSec = s.featureEnd
      e.endSec = s.end
      e.preshowSec = s.pl.preshowSec
      e.verify = verifyEntry(e, cfg)
    }
    entries.sort(
      (a, b) =>
        a.screen - b.screen || a.startDate.localeCompare(b.startDate) || a.showtimeSec - b.showtimeSec
    )
    for (const e of entries)
      if (!e.verify.ok) flag('error', `${e.pl.name} at ${e.showtime}: timing check failed (${e.verify.msg})`)

    // ---- theatre plan (group days with identical layout)
    const theater = []
    for (const dp of dayPlans) {
      const sig = JSON.stringify(dp.shows.map((s) => [s.screen, s.slot.id, s.pl.id]).sort())
      const last = theater[theater.length - 1]
      if (last && last.sig === sig && last.to === addDays(dp.day, -1)) last.to = dp.day
      else theater.push({ sig, from: dp.day, to: dp.day, shows: dp.shows })
    }

    const playlists = []
    films.forEach((f) => f.segments.forEach((s) => playlists.push(s.playlist)))
    playlists.sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title))
    for (const pl of playlists) pl.screenList = [...pl.screens].sort()
    checkContent(ctx, cfg, playlists, flag)
    flags.sort((a, b) => ({ error: 0, warn: 1, info: 2 })[a.level] - ({ error: 0, warn: 1, info: 2 })[b.level])
    const byFeature = new Map()
    for (const f of films) byFeature.set(f.feature.cpl, (byFeature.get(f.feature.cpl) || []).concat(f))
    const parties = [...byFeature.values()].map((runs) => partyPlaylist(ctx, cfg, runs, entries))
    return { cfg, films, playlists, parties, schedule: entries, theater, flags, closed: [...closed].sort() }
  }

  /** Theatre assignment for one day. Mutates show.screen / gapBefore / status. */
  function assignScreens(shows, cfg, flag) {
    const ideal = cfg.gapIdealMin * 60
    const hard = cfg.gapHardMin * 60
    const blocks = [...new Set(shows.map((s) => s.slot.block))].sort()
    const screenEnd = { 1: null, 2: null }
    for (const b of blocks) {
      const bs = shows.filter((s) => s.slot.block === b).sort((x, y) => x.slot.screen - y.slot.screen || x.showSec - y.showSec)
      const opts = []
      if (bs.length === 1) {
        const dflt = bs[0].slot.screen
        opts.push([dflt], [dflt === 1 ? 2 : 1])
      } else {
        const dflt = bs.map((s) => s.slot.screen)
        opts.push(dflt)
        const swapped = dflt.map((x) => (x === 1 ? 2 : 1))
        if (new Set(dflt).size === dflt.length) opts.push(swapped)
      }
      const scored = opts.map((o) => {
        let min = Infinity
        o.forEach((scr, i) => {
          if (screenEnd[scr] != null) min = Math.min(min, bs[i].start - screenEnd[scr])
        })
        return { o, min }
      })
      let pick = scored[0]
      let status = 'ok'
      if (scored[0].min < ideal) {
        const alt = scored.slice(1).find((x) => x.min >= ideal)
        if (alt) pick = alt
        else {
          pick = scored.reduce((a, c) => (c.min > a.min ? c : a), scored[0])
          if (pick.min >= hard) status = 'tight'
          else status = 'conflict'
        }
      }
      bs.forEach((s, i) => {
        s.screen = pick.o[i]
        s.swapped = s.screen !== s.slot.screen
        s.gapBefore = screenEnd[s.screen] == null ? null : s.start - screenEnd[s.screen]
        s.status = s.gapBefore == null || s.gapBefore >= ideal ? 'ok' : s.gapBefore >= hard ? 'tight' : 'conflict'
      })
      bs.forEach((s) => (screenEnd[s.screen] = s.end))
      if (status === 'tight')
        flag('warn', `Tight turnaround (under ${cfg.gapIdealMin} min but over ${cfg.gapHardMin}) for the ${bs.map((s) => s.slot.time).join(' / ')} shows even after swapping`)
      if (status === 'conflict')
        flag('error', `Turnaround under ${cfg.gapHardMin} min for the ${bs.map((s) => s.slot.time).join(' / ')} shows, no theatre layout works. Needs a manual call`)
    }
  }

  function verifyEntry(e, cfg) {
    // Independent re-add of the playlist items from the scheduled start time
    const tol = cfg.toleranceSec
    const pl = e.pl
    let t = e.startSec
    let featStart = null
    for (const it of pl.items) {
      t += it.pause
      if (it.kind === 'feature') featStart = t
      t += it.runtime
    }
    const wantFeat = e.showtimeSec + cfg.leadMin * 60
    const wantEnd = wantFeat + pl.featureRuntime + pl.afterSec
    const checks = []
    const c1 = Math.abs(featStart - wantFeat)
    const c2 = Math.abs(t - wantEnd)
    checks.push({ name: `Feature starts ${cfg.leadMin}:00 after showtime`, ok: c1 <= tol, got: fmtClock(featStart), want: fmtClock(wantFeat), off: featStart - wantFeat })
    checks.push({ name: 'Show ends when feature ends + everything after it', ok: c2 <= tol, got: fmtClock(t), want: fmtClock(wantEnd), off: t - wantEnd })
    if (!pl.reliable) checks.push({ name: 'All runtimes known', ok: false, got: 'missing', want: '', off: 0 })
    const ok = checks.every((c) => c.ok)
    return {
      ok,
      checks,
      msg: checks.filter((c) => !c.ok).map((c) => c.name).join(', '),
      featureStartActual: featStart,
      endActual: t,
    }
  }

  /** Plain-JSON snapshot of a plan (no Sets / circular refs) for saving to history. */
  function summarize(plan) {
    const clk = fmtClock
    return {
      films: plan.films.map((f) => ({
        id: f.id, title: f.title, rating: f.rating, framing: f.framing, start: f.start, end: f.end, slots: f.slots,
        runtimeSec: f.feature.runtime, ffecSec: f.feature.ffec, cpl: f.feature.cpl,
      })),
      playlists: plan.playlists.map((pl) => ({
        name: pl.name, filmId: pl.film.id, title: pl.title, svw: pl.svw, suffix: pl.suffix, start: pl.start, end: pl.end,
        rating: pl.rating, framing: pl.framing, screens: pl.screenList,
        preshowSec: pl.preshowSec, featureTC: pl.featureTC, featureRuntimeSec: pl.featureRuntime,
        totalTC: pl.totalTC, totalWall: pl.totalWall, reliable: pl.reliable,
        warnings: pl.warnings, removed: pl.removed, draft: !!pl.draft,
        items: pl.items.map((it, i) => ({ n: i + 1, kind: it.kind, label: it.label, cpl: it.cpl, runtimeSec: it.runtime, tc: it.tc, wallSec: it.wall, cues: it.cues, note: it.note, trailerKey: it.trailerKey || '', slot: it.slot, where: it.where || '' })),
      })),
      schedule: plan.schedule.map((e) => ({
        playlist: e.pl.name, screen: e.screen, slotId: e.slot.id, showtime: e.showtime,
        startDate: e.startDate, endDate: e.endDate, extraDays: e.extraDays,
        startClock: e.startClock, featureStart: clk(e.featureStartSec), featureEnd: clk(e.featureEndSec), showEnd: clk(e.endSec),
        preshowSec: e.preshowSec, ok: e.verify.ok, msg: e.verify.msg, offSec: e.verify.checks[0].off,
      })),
      theater: plan.theater.map((g) => ({
        from: g.from, to: g.to,
        shows: g.shows.map((s) => ({
          screen: s.screen, swapped: !!s.swapped, showtime: s.slot.time, film: s.film.title, playlist: s.pl.name,
          preshowStart: clk(s.start), showEnd: clk(s.end), gapMin: s.gapBefore == null ? null : Math.round(s.gapBefore / 60), status: s.status || 'ok',
        })),
      })),
      flags: plan.flags,
      closed: plan.closed,
    }
  }

  /* ----------------------------------------------- comparing and checking */
  const longest = (a, b, same) => {
    const t = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--) t[i][j] = same(a[i], b[j]) ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1])
    const pairs = []
    for (let i = 0, j = 0; i < a.length && j < b.length; ) {
      if (same(a[i], b[j])) pairs.push([i++, j++])
      else if (t[i + 1][j] >= t[i][j + 1]) i++
      else j++
    }
    return pairs
  }
  const cueKey = (it) => (it.cues || []).map((c) => c.label + '@' + Math.round(c.at || 0)).join('|')

  /**
   * What to do to turn an existing playlist into this one. Both are lists of { cpl, label, cues }.
   * Returns steps top to bottom: { op: 'remove' | 'add' | 'cues', item, after } and how many clips stay.
   */
  function diffPlaylists(from, to) {
    const pairs = longest(from, to, (a, b) => a.cpl === b.cpl)
    const keptFrom = new Set(pairs.map((p) => p[0]))
    const match = new Map(pairs.map((p) => [p[1], p[0]]))
    const steps = from.filter((_, i) => !keptFrom.has(i)).map((item) => ({ op: 'remove', item }))
    to.forEach((item, j) => {
      if (!match.has(j)) steps.push({ op: 'add', item, after: j ? to[j - 1] : null })
      else if (cueKey(from[match.get(j)]) !== cueKey(item)) steps.push({ op: 'cues', item })
    })
    return { steps, kept: pairs.length }
  }

  /** Total length check. seconds = what GDC shows. When it is off, tries to name the clip that explains it. */
  function checkTotal(pl, seconds) {
    const off = seconds - pl.totalTC
    if (Math.abs(off) <= 2) return { ok: true, off, text: 'Total length matches' }
    const size = Math.abs(off)
    const near = (x) => Math.abs(x - size) <= 2
    const say = `${fmtHMS(size)} too ${off < 0 ? 'short' : 'long'}`
    const pauses = pl.totalWall - pl.totalTC
    if (off > 0 && pauses && near(pauses)) return { ok: true, off, text: 'Total length matches (GDC is counting the reframe pauses)' }
    const one = pl.items.filter((it) => near(it.runtime))
    if (one.length) return { ok: false, off, text: `${say}. Probably ${off < 0 ? 'missing' : 'in there twice'}: ${one.map((i) => i.label).join(' or ')}` }
    if (off < 0)
      for (let i = 0; i < pl.items.length; i++)
        for (let j = i + 1; j < pl.items.length; j++)
          if (near(pl.items[i].runtime + pl.items[j].runtime)) return { ok: false, off, text: `${say}. Could be missing: ${pl.items[i].label} and ${pl.items[j].label}` }
    return { ok: false, off, text: `${say}. A clip is missing, extra or a different version` }
  }

  // GEN and GPG Coke spots of one flight count as the same clip, that pick is made by hand
  const plain = (x) => String(x).toLowerCase().replace(/-gpg_/g, '-gen_')
  /** Every known CPL name in a pasted text, in order. Names cut off with dots count when only one known name fits. */
  function namesIn(text, known) {
    const t = plain(text)
    const hits = []
    const names = [...new Set(known.filter((k) => k && k[0] !== '(').map(plain))].sort((a, b) => b.length - a.length)
    const free = new Array(t.length).fill(true)
    const take = (name, at, len) => {
      for (let i = at; i < at + len; i++) if (!free[i]) return
      free.fill(false, at, at + len)
      hits.push({ name, at, end: at + len })
    }
    for (const n of names) for (let at = t.indexOf(n); at !== -1; at = t.indexOf(n, at + 1)) take(n, at, n.length)
    for (const m of t.matchAll(/([a-z0-9][^\s\u2026]{11,}?)(?:\.\.\.|\u2026)/g)) {
      const fits = names.filter((n) => n.startsWith(m[1]))
      if (fits.length === 1) take(fits[0], m.index, m[0].length)
    }
    return hits.sort((a, b) => a.at - b.at)
  }

  /**
   * Reads what the GDC playlist editor gives when the whole playlist is highlighted and copied. Per clip:
   *   [00:14:12 - 00:15:13]   where it plays, whole seconds, the frames are cut off
   *   3                       its number, sometimes stuck to the times and the badges: [..]44KCC is number 4 with 4K and CC
   *   4KCC                    badges, only on some clips
   *   KO60-FLT12-GEN_ADV_...  the name, GDC may cut a long one off with dots
   *   Cue:00:14:12[008] Coke  one line per cue, time in the playlist. The number in brackets is part of that same
   *                           second, but not always frames (638 was seen), so it is not used
   * Line breaks are not needed. Returns [] when there are no timecodes in the text.
   */
  function readGdc(text, known) {
    const names = (known || []).slice().sort((a, b) => b.length - a.length)
    const spans = [...String(text).matchAll(/\[\s*(\d+:\d\d:\d\d)\s*[-\u2013]\s*(\d+:\d\d:\d\d)\s*\]/g)]
    return spans.map((m, i) => {
      const body = text.slice(m.index + m[0].length, i + 1 < spans.length ? spans[i + 1].index : undefined)
      const cues = []
      const rest = body.replace(/Cue:\s*(\d+:\d\d:\d\d)(?:\s*\[\d+\])?[ \t]*([^\r\n[]*?)[ \t]*(?=Cue:|[\r\n]|$)/g, (_, at, label) => {
        cues.push({ label: label.trim(), at: parseDur(at) })
        return '\n'
      })
      // the number is on its own, stuck to the badges, or stuck to the name (then it has to be the one that belongs here)
      const number = new RegExp(`^(?:\\d+(?=\\s)|\\d+?(?=(?:4K|2K|3D|CC|OC|AD|HI|VI|HFR|HDR|SUB)+\\s)|${i + 1})\\s*`)
      const raw = rest.trim().replace(number, '').replace(/^(?:(?:4K|2K|3D|CC|OC|AD|HI|VI|HFR|HDR|SUB)+\s+)+/, '').split(/[\r\n]/)[0].trim()
      return { start: parseDur(m[1]), end: parseDur(m[2]), name: names.find((n) => raw.endsWith(n)) || raw, cues }
    }).filter((c) => c.name)
  }

  /**
   * Compares text copied from the GDC playlist editor with the playlist: clips, order, lengths and cues.
   * problems = what to fix, notes = fine but good to know, rows = item index -> what is wrong with that line.
   */
  function checkPaste(pl, text, known) {
    const got = readGdc(text, known.concat(pl.items.map((i) => i.cpl)))
    if (!got.length) return checkNames(pl, text, known)
    if (got[0].start > 0) return { ok: false, unreadable: true, problems: [`That starts at ${fmtHMS(got[0].start)}, so the top was not copied. Highlight from the first line of the playlist`] }
    const problems = []
    const notes = []
    const rows = {}
    const bad = (i, short, long) => {
      if (i != null) rows[i] = rows[i] ? `${rows[i]}, ${short.toLowerCase()}` : short
      problems.push(long)
    }
    const want = pl.items
    const title = (it) => (it.kind === 'extra' ? it.cpl : it.label.replace(/^Trailer \d+: /, ''))
    const len = (g) => g.end - g.start
    const near = (it, g) => Math.abs(it.runtime - len(g)) <= 1.5 // GDC cuts the frames off both ends
    const min = (x) => fmtHMS(x).replace(/^0:0?/, '')
    const same = (it, g) => {
      const cut = /^(.*?)\s*(?:\u2026|\.\.\.)$/.exec(g.name)
      return cut ? cut[1].length >= 8 && plain(it.cpl).startsWith(plain(cut[1])) : plain(it.cpl) === plain(g.name)
    }
    const pairs = longest(want, got, same)
    if (pairs.length < Math.min(3, want.length)) return { ok: false, unreadable: true, problems: ['That is a different playlist'] }
    const at = new Map(pairs) // item -> clip on GDC
    const free = new Set(got.keys())
    pairs.forEach(([, g]) => free.delete(g))
    const lost = want.map((_, i) => i).filter((i) => !at.has(i))
    // the clips GDC has between the neighbours of a missing one
    const gap = (i) => {
      let a = -1
      let b = got.length
      for (const [w, g] of at) {
        if (w < i) a = Math.max(a, g)
        if (w > i) b = Math.min(b, g)
      }
      return [...free].filter((g) => g > a && g < b)
    }
    for (const i of lost.slice()) {
      // a clip added by hand can have a made up name, so the right length in the right spot is enough
      if (want[i].kind !== 'extra' && !/^\(/.test(want[i].cpl || '(')) continue
      const g = gap(i).find((x) => near(want[i], got[x]))
      if (g == null) continue
      at.set(i, g)
      free.delete(g)
      lost.splice(lost.indexOf(i), 1)
      notes.push(`${want[i].kind === 'extra' ? `"${want[i].cpl}"` : title(want[i])} is ${got[g].name} on GDC`)
    }
    for (const i of lost) {
      const moved = [...free].find((g) => same(want[i], got[g]))
      const other = moved == null ? gap(i)[0] : null
      if (moved != null) {
        free.delete(moved)
        bad(i, 'Wrong spot', `Wrong spot: ${title(want[i])} is number ${moved + 1}, it should be number ${i + 1}`)
      } else if (other != null) {
        free.delete(other)
        bad(i, 'Wrong clip', `Wrong clip: number ${other + 1} is ${got[other].name}, it should be ${title(want[i])}`)
      } else bad(i, 'Missing', `Missing: ${title(want[i])}`)
    }
    free.forEach((g) => bad(null, '', `Should not be there: number ${g + 1}, ${got[g].name}`))
    for (const [i, g] of at) if (!near(want[i], got[g])) bad(i, 'Wrong length', `Wrong length: ${title(want[i])} runs ${min(len(got[g]))} on GDC and ${min(want[i].runtime)} here`)

    // cues: right name, on the right clip, at the right time
    const word = (x) => x.toLowerCase().replace(/\s+/g, ' ').trim()
    const left = got.flatMap((g, n) => g.cues.map((c) => ({ n, c })))
    const open = []
    let cues = 0
    want.forEach((it, i) =>
      it.cues.forEach((c) => {
        cues++
        const k = left.findIndex((x) => x.n === at.get(i) && word(x.c.label) === word(c.label))
        if (k === -1) return void open.push({ it, i, c })
        const [hit] = left.splice(k, 1)
        const off = hit.c.at - got[hit.n].start - c.at
        if (Math.abs(off) > 2) bad(i, 'Cue time off', `Cue at the wrong time: ${c.label} is at ${fmtHMS(hit.c.at)}, it should be at ${fmtHMS(got[hit.n].start + c.at)}`)
      })
    )
    open.forEach(({ it, i, c }) => {
      const k = left.findIndex((x) => word(x.c.label) === word(c.label))
      // a clip that is not there is already reported, so its cue is only worth a line when it ended up somewhere else
      if (k === -1) return void (at.has(i) && bad(i, `No ${c.label} cue`, `Cue missing: ${c.label} on ${title(it)}`))
      const [hit] = left.splice(k, 1)
      bad(i, `No ${c.label} cue`, `Cue on the wrong clip: ${c.label} is on number ${hit.n + 1}, it should be on ${title(it)}`)
    })
    left.forEach((x) => bad(null, '', `Cue that should not be there: ${x.c.label} on number ${x.n + 1}`))
    return { ok: !problems.length, problems, notes, rows, cuesSeen: true, timed: true, clips: want.length, cues, total: got[got.length - 1].end }
  }

  /**
   * The same without timecodes, for text that only has the clip names. The GDC page also lists all other content,
   * so it looks for the stretch that fits the playlist best and only judges that part.
   */
  function checkNames(pl, text, known) {
    const want = pl.items.filter((it) => it.cpl && it.cpl[0] !== '(').map((it) => ({ it, name: plain(it.cpl) }))
    const hits = namesIn(text, known.concat(pl.items.map((i) => i.cpl)))
    if (!hits.length) return { ok: false, unreadable: true, problems: ['No clip names found in that text. Copy the playlist part of the GDC Edit page and paste it here'] }
    let best = null
    for (let s = 0; s < hits.length; s++) {
      const part = hits.slice(s, s + want.length + 6)
      const pairs = longest(want, part, (a, b) => a.name === b.name)
      if (!pairs.length) continue
      const extra = pairs[pairs.length - 1][1] - pairs[0][1] + 1 - pairs.length
      if (!best || pairs.length > best.pairs.length || (pairs.length === best.pairs.length && extra < best.extra)) best = { part, pairs, extra }
    }
    if (!best || best.pairs.length < Math.min(3, want.length)) return { ok: false, unreadable: true, problems: ['That does not look like this playlist'] }
    const { part, pairs } = best
    const got = new Set(pairs.map((p) => p[0]))
    const span = part.slice(pairs[0][1], pairs[pairs.length - 1][1] + 1)
    const problems = []
    const spare = span.filter((h) => !pairs.some((p) => part[p[1]] === h))
    want.forEach((w, i) => {
      if (got.has(i)) return
      const k = spare.findIndex((h) => h.name === w.name)
      if (k !== -1) {
        spare.splice(k, 1)
        problems.push(`Wrong spot: ${w.it.label}`)
      } else problems.push(`Missing: ${w.it.label}`)
    })
    spare.forEach((h) => problems.push(`Should not be there: ${text.slice(h.at, h.end)}`))
    // cues, only when the paste shows any. A cue is looked for between its clip and the next one.
    const lines = (from, to) => text.slice(from, to).split(/[\n\t]+/).map((x) => x.trim().toLowerCase().replace(/^cue:\s*[\d:]*(\[\d+\])?\s*/, ''))
    const has = (ls, label) => ls.some((l) => l === label.toLowerCase() || l.startsWith(label.toLowerCase() + ' @') || l.startsWith(label.toLowerCase() + ' (') || /^\d/.test(l) && l.endsWith(' ' + label.toLowerCase()))
    const cues = pairs.flatMap(([w, h], n) => {
      const to = n + 1 < pairs.length ? part[pairs[n + 1][1]].at : Math.min(text.length, part[h].end + 300)
      const ls = lines(part[h].end, to)
      return want[w].it.cues.map((c) => ({ label: c.label, clip: want[w].it.label, seen: has(ls, c.label) }))
    })
    const cuesSeen = cues.some((c) => c.seen)
    if (cuesSeen) cues.filter((c) => !c.seen).forEach((c) => problems.push(`Cue missing: ${c.label} on ${c.clip}`))
    return { ok: !problems.length, problems, cuesSeen }
  }

  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
  /**
   * Reads the list view of the GDC scheduler, highlighted and copied:
   *   December 26, 2026
   *   Saturday
   *   15:19 - 18:10    SVW51 Doomsday
   * Returns { 'YYYY-MM-DD': [{ start, end, name }] } with every day from the first to the last one in the text, times in
   * seconds. A day in between without shows is an empty list. Shows above the first date can't be placed and are left out.
   */
  function readSchedule(text) {
    const marks = [...String(text).matchAll(new RegExp(`(${MONTHS.join('|')})\\s+(\\d{1,2}),\\s*(\\d{4})|(\\d{1,2}):(\\d{2})\\s*[-\\u2013]\\s*(\\d{1,2}):(\\d{2})`, 'gi'))]
    const days = {}
    let day = ''
    marks.forEach((m, i) => {
      if (m[1]) {
        day = `${m[3]}-${pad(MONTHS.indexOf(m[1].toLowerCase()) + 1)}-${pad(m[2])}`
        days[day] = days[day] || []
      } else if (day) {
        const name = text.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : undefined).trim().split(/[\r\n]/)[0].trim()
        days[day].push({ start: m[4] * 3600 + m[5] * 60, end: m[6] * 3600 + m[7] * 60, name })
      }
    })
    const all = Object.keys(days).sort()
    if (all.length) for (const d of dateRange(all[0], all[all.length - 1])) days[d] = days[d] || []
    return days
  }

  // 'SVW51 Doomsday' is a fine name for 'SVW51 Avengers: Doomsday': same week, and every word is in the title
  function nameParts(x) {
    const m = /^\s*(svw\s*\d+(?:\.\d+)?)?\s*(.*)$/i.exec(x || '')
    return { week: (m[1] || '').toLowerCase().replace(/\s+/g, ''), words: m[2].toLowerCase().replace(/['\u2019]/g, '').split(/[^a-z0-9]+/).filter(Boolean) }
  }
  const sameWords = (short, full) => short.words.length > 0 && short.words.every((w) => full.words.includes(w))

  /**
   * Compares what is on the GDC schedule of one screen (days of readSchedule(), collected over several pastes) with the plan.
   * GDC cuts the seconds off, so 15:19:32 has to read 15:19. One minute off still passes, with a note, because the seconds
   * can't be seen. Days that were not pasted yet are in waiting. Days outside of the plan are ignored.
   * entries = schedule entry -> { bad: [days], waiting: [days] }
   */
  function checkSchedule(plan, screen, got) {
    const mine = plan.schedule.filter((e) => e.screen === screen)
    const entries = new Map(mine.map((e) => [e, { bad: [], waiting: [] }]))
    const want = mine.flatMap((e) => dateRange(e.startDate, e.endDate).map((day) => ({ e, day, start: parseDur(e.startClock) })))
    const planDays = plan.schedule.flatMap((e) => [e.startDate, e.endDate]).concat(plan.closed || []).sort()
    const problems = new Map() // text -> days, so the same mistake on four days is one line
    const notes = new Map()
    const say = (map, text, day) => map.set(text, (map.get(text) || []).concat(day))
    const waiting = []
    const checked = []
    const hm = (x) => fmtClock(x).slice(0, 5)
    const minute = (x) => Math.floor(x / 60)
    const closed = new Set(plan.closed || [])
    for (const day of planDays.length ? dateRange(planDays[0], planDays[planDays.length - 1]) : []) {
      const due = want.filter((w) => w.day === day)
      if (!got[day]) {
        if (due.length) waiting.push(day)
        due.forEach((w) => entries.get(w.e).waiting.push(day))
        continue
      }
      checked.push(day)
      const left = got[day].slice()
      const take = (test) => {
        const k = left.findIndex(test)
        return k === -1 ? null : left.splice(k, 1)[0]
      }
      const bad = (w, text) => {
        entries.get(w.e).bad.push(day)
        say(problems, text, day)
      }
      const off = (w, g) => Math.abs(minute(g.start) - minute(w.start))
      const late = []
      for (const w of due) {
        const g = take((x) => off(w, x) === 0) || take((x) => off(w, x) === 1)
        if (!g) {
          late.push(w)
          continue
        }
        const pl = w.e.pl
        const a = nameParts(g.name)
        const b = nameParts(pl.name)
        const other = plan.playlists.find((p) => p !== pl && nameParts(p.name).week === a.week && sameWords(a, nameParts(p.name)))
        if (a.week !== b.week || (!sameWords(a, b) && other)) {
          bad(w, `Wrong playlist: ${hm(g.start)} plays ${g.name || 'a playlist without a name'}, it should be ${pl.name}`)
          continue
        }
        if (!sameWords(a, b)) say(notes, `${g.name} at ${hm(g.start)} should be ${pl.name}, make sure that is the one`, day)
        if (off(w, g)) say(notes, `${pl.name} shows ${hm(g.start)} and should show ${hm(w.start)}, so check the seconds (${w.e.startClock})`, day)
        // with or without the reframe pauses, it is not known which one GDC shows
        const ends = [pl.totalTC, pl.totalWall].map((x) => minute((w.start + x) % 86400))
        if (!ends.some((x) => Math.abs(x - minute(g.end)) <= 1 + off(w, g))) say(notes, `${pl.name} at ${hm(g.start)} ends at ${hm(g.end)} on GDC and at ${hm((w.start + pl.totalTC) % 86400)} here, so the playlist has a different length`, day)
      }
      for (const w of late) {
        const g = take((x) => ((a, b) => a.week === b.week && sameWords(a, b))(nameParts(x.name), nameParts(w.e.pl.name)))
        bad(w, g ? `Wrong time: ${w.e.pl.name} starts at ${hm(g.start)}, it should be ${w.e.startClock}` : `Missing: ${w.e.pl.name} at ${w.e.startClock}`)
      }
      left.forEach((g) => say(problems, closed.has(day) ? `Closed that day, but ${g.name} is on at ${hm(g.start)}` : `Should not be there: ${g.name} at ${hm(g.start)}`, day))
    }
    const flat = (map) => [...map].map(([text, days]) => ({ text, days }))
    return { checked, waiting, problems: flat(problems), notes: flat(notes), entries }
  }

  // 'DD-MM-YYYY HH:MM:SS UTC' -> 'YYYY-MM-DD HH:MM' on the clock of the theatre
  function fromUtc(x, timeZone) {
    const m = /(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2})/.exec(x)
    if (!m) return null
    const at = new Date(Date.UTC(+m[3], m[2] - 1, +m[1], +m[4], +m[5]))
    if (isNaN(at) || at.getUTCDate() !== +m[1]) return null
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(at).map((y) => [y.type, y.value]))
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
  }
  /**
   * Reads the details GDC shows for a film (CPL Title, KDM/LDM List with one or more keys), one film or several after each other.
   * Only the part from KDM Annotation down works too. Dates there are day first and in UTC, these come back in theatre time.
   * Returns [{ cpl, id, from, to }], one per key, and { cpl, none: true } for a film whose list has no key.
   */
  function readKeys(text, cfgIn) {
    const zone = Object.assign({}, DEFAULT_CFG, cfgIn || {}).timeZone
    const marks = [...String(text).matchAll(/(CPL UUID|CPL Title|Duration|Certificate Validity|Encrypted|KDM\/LDM List|KDM UUID|KDM Annotation|Stated Validity)\s*:/g)]
    const out = []
    let film = null // { cpl, keys }
    let id = ''
    let note = ''
    const done = () => {
      if (film && film.cpl && film.list && !film.keys) out.push({ cpl: film.cpl, none: true })
      film = null
    }
    marks.forEach((m, i) => {
      const value = text.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : undefined).trim().split(/[\r\n]/)[0].trim()
      if (m[1] === 'CPL UUID' || (m[1] === 'CPL Title' && film && film.cpl)) done()
      if (m[1] === 'CPL UUID' || m[1] === 'CPL Title') film = film || { cpl: '', keys: 0, list: false }
      if (m[1] === 'CPL Title') film.cpl = value
      if (m[1] === 'KDM/LDM List' && film) film.list = true
      if (m[1] === 'KDM UUID') [id, note] = [value, '']
      if (m[1] === 'KDM Annotation') note = value
      if (m[1] !== 'Stated Validity') return
      const [a, b] = value.split(/\s+-\s+/)
      const from = fromUtc(a || '', zone)
      const to = fromUtc(b || '', zone)
      const cpl = (film && film.cpl) || note
      if (film) film.keys++
      if (cpl && from && to) out.push({ cpl, id, from, to })
      id = note = ''
    })
    done()
    return out
  }

  /** Looks a CPL up in text copied from the GDC KDM page. from and to are null when no dates could be read next to it. */
  function keyInPaste(text, cpl, known) {
    const hits = namesIn(text, (known || []).concat(cpl))
    const spans = []
    hits.forEach((h, i) => {
      if (h.name !== plain(cpl)) return
      const row = text.slice(h.end, i + 1 < hits.length ? hits[i + 1].at : h.end + 200)
      const times = [...row.matchAll(/(\d{4})[-/](\d{2})[-/](\d{2})[ T]+(\d{2}:\d{2})/g)].map((m) => `${m[1]}-${m[2]}-${m[3]} ${m[4]}`)
      spans.push(times.length >= 2 ? { from: times[0] < times[1] ? times[0] : times[1], to: times[0] < times[1] ? times[1] : times[0] } : { from: null, to: null })
    })
    return spans
  }

  /**
   * Is a saved playlist still right? Compares it with the sheet as it is now. saved = one playlist of summarize(),
   * shows = its schedule rows, closed = the closed days saved with it. Returns plain sentences.
   */
  function savedProblems(ctx, cfgIn, saved, shows, closed, today) {
    const cfg = Object.assign({}, DEFAULT_CFG, cfgIn || {})
    const out = []
    const off = new Set(closed || [])
    if (!saved.items.some((i) => i.slot) || !ctx.features.length || saved.end < today) return out
    const film = { title: saved.title, rating: saved.rating, framing: saved.framing }
    const gone = new Set((saved.removed || []).map((x) => x.slot))
    const soon = saved.start <= addDays(today, 2)
    for (const it of saved.items) {
      if (it.kind === 'extra' || it.kind === 'black' || !it.cpl || it.cpl[0] === '(') continue
      const c = ctx.clips.get(it.cpl)
      if (!c) out.push(`${it.label} is not in the sheet anymore (${it.cpl})`)
      else {
        if (c.runtime != null && Math.abs(c.runtime - it.runtimeSec) > 0.5) out.push(`${it.label} has a different length now, so the start time is off by ${Math.round(Math.abs(c.runtime - it.runtimeSec))}s`)
        const miss = soon && c.on ? (saved.screens || []).filter((n) => !c.on.includes(n)) : []
        if (miss.length) out.push(`${it.label} is not on ${miss.map((n) => cfg.screens[n].name).join(' or ')}`)
      }
    }
    const slots = { early: 'sv_early', late: 'sv_late', coke: 'coke', chevy: 'chevy', marquee: 'marquee' }
    const told = new Set()
    for (const d of dateRange(saved.start < today ? today : saved.start, saved.end)) {
      if (off.has(d)) continue
      const now = adsOnDay(ctx, film, d)
      for (const k in slots) {
        const ad = now[k].ad
        const it = saved.items.find((i) => i.slot === slots[k])
        if (!ad || told.has(k) || gone.has(slots[k]) || (it && it.cpl === ad.cpl)) continue
        told.add(k)
        if (!it) out.push(`New ${k} ad from ${fmtShortDate(d)}: ${ad.cpl}`)
        else if (it.cpl[0] === '(') out.push(`${it.label} has arrived (${ad.cpl}), the saved times were only a draft`)
        else out.push(`${it.label} should be ${ad.cpl} from ${fmtShortDate(d)}`)
      }
    }
    const feat = saved.items.find((i) => i.kind === 'feature')
    if (soon && feat)
      for (const s of shows || [])
        for (const d of dateRange(s.startDate < today ? today : s.startDate, s.endDate)) {
          const a = parseDur(s.featureStart)
          let b = parseDur(s.featureEnd)
          if (b < a) b += 86400
          const text = keyIssue(ctx, cfg, feat.cpl, s.screen, stamp(d, a), stamp(d, Math.ceil(b)))
          if (text && !out.includes(text)) out.push(text)
        }
    return out
  }

  /* ---------------------------------------------------------- UI helpers */
  function defaultFilmSlots(n) {
    if (n <= 1) return [['S1', 'S2', 'S3', 'S4']]
    if (n === 2) return [['S1', 'S3'], ['S2', 'S4']]
    if (n === 3) return [['S1', 'S3'], ['S2'], ['S4']]
    return [['S1'], ['S2'], ['S3'], ['S4']]
  }
  // the upcoming Friday, or today when today is a Friday (new films open Fridays, runs go Friday through Thursday)
  function nextFriday(today) {
    return addDays(today, (5 - dow(today) + 7) % 7)
  }
  // Changing a start date sets the end to the first Thursday after it (theatre weeks run Friday to Thursday),
  // but never past the longest run allowed, so a Thursday start ends on the Wednesday.
  function endForStart(start, maxDays) {
    const cap = addDays(start, (maxDays || DEFAULT_CFG.maxRunDays) - 1)
    let d = addDays(start, 1)
    while (dow(d) !== 4) d = addDays(d, 1)
    return d > cap ? cap : d
  }

  // Reframe pauses that happen before the feature starts: a Scope film has none, Flat has one, F-200 has two.
  const pausesFor = (framing) => (framing === 'F200' ? 2 : framing === 'FLAT' ? 1 : 0)

  /**
   * Manual playlist helper. You know where the feature starts in the playlist (the GDC timecode, not counting the
   * reframe pauses) and the posted showtime. This gives the schedule start time and the end times.
   * o = { showSec, featureTC, pauses, runtime, ffec, afterSec } (afterSec = clips between the feature and the closing black)
   */
  function manualTimes(cfgIn, o) {
    const cfg = Object.assign({}, DEFAULT_CFG, cfgIn || {})
    const preshowSec = o.featureTC + o.pauses * cfg.pauseSec
    const featureStartSec = o.showSec + cfg.leadMin * 60
    const startSec = Math.round(featureStartSec - preshowSec)
    const hasRun = o.runtime != null && !isNaN(o.runtime)
    const featureEndSec = hasRun ? featureStartSec + o.runtime : null
    return {
      preshowSec,
      startSec,
      startClock: fmtClock(startSec),
      featureStartSec,
      featureEndSec,
      endSec: hasRun ? featureEndSec + (o.afterSec || 0) + cfg.blackEndSec : null,
      creditsSec: o.ffec != null && !isNaN(o.ffec) ? featureStartSec + o.ffec : null,
    }
  }

  function defaultDates(today) {
    const start = nextFriday(today)
    return { start, end: addDays(start, 6) }
  }

  return {
    RATINGS, DEFAULT_CFG, DEFAULT_SLOTS, EXTRA_SPOTS,
    diffPlaylists, checkTotal, checkPaste, readGdc, readKeys, showTimes, keyGaps, readSchedule, checkSchedule, keyInPaste, savedProblems,
    loadData, buildPlan, summarize, findAd, pickTrailers, eligibleTrailers,
    defaultFilmSlots, defaultDates, endForStart, pausesFor, manualTimes,
    util: { nextFriday, parseDate, addDays, mondayOf, dow, dateRange, svWeek, parseDur, parseHM, fmtHMS, fmtTC, fmtClock, fmt12, fmtMin, fmtShortDate, normTitle, normRating, rank, daysBetween },
  }
})
