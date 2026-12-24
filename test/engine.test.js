const test = require('node:test')
const assert = require('node:assert')
const PB = require('../public/engine.js')
const sample = require('../data/sample-rows.json')
const U = PB.util

const row = (o) => Object.assign({ role: '', format: '', title: '', version: '', rating: '', release_date: '', start_date: '', end_date: '', cpl_name: '', runtime_sec: '', ffec_sec: '', only_for_title: '', except_titles: '' }, o)

/* A tiny synthetic dataset with numbers that are easy to check by hand */
function synth() {
  const r = []
  r.push(row({ role: 'FEATURE', format: 'SCOPE', title: 'Long Epic', rating: 'PG-13', release_date: '2026-11-20', cpl_name: 'LONG_FTR', runtime_sec: 9300, ffec_sec: 8800 }))
  r.push(row({ role: 'FEATURE', format: 'SCOPE', title: 'Mid Movie', rating: 'PG-13', release_date: '2026-11-20', cpl_name: 'MID_FTR', runtime_sec: 6600, ffec_sec: 6200 }))
  r.push(row({ role: 'FEATURE', format: 'FLAT', title: 'Flat Movie', rating: 'PG-13', release_date: '2026-11-20', cpl_name: 'FLAT_FTR', runtime_sec: 5400, ffec_sec: 5000 }))
  r.push(row({ role: 'FEATURE', format: 'F-200', title: 'Wide Movie', rating: 'PG-13', release_date: '2026-11-20', cpl_name: 'F200_FTR', runtime_sec: 5400, ffec_sec: 5000 }))
  for (const [fmt, c] of [['SCOPE', 'S'], ['FLAT', 'F']]) {
    r.push(row({ role: 'COKE', format: fmt, rating: 'ALL', cpl_name: 'COKE_' + c, runtime_sec: 61 }))
    r.push(row({ role: 'CHEVY', format: fmt, rating: 'ALL', cpl_name: 'CHEVY_' + c, runtime_sec: 60 }))
    r.push(row({ role: 'PRESHOW', format: fmt, rating: 'ALL', cpl_name: 'PRE_' + c, runtime_sec: 31 }))
    r.push(row({ role: 'RATING_CARD', format: fmt, rating: 'PG-13', cpl_name: 'CARD_' + c, runtime_sec: 6 }))
    ;[['TA', '2027-02-01'], ['TB', '2027-01-01'], ['TC', '2026-12-25'], ['TD', '2026-12-18'], ['TE', '2026-12-10'], ['TF', '2026-11-27']].forEach(([n, d]) =>
      r.push(row({ role: 'TRAILER', format: fmt, title: 'Trailer ' + n, version: 'TLR-1', rating: 'PG-13', release_date: d, cpl_name: `${n}_${c}`, runtime_sec: 150 }))
    )
  }
  r.push(row({ role: 'SV_EARLY', format: 'SCOPE', rating: 'PG-13', start_date: '2026-11-23', end_date: '2026-11-29', cpl_name: 'SVE_47', runtime_sec: 420 }))
  r.push(row({ role: 'SV_LATE', format: 'SCOPE', rating: 'PG-13', start_date: '2026-11-23', end_date: '2026-11-29', cpl_name: 'SVL_47', runtime_sec: 300 }))
  r.push(row({ role: 'SV_EARLY', format: 'SCOPE', rating: 'PG-13', start_date: '2026-11-30', end_date: '2026-12-06', cpl_name: 'SVE_48', runtime_sec: 420 }))
  r.push(row({ role: 'SV_LATE', format: 'SCOPE', rating: 'PG-13', start_date: '2026-11-30', end_date: '2026-12-06', cpl_name: 'SVL_48', runtime_sec: 300 }))
  return r
}

test('a feature without a valid key is flagged', () => {
  const key = (cpl, server, from, to) => row({ role: 'KDM', cpl_name: cpl, start_date: from, end_date: to, notes: server })
  const run = (extra) => {
    const ctx = PB.loadData(synth().concat(extra))
    const film = { id: 'f', featureKey: 'LONG_FTR', start: '2026-11-27', end: '2026-11-29', slots: ['S1'] }
    return PB.buildPlan(ctx, { films: [film] }).flags.filter((f) => /key/i.test(f.text))
  }
  const marker = row({ role: 'KDM', cpl_name: '(key list)' })
  const both = (from, to) => [marker, key('LONG_FTR', 'B15262', from, to), key('LONG_FTR', 'B15074', from, to)]

  assert.equal(run([]).length, 0, 'sheet without a key list stays quiet')
  assert.equal(run(both('2026-11-27 00:00', '2026-12-04 02:00')).length, 0)

  const none = run([marker])
  assert.equal(none.length, 1)
  assert.equal(none[0].level, 'error')
  assert.match(none[0].text, /No key for LONG_FTR/)

  // runs out on the 28th, so only the 29th (and the 28th show that ends after the cut off) are affected
  const short = run(both('2026-11-27 00:00', '2026-11-28 12:00'))
  assert.equal(short[0].level, 'error')
  assert.doesNotMatch(short[0].text, /Nov 27/)

  // slot S1 is Cinema 1 (B15262), so only that server's key counts
  assert.equal(run([marker, key('LONG_FTR', 'B15262', '2026-11-27 00:00', '2026-12-04 02:00')]).length, 0)
  const wrong = run([marker, key('LONG_FTR', 'B15074', '2026-11-27 00:00', '2026-12-04 02:00')])
  assert.equal(wrong[0].level, 'error')
  assert.match(wrong[0].text, /Cinema 1 \(B15262\), only the other server/)

  assert.match(run([marker, key('LONG_FTR-3D_X', 'B15262', '2026-11-27 00:00', '2026-12-04 02:00'), key('LONG_OTHER', 'B15262', '2026-11-27 00:00', '2026-12-04 02:00')])[0].text, /different version/)
})

test('the Coke spot is named by its flight', () => {
  const rows = synth().map((r) => (r.role === 'COKE' ? Object.assign({}, r, { cpl_name: `KO60-FLT12-GEN_ADV_${r.format[0]}_X` }) : r))
  const film = { id: 'f', featureKey: 'LONG_FTR', start: '2026-11-27', end: '2026-11-29', slots: ['S1'] }
  const coke = PB.buildPlan(PB.loadData(rows), { films: [film] }).playlists[0].items.find((i) => i.kind === 'coke')
  assert.equal(coke.label, 'Coke Flight 12 ad')
  assert.equal(coke.flight, '12')
})

test('SV week numbering resets with the calendar year', () => {
  assert.equal(U.svWeek('2026-11-23'), 47)
  assert.equal(U.svWeek('2026-11-29'), 47)
  assert.equal(U.svWeek('2026-11-30'), 48)
  assert.equal(U.svWeek('2026-12-28'), 52)
  assert.equal(U.svWeek('2027-01-04'), 1)
})

test("trailer order matches Liam's two examples (soonest N, played furthest-out first)", () => {
  const ctx = PB.loadData(sample)
  const film = { title: 'Some PG-13 Film', rating: 'PG-13', rank: 2, framing: 'SCOPE', exclude: new Set() }
  const names = (d) => PB.pickTrailers(ctx, film, d, 5).list.map((t) => t.title)
  assert.deepEqual(names('2026-11-25'), ['Artificial', 'Mr. Irrelevant', 'Dune: Part Three', 'Avengers: Doomsday', 'Focker In-Law'])
  assert.deepEqual(names('2026-12-04'), ['Live Like That', 'Artificial', 'Mr. Irrelevant', 'Dune: Part Three', 'Avengers: Doomsday'])
})

test('never picks a trailer rated above the film, never the film itself', () => {
  const ctx = PB.loadData(sample)
  const pg = { title: 'Hexed', rating: 'PG', rank: 1, framing: 'FLAT', exclude: new Set() }
  const list = PB.pickTrailers(ctx, pg, '2026-11-25', 6).list
  assert.ok(list.length > 0)
  assert.ok(list.every((t) => PB.util.rank(t.rating) <= 1), 'only PG or below')
  assert.ok(!list.some((t) => t.title === 'Hexed'))
  assert.ok(list.every((t) => /_F_/.test(t.cpl)), 'flat film gets flat trailers')
})

test('feature starts exactly 10:00 after the showtime and times are exact', () => {
  const ctx = PB.loadData(synth())
  const plan = PB.buildPlan(ctx, {
    films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'], trailerCount: 5 }],
  })
  assert.equal(plan.schedule.length, 1)
  const e = plan.schedule[0]
  // preshow = 60+420+300+61+60+5*150+31+6 = 1688s (28:08)  =>  15:40:00 - 28:08 = 15:11:52
  assert.equal(e.preshowSec, 1688)
  assert.equal(e.startClock, '15:11:52')
  assert.equal(U.fmtClock(e.featureStartSec), '15:40:00')
  assert.equal(U.fmtClock(e.featureEndSec), '18:15:00')
  assert.equal(U.fmtClock(e.endSec), '18:15:05')
  assert.equal(e.pl.name, 'SVW47 Long Epic')
  assert.equal(e.extraDays, 2)
  assert.ok(e.verify.ok)
})

test('your swap scenario: long 3:30 show forces the 6:30 and 7:00 to swap theatres', () => {
  const ctx = PB.loadData(synth())
  const plan = PB.buildPlan(ctx, {
    films: [
      { id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1', 'S3'], trailerCount: 5 },
      { id: 'b', featureKey: 'MID_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S2', 'S4'], trailerCount: 5 },
    ],
  })
  const by = (film, slot) => plan.schedule.find((e) => e.film.id === film && e.slot.id === slot)
  assert.equal(by('a', 'S1').screen, 1)
  assert.equal(by('b', 'S2').screen, 2)
  assert.equal(by('a', 'S3').screen, 2, '6:30 goes to #2')
  assert.equal(by('b', 'S4').screen, 1, '7:00 goes to #1')
  // 4:00 show out at 18:00:05, 6:30 preshow starts 18:11:52 => 11:47 gap, under 15 but over 5 => tight warning
  const tight = plan.flags.find((f) => /Tight turnaround/.test(f.text))
  assert.ok(tight, 'tight turnaround flagged')
  assert.ok(!plan.flags.some((f) => f.level === 'error'), 'no errors: ' + JSON.stringify(plan.flags))
  // playlist A must be built on BOTH servers
  const plA = plan.playlists.find((p) => p.film.id === 'a')
  assert.deepEqual(plA.screenList, [1, 2])
  plan.schedule.forEach((e) => assert.ok(e.verify.ok))
})

test('normal week: no swap, no flags', () => {
  const ctx = PB.loadData(synth())
  const plan = PB.buildPlan(ctx, {
    films: [
      { id: 'a', featureKey: 'FLAT_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1', 'S3'], trailerCount: 4 },
      { id: 'b', featureKey: 'MID_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S2', 'S4'], trailerCount: 4 },
    ],
  })
  assert.deepEqual(plan.schedule.map((e) => e.screen), [1, 1, 2, 2])
  assert.equal(plan.flags.filter((f) => f.level !== 'info').length, 0, JSON.stringify(plan.flags))
})

test('flag when no theatre layout can give 5 minutes', () => {
  const r = synth()
  r.push(row({ role: 'FEATURE', format: 'SCOPE', title: 'Giant One', rating: 'PG-13', release_date: '2026-11-20', cpl_name: 'GIANT1', runtime_sec: 10800, ffec_sec: 10300 }))
  r.push(row({ role: 'FEATURE', format: 'SCOPE', title: 'Giant Two', rating: 'PG-13', release_date: '2026-11-20', cpl_name: 'GIANT2', runtime_sec: 10800, ffec_sec: 10300 }))
  const ctx = PB.loadData(r)
  const plan = PB.buildPlan(ctx, {
    films: [
      { id: 'a', featureKey: 'GIANT1', start: '2026-11-23', end: '2026-11-23', slots: ['S1', 'S3'], trailerCount: 5 },
      { id: 'b', featureKey: 'GIANT2', start: '2026-11-23', end: '2026-11-23', slots: ['S2', 'S4'], trailerCount: 5 },
    ],
  })
  assert.ok(plan.flags.some((f) => f.level === 'error' && /manual call/.test(f.text)))
})

test('flat film adds a 10s reframe pause, F-200 adds two, and the feature still lands on the dot', () => {
  const ctx = PB.loadData(synth())
  const plan = PB.buildPlan(ctx, {
    films: [
      { id: 'f', featureKey: 'FLAT_FTR', start: '2026-11-23', end: '2026-11-23', slots: ['S1'], trailerCount: 4 },
      { id: 'w', featureKey: 'F200_FTR', start: '2026-11-23', end: '2026-11-23', slots: ['S2'], trailerCount: 4 },
    ],
  })
  const f = plan.schedule.find((e) => e.film.id === 'f')
  const w = plan.schedule.find((e) => e.film.id === 'w')
  const cueNames = (pl) => pl.items.flatMap((i) => i.cues.map((c) => c.label))
  assert.ok(cueNames(f.pl).includes('Projector Flat'))
  assert.ok(!cueNames(f.pl).includes('Projector F-200'))
  assert.ok(cueNames(w.pl).includes('Projector F-200'))
  // flat: playlist timecode to feature = 60+420+300+61+60+600+31+6 = 1538, wall = +10
  assert.equal(f.pl.featureTC, 1538)
  assert.equal(f.pl.preshowSec, 1548)
  assert.equal(w.pl.preshowSec, 1558)
  assert.equal(U.fmtClock(f.featureStartSec), '15:40:00')
  assert.equal(U.fmtClock(w.featureStartSec), '16:10:00')
  assert.ok(f.verify.ok && w.verify.ok)
  assert.equal(f.pl.items.find((i) => i.kind === 'coke').cues.map((c) => c.label).join(), 'Coke,Projector Flat')
})

test('playlist order and cues match the manual example', () => {
  const ctx = PB.loadData(synth())
  const plan = PB.buildPlan(ctx, { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-23', slots: ['S1'], trailerCount: 4 }] })
  const pl = plan.playlists[0]
  assert.deepEqual(pl.items.map((i) => i.kind), ['black', 'sv', 'sv', 'coke', 'chevy', 'trailer', 'trailer', 'trailer', 'trailer', 'preshow', 'card', 'feature', 'black'])
  const cues = pl.items.map((i) => i.cues.map((c) => c.label + '@' + c.at).join('+'))
  assert.equal(cues[0], 'Show Start - Scope@0')
  assert.equal(cues[3], 'Coke@0')
  assert.equal(cues[4], 'Trailers@0')
  assert.equal(cues[9], 'Feature@0')
  assert.equal(cues[11], 'Credits@8800')
  assert.equal(cues[12], 'Show End@0')
})

test('week split: new SV week and mid-week ad change both create new playlists (.5)', () => {
  const ctx = PB.loadData(sample)
  const plan = PB.buildPlan(ctx, {
    films: [{ id: 'a', featureKey: ctx.features.find((f) => /Hunger/.test(f.title)).key, start: '2026-11-23', end: '2026-11-29', slots: ['S1', 'S3'] }],
  })
  assert.deepEqual(plan.playlists.map((p) => [p.name, p.start, p.end]), [
    ['SVW47 The Hunger Games: Sunrise on the Reaping', '2026-11-23', '2026-11-25'],
    ['SVW47.5 The Hunger Games: Sunrise on the Reaping', '2026-11-26', '2026-11-29'],
  ])
  const p1 = plan.playlists[0]
  const p2 = plan.playlists[1]
  assert.ok(p1.items.some((i) => /\.147_/.test(i.cpl)))
  assert.ok(p2.items.some((i) => /\.478_/.test(i.cpl)))
  // a film that opens after the switch is still the ".5" playlist
  const plan2 = PB.buildPlan(ctx, {
    films: [{ id: 'h', featureKey: ctx.features.find((f) => f.title === 'Hexed').key, start: '2026-11-27', end: '2026-12-03', slots: ['S2'] }],
  })
  assert.equal(plan2.playlists[0].name, 'SVW47.5 Hexed')
  assert.equal(plan2.playlists[1].name, 'SVW48 Hexed')
})

test('missing SV ads are flagged loudly instead of silently producing wrong times', () => {
  const ctx = PB.loadData(sample)
  const plan = PB.buildPlan(ctx, {
    films: [{ id: 'h', featureKey: ctx.features.find((f) => f.title === 'Hexed').key, start: '2026-11-30', end: '2026-12-02', slots: ['S2'] }],
  })
  assert.ok(plan.flags.some((f) => f.level === 'error' && /No SV early ad/.test(f.text)))
})

test('missing runtime marks timing as unreliable', () => {
  const r = synth()
  r.find((x) => x.cpl_name === 'COKE_S').runtime_sec = ''
  const plan = PB.buildPlan(PB.loadData(r), { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-23', slots: ['S1'], trailerCount: 4 }] })
  assert.ok(!plan.schedule[0].verify.ok)
  assert.ok(plan.flags.some((f) => f.level === 'error' && /No runtime/.test(f.text)))
})

test('every sample playlist for this week verifies', () => {
  const ctx = PB.loadData(sample)
  const key = (t) => ctx.features.find((f) => f.title === t).key
  const plan = PB.buildPlan(ctx, {
    films: [
      { id: 'a', featureKey: key('The Hunger Games: Sunrise on the Reaping'), start: '2026-11-23', end: '2026-11-29', slots: ['S1', 'S3'] },
      { id: 'b', featureKey: key('Hexed'), start: '2026-11-25', end: '2026-11-29', slots: ['S2', 'S4'] },
    ],
  })
  assert.ok(plan.schedule.length >= 4)
  plan.schedule.forEach((e) => assert.ok(e.verify.ok, e.pl.name))
  for (const e of plan.schedule) {
    assert.ok(Math.abs(e.featureStartSec - e.showtimeSec - 600) <= 0.5, `${e.pl.name} ${e.showtime}`)
  }
})

test('never more than 7 days per film', () => {
  const ctx = PB.loadData(synth())
  const ok = PB.buildPlan(ctx, { films: [{ id: 'a', featureKey: 'MID_FTR', start: '2026-11-25', end: '2026-12-01', slots: ['S1'] }] })
  assert.equal(ok.schedule.length, 2, '7 days exactly is fine (SVW47 + SVW48 playlists)')
  assert.ok(!ok.flags.some((f) => f.level === 'error'))
  const bad = PB.buildPlan(ctx, { films: [{ id: 'a', featureKey: 'MID_FTR', start: '2026-11-25', end: '2026-12-02', slots: ['S1'] }] })
  assert.equal(bad.schedule.length, 0)
  assert.ok(bad.flags.some((f) => f.level === 'error' && /Never schedule more than 7/.test(f.text)))
})

test('feature-specific SV late ad (Godzilla style) replaces the regular one for that film only', () => {
  const r = synth()
  r.push(row({ role: 'FEATURE', format: 'SCOPE', title: 'Godzilla Zero', rating: 'PG-13', release_date: '2026-11-20', cpl_name: 'GODZ_FTR', runtime_sec: 6000, ffec_sec: 5600 }))
  r.push(row({ role: 'SV_LATE', format: 'SCOPE', rating: 'PG-13', start_date: '2026-11-23', end_date: '2026-11-29', cpl_name: 'SVL_GODZ', runtime_sec: 310, only_for_title: 'Godzilla Zero' }))
  const ctx = PB.loadData(r)
  const plan = PB.buildPlan(ctx, {
    films: [
      { id: 'g', featureKey: 'GODZ_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'], trailerCount: 4 },
      { id: 'm', featureKey: 'MID_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S2'], trailerCount: 4 },
    ],
  })
  const lateOf = (id) => plan.playlists.find((p) => p.film.id === id).items.filter((i) => i.kind === 'sv')[1].cpl
  assert.equal(lateOf('g'), 'SVL_GODZ')
  assert.equal(lateOf('m'), 'SVL_47')
  assert.ok(!plan.flags.some((f) => /More than one/.test(f.text)), 'a film-specific ad is not "ambiguous"')
})

test('except_titles skips an ad for that film only (Geico skips Josephine style)', () => {
  const r = synth()
  r.push(row({ role: 'MARQUEE', format: 'SCOPE', rating: 'ALL', start_date: '2026-11-23', end_date: '2026-11-29', cpl_name: 'GEICO_S', runtime_sec: 120, except_titles: 'Mid Movie' }))
  r.push(row({ role: 'MARQUEE', format: 'FLAT', rating: 'ALL', start_date: '2026-11-23', end_date: '2026-11-29', cpl_name: 'GEICO_F', runtime_sec: 120, except_titles: 'Mid Movie' }))
  const ctx = PB.loadData(r)
  const plan = PB.buildPlan(ctx, {
    films: [
      { id: 'l', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'], trailerCount: 5 },
      { id: 'm', featureKey: 'MID_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S2'], trailerCount: 5 },
    ],
  })
  const pl = (id) => plan.playlists.find((p) => p.film.id === id)
  const mq = (id) => pl(id).items.filter((i) => i.kind === 'marquee')
  assert.equal(mq('l').length, 1)
  assert.equal(mq('l')[0].cpl, 'GEICO_S')
  assert.equal(mq('m').length, 0, 'the excluded film gets no marquee ad')
  assert.ok(!plan.flags.some((f) => /More than one/.test(f.text)))
})

test('everything before the feature is preshow, including the black clip and a 2 minute marquee ad', () => {
  const r = synth()
  r.push(row({ role: 'MARQUEE', format: 'SCOPE', rating: 'ALL', start_date: '2026-11-23', end_date: '2026-11-29', cpl_name: 'GEICO_S', runtime_sec: 120 }))
  const ctx = PB.loadData(r)
  const plan = PB.buildPlan(ctx, { films: [{ id: 'l', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'], trailerCount: 5 }] })
  // the plain synth() preshow is 1688s (60 black + 420 + 300 + 61 + 60 + 5*150 + 31 + 6), the 120s marquee ad adds to it
  assert.equal(plan.schedule[0].preshowSec, 1808)
  assert.ok(plan.schedule[0].verify.ok)
})

test('summarize() is plain JSON and round-trips', () => {
  const ctx = PB.loadData(synth())
  const plan = PB.buildPlan(ctx, { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1', 'S3'], trailerCount: 5 }] })
  const sum = PB.summarize(plan)
  const back = JSON.parse(JSON.stringify(sum))
  assert.deepEqual(back, sum)
  assert.equal(back.schedule[0].startClock, '15:11:52')
  assert.equal(back.playlists[0].items.length, 14)
})

test('default run is the upcoming Friday through Thursday (7 days), and a Friday uses that same day', () => {
  assert.deepStrictEqual(PB.defaultDates('2026-12-23'), { start: '2026-12-25', end: '2026-12-31' })
  assert.deepStrictEqual(PB.defaultDates('2026-11-23'), { start: '2026-11-27', end: '2026-12-03' })
  assert.strictEqual(PB.defaultDates('2026-11-27').start, '2026-11-27')
  assert.strictEqual(PB.defaultDates('2026-11-28').start, '2026-12-04')
  assert.strictEqual(PB.defaultDates('2026-11-29').start, '2026-12-04')
})

/* ---------------------------------------------------------------- Nov 30 notes */

// synth() plus a PG film and a PG-13 trailer for Mid Movie, so cross promotion can be checked by hand
function withKid() {
  const r = synth()
  r.push(row({ role: 'FEATURE', format: 'SCOPE', title: 'Kid Movie', rating: 'PG', release_date: '2026-11-13', cpl_name: 'KID_FTR', runtime_sec: 5400, ffec_sec: 5000 }))
  for (const [fmt, c] of [['SCOPE', 'S'], ['FLAT', 'F']]) {
    r.push(row({ role: 'TRAILER', format: fmt, title: 'Kid Movie', version: 'TLR-1', rating: 'PG', release_date: '2026-11-13', cpl_name: `KID_${c}`, runtime_sec: 120 }))
    r.push(row({ role: 'TRAILER', format: fmt, title: 'Mid Movie', version: 'TLR-1', rating: 'PG-13', release_date: '2026-11-13', cpl_name: `MIDT_${c}`, runtime_sec: 120 }))
    r.push(row({ role: 'TRAILER', format: fmt, title: 'Long Epic', version: 'TLR-1', rating: 'PG-13', release_date: '2026-11-13', cpl_name: `LONGT_${c}`, runtime_sec: 120 }))
    r.push(row({ role: 'RATING_CARD', format: fmt, rating: 'PG', cpl_name: 'CARDPG_' + c, runtime_sec: 6 }))
  }
  for (const [a, b, n] of [['2026-11-23', '2026-11-29', 47], ['2026-11-30', '2026-12-06', 48]]) {
    r.push(row({ role: 'SV_EARLY', format: 'SCOPE', rating: 'PG', start_date: a, end_date: b, cpl_name: 'SVEPG_' + n, runtime_sec: 420 }))
    r.push(row({ role: 'SV_LATE', format: 'SCOPE', rating: 'PG', start_date: a, end_date: b, cpl_name: 'SVLPG_' + n, runtime_sec: 300 }))
  }
  return r
}
const titlesOf = (plan, filmId) => plan.playlists.find((p) => p.film.id === filmId).trailers.map((t) => t.title)

test('a PG-13 film gets the trailer of the PG film playing with it, even though that trailer is already released', () => {
  const ctx = PB.loadData(withKid())
  const plan = PB.buildPlan(ctx, {
    films: [
      { id: 'big', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1', 'S3'] },
      { id: 'kid', featureKey: 'KID_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S2', 'S4'] },
    ],
  })
  const big = titlesOf(plan, 'big')
  assert.ok(big.includes('Kid Movie'), 'PG trailer is on the PG-13 playlist: ' + big)
  const promo = plan.playlists.find((p) => p.film.id === 'big').trailers.find((t) => t.title === 'Kid Movie')
  assert.equal(promo.promo, true)
  assert.equal(promo.backfill, false, 'not reported as an already-released fallback')
  assert.ok(!plan.flags.some((f) => /already-released/.test(f.text) && /Long Epic/.test(f.text)))
  // never the other way around: the PG-13 trailers do not go on the PG film
  const kid = titlesOf(plan, 'kid')
  assert.ok(!kid.some((t) => t === 'Mid Movie' || t === 'Long Epic'), 'no PG-13 trailer on the PG film: ' + kid)
})

test('two films with the same rating promote each other, and a film that is not playing at the same time does not', () => {
  const ctx = PB.loadData(withKid())
  const same = PB.buildPlan(ctx, {
    films: [
      { id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'] },
      { id: 'b', featureKey: 'MID_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S2'] },
    ],
  })
  assert.ok(titlesOf(same, 'a').includes('Mid Movie'))
  assert.ok(titlesOf(same, 'b').includes('Long Epic'))
  // Mid Movie runs a week after Long Epic ended, so there is nothing to cross promote
  const apart = PB.buildPlan(ctx, {
    films: [
      { id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'] },
      { id: 'b', featureKey: 'MID_FTR', start: '2026-11-27', end: '2026-12-03', slots: ['S2'] },
    ],
  })
  assert.ok(!titlesOf(apart, 'a').includes('Mid Movie'))
})

test('the 30 minute target: aims for 30:00, a longer preshow is never warned about, a short one is', () => {
  const ctx = PB.loadData(synth())
  // base is 938s and every trailer adds 150s, so 5 trailers = 28:08 and 6 = 30:38. 30:38 is closer to 30:00
  const plan = PB.buildPlan(ctx, { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'] }] })
  assert.equal(plan.playlists[0].trailers.length, 6)
  assert.equal(plan.schedule[0].preshowSec, 1838)
  assert.ok(!plan.flags.some((f) => /Preshow is/.test(f.text)), JSON.stringify(plan.flags))
  // squeeze the window so 30:38 is over the soft ceiling anyway: still no warning about being long
  const long = PB.buildPlan(ctx, { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'], trailerCount: 6 }] }, { preshowMinMin: 20, preshowIdealMin: 22, preshowMaxMin: 25 })
  assert.equal(long.schedule[0].preshowSec, 1838)
  assert.ok(!long.flags.some((f) => /Preshow is/.test(f.text)), 'no long preshow warning')
  // 2 trailers = 938 + 300 = 20:38, under the 25 minute minimum
  const short = PB.buildPlan(ctx, { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'], trailerCount: 2 }] })
  assert.ok(short.flags.some((f) => /shorter than your 25 min minimum/.test(f.text)))
})

test('hand-picked trailers replace the automatic pick, keep your order, and survive a longer run', () => {
  const ctx = PB.loadData(synth())
  const picks = ['trailertf', 'trailerta', 'trailertc']
  const plan = PB.buildPlan(ctx, {
    films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-27', end: '2026-12-03', slots: ['S1'], trailerKeys: picks }],
  })
  assert.deepEqual(plan.playlists.map((p) => p.trailers.map((t) => t.key)), [picks, picks], 'both SV weeks use the same list')
  assert.ok(plan.playlists[0].trailers.every((t) => t.picked))
  assert.ok(plan.schedule.every((e) => e.verify.ok))
  // a pick that is gone from the sheet is dropped with a warning, the rest still play
  const gone = PB.buildPlan(ctx, {
    films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-27', end: '2026-11-29', slots: ['S1'], trailerKeys: ['trailerta', 'nosuchtrailer'] }],
  })
  assert.deepEqual(gone.playlists[0].trailers.map((t) => t.key), ['trailerta'])
  assert.ok(gone.flags.some((f) => /not on the sheet anymore/.test(f.text)))
  // nothing usable left means the automatic pick takes over
  const none = PB.buildPlan(ctx, {
    films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-27', end: '2026-11-29', slots: ['S1'], trailerKeys: ['nosuchtrailer'] }],
  })
  assert.ok(none.playlists[0].trailers.length >= 4)
  assert.ok(none.flags.some((f) => /None of the hand-picked/.test(f.text)))
})

test('eligibleTrailers lists what can be swapped in (same rating or lower, right format, never the film itself)', () => {
  const ctx = PB.loadData(withKid())
  const pg = PB.eligibleTrailers(ctx, { title: 'Kid Movie', rank: PB.util.rank('PG'), framing: 'SCOPE' }).map((t) => t.title)
  assert.deepEqual(pg, [])
  const big = PB.eligibleTrailers(ctx, { title: 'Long Epic', rank: PB.util.rank('PG-13'), framing: 'FLAT' }).map((t) => t.title)
  assert.ok(big.includes('Kid Movie') && big.includes('Mid Movie') && !big.includes('Long Epic'))
})

test('summarize() keeps the trailer keys so a later run can remember them', () => {
  const ctx = PB.loadData(synth())
  const plan = PB.buildPlan(ctx, { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'], trailerCount: 4 }] })
  const sum = PB.summarize(plan)
  const keys = sum.playlists[0].items.filter((i) => i.kind === 'trailer').map((i) => i.trailerKey)
  assert.equal(keys.length, 4)
  assert.ok(keys.every((k) => /^trailer/.test(k)))
  assert.equal(sum.playlists[0].filmId, 'a')
})

test('changing a start date ends the run on the first Thursday after it, never past 7 days', () => {
  assert.equal(PB.endForStart('2026-12-04'), '2026-12-10', 'Friday start ends next Thursday')
  assert.equal(PB.endForStart('2026-12-07'), '2026-12-10', 'Monday start ends that Thursday')
  assert.equal(PB.endForStart('2026-12-09'), '2026-12-10', 'Wednesday start ends the next day')
  assert.equal(PB.endForStart('2026-12-03'), '2026-12-09', 'Thursday start would be 8 days, so it stops at the 7 day cap')
})

test('manual helper: feature 28:34 into the playlist and a 3:30 show', () => {
  // 3:30 PM show => feature at 3:40:00 PM. 28:34 = 1714s of playlist before it, scope so no pause
  const m = PB.manualTimes(null, { showSec: 15 * 3600 + 1800, featureTC: 1714, pauses: PB.pausesFor('SCOPE'), runtime: 6000, ffec: 5700 })
  assert.equal(m.startClock, '15:11:26')
  assert.equal(U.fmtClock(m.featureStartSec), '15:40:00')
  assert.equal(U.fmtClock(m.featureEndSec), '17:20:00')
  assert.equal(U.fmtClock(m.endSec), '17:20:05')
  assert.equal(U.fmtClock(m.creditsSec), '17:15:00')
  // a flat film has one 10s pause before the feature, so the playlist has to start 10s earlier
  const flat = PB.manualTimes(null, { showSec: 15 * 3600 + 1800, featureTC: 1714, pauses: PB.pausesFor('FLAT'), runtime: 6000, ffec: null })
  assert.equal(flat.startClock, '15:11:16')
  assert.equal(PB.pausesFor('F200'), 2)
})

/* ---------------------------------------------------------------- Dec 23 notes */
const one = (extra, key) => PB.buildPlan(PB.loadData(synth()), { films: [Object.assign({ id: 'a', featureKey: key || 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'] }, extra)] })

test('deleted trailers are not replaced, even when all of them are gone', () => {
  const some = one({ trailerKeys: ['trailerta', 'trailertb'] })
  assert.deepEqual(some.playlists[0].trailers.map((t) => t.key), ['trailerta', 'trailertb'])
  const none = one({ trailerKeys: [] })
  assert.equal(none.playlists[0].trailers.length, 0)
  assert.ok(none.schedule[0].verify.ok)
  assert.ok(!none.flags.some((f) => /No eligible/.test(f.text)))
})

test('a clip after the feature moves the show end and nothing else (Doomsday tag, 42 seconds)', () => {
  const base = one({}).schedule[0]
  const e = one({ extras: [{ id: 'x', cpl: 'TAG', runtime: 42, where: 'after_feature' }] }).schedule[0]
  assert.equal(e.startSec, base.startSec)
  assert.equal(e.featureEndSec, base.featureEndSec)
  assert.equal(e.endSec, base.endSec + 42)
  assert.ok(e.verify.ok)
  assert.deepEqual(e.pl.items.slice(-3).map((i) => i.kind), ['feature', 'extra', 'black'])
})

test('a clip before the feature starts the playlist earlier and leaves the end alone', () => {
  const keys = ['trailerta', 'trailertb']
  const base = one({ trailerKeys: keys }).schedule[0]
  for (const where of ['start', 'before_trailers', 'after_trailers', 'before_feature']) {
    const e = one({ trailerKeys: keys, extras: [{ id: 'x', cpl: 'X', runtime: '1:30', where }] }).schedule[0]
    assert.equal(e.startSec, base.startSec - 90, where)
    assert.equal(e.endSec, base.endSec, where)
    assert.ok(e.verify.ok)
  }
})

test('anything but the feature can come out, cues move to a clip that is still there', () => {
  const all = ['black_start', 'sv_early', 'sv_late', 'coke', 'chevy', 'marquee', 'preshow', 'card', 'black_end']
  for (const slot of all) {
    const pl = one({ trailerKeys: ['trailerta'], removed: [slot] }, 'FLAT_FTR')
    assert.ok(pl.schedule[0].verify.ok, slot)
    assert.ok(!pl.playlists[0].items.some((i) => i.slot === slot))
    const cues = pl.playlists[0].items.flatMap((i) => i.cues.map((c) => c.label))
    for (const c of ['Show Start - Scope', 'Projector Flat', 'Trailers', 'Feature', 'Credits', 'Show End']) assert.equal(cues.filter((x) => x === c).length, 1, `${slot}: ${c}`)
    assert.ok(!pl.flags.some((f) => /No SV|No Coke/.test(f.text)), slot)
  }
  const bare = one({ trailerKeys: [], removed: all.concat('feature') }, 'FLAT_FTR')
  assert.deepEqual(bare.playlists[0].items.map((i) => i.kind), ['feature'])
  assert.ok(bare.schedule[0].verify.ok)
  assert.equal(bare.schedule[0].preshowSec, 10)
})

// the same film at 3:30 and 6:30 in one theatre, with nothing to swap with because the other film is just as long
function squeeze(runtime, extra) {
  const r = synth()
  for (const n of ['1', '2']) r.push(row({ role: 'FEATURE', format: 'SCOPE', title: 'Squeeze ' + n, rating: 'PG-13', release_date: '2026-11-20', cpl_name: 'SQ' + n, runtime_sec: runtime, ffec_sec: runtime - 300 }))
  const f = (n, slots) => Object.assign({ id: n, featureKey: 'SQ' + n, start: '2026-11-23', end: '2026-11-24', slots }, extra)
  return PB.buildPlan(PB.loadData(r), { films: [f('1', ['S1', 'S3']), f('2', ['S2', 'S4'])] })
}
// Feature to feature is 3 hours = 10800s, so the gap is 10800 - runtime - 5 - preshow. Preshow is 938 + 150 per trailer.
test('short on time cuts only as many trailers as it needs', () => {
  const plan = squeeze(8400) // 6 trailers leave 557s, 3 leave 1007s (over 15 min), 4 leave 857s
  for (const pl of plan.playlists) {
    assert.equal(pl.trailers.length, 3)
    assert.deepEqual(pl.trailers.map((t) => t.key), ['trailertd', 'trailerte', 'trailertf'], 'the soonest openings stay, in play order')
    assert.ok(pl.items.some((i) => i.slot === 'sv_late'))
  }
  assert.ok(plan.schedule.every((e) => e.verify.ok))
  assert.ok(plan.flags.some((f) => /Short on time, so 3 trailers came out/.test(f.text)))
  assert.ok(!plan.flags.some((f) => /turnaround/i.test(f.text)))
})
test('one trailer and the late SV ad stay when that still leaves 5 minutes', () => {
  const plan = squeeze(9300) // 1 trailer leaves 407s
  assert.ok(plan.playlists.every((p) => p.trailers.length === 1 && p.items.some((i) => i.slot === 'sv_late')))
})
test('the late SV ad goes before the last trailer, and the last trailer only when it has to', () => {
  const late = squeeze(9600) // 1 trailer leaves 107s, without the 300s SV ad 407s
  assert.ok(late.playlists.every((p) => p.trailers.length === 1 && p.removed.some((x) => x.slot === 'sv_late' && x.auto)))
  assert.ok(!late.flags.some((f) => f.level === 'error'), JSON.stringify(late.flags))
  const all = squeeze(9750) // without the SV ad 257s, without the last trailer too 407s
  assert.ok(all.playlists.every((p) => p.trailers.length === 0))
  assert.ok(!all.flags.some((f) => f.level === 'error'))
  assert.ok(squeeze(10500).flags.some((f) => /manual call/.test(f.text)))
})
test('a hand edited playlist is flagged but never cut unless asked', () => {
  const keys = ['trailerta', 'trailertb', 'trailertc', 'trailertd', 'trailerte']
  const kept = squeeze(9000, { trailerKeys: keys })
  assert.ok(kept.playlists.every((p) => p.trailers.length === 5 && p.shortOnTime && !p.trimmed))
  assert.ok(squeeze(9000, { trailerKeys: keys, canTrim: true }).playlists.every((p) => p.trailers.length === 1))
})

test('summarize() keeps added clips and what was taken out', () => {
  const plan = one({ trailerKeys: ['trailerta'], removed: ['chevy'], extras: [{ id: 'x', cpl: 'TAG', runtime: 42, where: 'after_feature' }] })
  const pl = PB.summarize(plan).playlists[0]
  const tag = pl.items.find((i) => i.kind === 'extra')
  assert.deepEqual([tag.cpl, tag.runtimeSec, tag.where], ['TAG', 42, 'after_feature'])
  assert.deepEqual(pl.removed.map((x) => x.slot), ['chevy'])
})

test('manual helper counts a clip after the feature', () => {
  const m = PB.manualTimes(null, { showSec: 15 * 3600 + 1800, featureTC: 1714, pauses: 0, runtime: 6000, ffec: null, afterSec: 42 })
  assert.equal(U.fmtClock(m.endSec), '17:20:47')
})

test('edits belong to one SV week, the other week of the run is left alone', () => {
  const plan = one({ start: '2026-11-27', end: '2026-12-03', weeks: { '2026-11-23': { trailerKeys: ['trailertf', 'trailerta'], removed: ['chevy'] } } })
  const [a, b] = plan.playlists
  assert.deepEqual(a.trailers.map((t) => t.key), ['trailertf', 'trailerta'])
  assert.ok(!a.items.some((i) => i.slot === 'chevy'))
  assert.ok(b.trailers.length > 2 && b.items.some((i) => i.slot === 'chevy'))
  assert.ok(!b.edited && a.edited)
  assert.ok(plan.schedule.every((e) => e.verify.ok))
})

test('a mid-week ad change keeps the same trailers for the whole SV week', () => {
  const r = synth()
  r.filter((x) => x.role === 'CHEVY').forEach((x) => (x.end_date = '2026-11-25'))
  for (const [f, c] of [['SCOPE', 'S'], ['FLAT', 'F']]) r.push(row({ role: 'CHEVY', format: f, rating: 'ALL', start_date: '2026-11-26', cpl_name: 'CHEVY2_' + c, runtime_sec: 200 }))
  // TG opens on the 25th, so it is upcoming on Monday but already out for the .5 playlist
  r.push(row({ role: 'TRAILER', format: 'SCOPE', title: 'Trailer TG', version: 'TLR-1', rating: 'PG-13', release_date: '2026-11-25', cpl_name: 'TG_S', runtime_sec: 150 }))
  const plan = PB.buildPlan(PB.loadData(r), { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-29', slots: ['S1'] }] })
  assert.deepEqual(plan.playlists.map((p) => p.suffix), ['', '.5'])
  const [a, b] = plan.playlists.map((p) => p.trailers.map((t) => t.key))
  assert.ok(a.includes('trailertg'))
  assert.deepEqual(a, b)
  assert.ok(plan.playlists.every((p) => !p.edited))
})

/* ---------------------------------------------------------------- round two */
test('closed days have no shows, and the repeat count stops at them', () => {
  const plan = PB.buildPlan(PB.loadData(synth()), { closed: ['2026-11-27', '2026-12-01'], films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-27', end: '2026-12-03', slots: ['S1'] }] })
  assert.deepEqual(plan.schedule.map((e) => [e.startDate, e.extraDays]), [['2026-11-28', 1], ['2026-11-30', 0], ['2026-12-02', 1]])
  assert.deepEqual(plan.playlists.map((p) => p.svw), [47, 48], 'a closed day in the middle does not make another playlist')
  assert.deepEqual(plan.theater.map((g) => [g.from, g.to]), [['2026-11-28', '2026-11-29'], ['2026-11-30', '2026-11-30'], ['2026-12-02', '2026-12-03']])
  const shut = PB.buildPlan(PB.loadData(synth()), { closed: ['2026-11-27'], films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-27', end: '2026-11-27', slots: ['S1'] }] })
  assert.ok(shut.flags.some((f) => /marked closed/.test(f.text)))
})

test('a week without SV ads yet gives draft times from the last known length, and stays an error', () => {
  const r = synth().filter((x) => !/_48$/.test(x.cpl_name))
  const plan = PB.buildPlan(PB.loadData(r), { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-27', end: '2026-12-03', slots: ['S1'] }] })
  const [real, draft] = plan.playlists
  assert.equal(real.draft, false)
  assert.equal(draft.draft, true)
  assert.deepEqual(draft.items.filter((i) => i.kind === 'sv').map((i) => i.runtime), [420, 300])
  assert.ok(draft.items.filter((i) => i.kind === 'sv').every((i) => i.cpl[0] === '('))
  assert.ok(plan.flags.some((f) => f.level === 'error' && /No SV early ad/.test(f.text)))
})

const onScreens = (map) => synth().map((x) => Object.assign({}, x, { on_screens: map[x.cpl_name] === undefined ? '1,2' : map[x.cpl_name] }))
test('a clip that is not on the projector it has to play on is reported, after the theatre swap', () => {
  const films = [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'] }]
  const run = (map, f) => PB.buildPlan(PB.loadData(onScreens(map)), { films: f || films }).flags.filter((x) => /Not on/.test(x.text))
  assert.equal(run({}).length, 0)
  assert.equal(run({ COKE_S: '1' }).length, 0, 'only plays on Cinema 1')
  const coke = run({ COKE_S: '2' })
  assert.equal(coke[0].level, 'warn')
  assert.match(coke[0].text, /Not on Cinema 1 yet: Coke ad/)
  assert.equal(run({ LONG_FTR: '2' })[0].level, 'error', 'the feature is serious')
  // the swap scenario: the 6:30 moves to Cinema 2, so the feature is needed there too
  const swap = run({ LONG_FTR: '1' }, [
    { id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1', 'S3'], trailerCount: 5 },
    { id: 'b', featureKey: 'MID_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S2', 'S4'], trailerCount: 5 },
  ])
  assert.match(swap[0].text, /Not on Cinema 2 yet: Long Epic/)
  assert.equal(PB.buildPlan(PB.loadData(synth()), { films }).flags.filter((x) => /Not on/.test(x.text)).length, 0, 'an older sheet without the column stays quiet')
})

test('what changed: remove, add and cue steps', () => {
  const a = one({ trailerKeys: ['trailerta', 'trailertb'] }).playlists[0].items
  const b = one({ trailerKeys: ['trailerta', 'trailertc'], removed: ['chevy'] }).playlists[0].items
  const d = PB.diffPlaylists(a, b)
  assert.deepEqual(d.steps.map((x) => [x.op, x.item.label]), [['remove', 'Chevy ad'], ['remove', 'Trailer 2: Trailer TB'], ['cues', 'Trailer 1: Trailer TA'], ['add', 'Trailer 2: Trailer TC']])
  assert.equal(d.steps[3].after.label, 'Trailer 1: Trailer TA')
  assert.equal(PB.diffPlaylists(a, a).steps.length, 0)
})

test('total length check names the clip that is missing or doubled', () => {
  const pl = one({ trailerKeys: ['trailerta'] }).playlists[0]
  assert.ok(PB.checkTotal(pl, pl.totalTC).ok)
  assert.ok(PB.checkTotal(pl, pl.totalTC + 1).ok)
  assert.match(PB.checkTotal(pl, pl.totalTC - 420).text, /too short. Probably missing: SV ad \(early\)/)
  assert.match(PB.checkTotal(pl, pl.totalTC + 31).text, /too long. Probably in there twice: DeSimone/)
  assert.equal(PB.checkTotal(pl, pl.totalTC - 777).ok, false)
})

// the GDC Edit page lists all content first and the playlist after it, so the copied text has both
const known = synth().map((x) => x.cpl_name)
const gdcText = (items, cues) => known.slice().sort().join('\n') + '\nMy playlist\n' + items.map((i) => i.cpl + '\t' + U.fmtTC(i.runtime) + (cues ? '\n' + i.cues.map((c) => c.label).join('\n') : '')).join('\n')
test('paste check: finds missing, extra and misplaced clips and missing cues', () => {
  const pl = one({ trailerKeys: ['trailerta', 'trailertb', 'trailertc'] }).playlists[0]
  const check = (items, cues) => PB.checkPaste(pl, gdcText(items, cues), known)
  const it = pl.items
  assert.deepEqual(check(it, true), { ok: true, problems: [], cuesSeen: true })
  assert.equal(check(it, false).cuesSeen, false)
  assert.ok(check(it, false).ok)
  assert.deepEqual(check(it.filter((x) => x.slot !== 'coke')).problems, ['Missing: Coke ad'])
  const swapped = it.slice()
  ;[swapped[5], swapped[6]] = [swapped[6], swapped[5]]
  assert.match(check(swapped).problems.join(), /Wrong spot: Trailer/)
  const extra = it.slice()
  extra.splice(6, 0, { cpl: 'TF_S', runtime: 150, cues: [] })
  assert.deepEqual(check(extra).problems, ['Should not be there: TF_S'])
  const noCue = it.map((x) => (x.slot === 'chevy' ? Object.assign({}, x, { cues: [] }) : x))
  assert.deepEqual(check(noCue, true).problems, ['Cue missing: Trailers on Chevy ad'])
  assert.ok(PB.checkPaste(pl, 'hello there', known).unreadable)
  assert.ok(PB.checkPaste(pl, known.slice().sort().join('\n'), known).ok === false, 'the content list alone is not a playlist')
})

// copied out of the real GDC playlist editor on 2026-12-24
const GDC_REAL = `[00:00:00 - 00:01:00]
1
Black MOS 1min
Cue:00:00:00[000] Show Start - Scope
[00:01:00 - 00:14:12]
2
Fb-SV early-PG13 20261221
[00:14:12 - 00:15:13]
3
KO60-FLT12-GEN_ADV_S_EN-XX_US_51_2K_KO_20261118_CC_IOP_OV
Cue:00:14:12[008] Coke
[00:15:13 - 00:16:13]
4
TRL.GMC.1126.478_chvyhol60_scope
Cue:00:15:13[006] Trailers
[00:16:13 - 00:17:51]
5
JumanjiOpenWorld_TLR-6_S_EN-XX_US_51_2K_SPE_20261210_INS_SMPTE_OV
[00:17:51 - 00:19:51]
6
MAR.GEI.1126.533_geico26hol_scope
[00:19:51 - 00:20:23]
7
DeSimone_PreShow_2024_scope_dcp
Cue:00:19:51[012] Feature
[00:20:23 - 00:20:28]
8
PG-13_RTG_S_EN-XX_2K_20251001
[00:20:28 - 02:50:05]
9
4KCC
AvengersDooms_FTR-2D_S_EN-EN-CCAP_US-13_51-HI-VI_4K_MRV_20261129_PXL_SMPTE_OV
Cue:02:37:34[013] Credits
[02:50:05 - 02:50:47]
10
4KCC
AvengersDooms_PRO-Tag-2D_S_EN-EN-CCAP_US_51-HI-VI_4K_MRV_20261220_PXL_SMPTE_OV
[02:50:47 - 02:50:52]
11
Black MOS 5sec
Cue:02:50:47[019] Show End`
const doomsday = () => {
  const it = (label, cpl, runtime, cues, kind) => ({ label, cpl, runtime, kind: kind || 'x', cues: (cues || []).map(([l, at]) => ({ label: l, at: at || 0 })) })
  return {
    items: [
      it('Black MOS 1min', 'Black MOS 1min', 60, [['Show Start - Scope']]),
      it('SV ad (early)', 'Fb-SV early-PG13 20261221', 792.33),
      it('Coke Flight 12 ad', 'KO60-FLT12-GEN_ADV_S_EN-XX_US_51_2K_KO_20261118_CC_IOP_OV', 60.9, [['Coke']]),
      it('Chevy ad', 'TRL.GMC.1126.478_chvyhol60_scope', 60, [['Trailers']]),
      it('Trailer 1: Jumanji: Open World', 'JumanjiOpenWorld_TLR-6_S_EN-XX_US_51_2K_SPE_20261210_INS_SMPTE_OV', 98.2),
      it('Marquee ad (last trailer)', 'MAR.GEI.1126.533_geico26hol_scope', 120),
      it('DeSimone PreShow', 'DeSimone_PreShow_2024_scope_dcp', 31.6, [['Feature']]),
      it('Rating card PG-13', 'PG-13_RTG_S_EN-XX_2K_20251001', 5),
      it('Avengers: Doomsday', 'AvengersDooms_FTR-2D_S_EN-EN-CCAP_US-13_51-HI-VI_4K_MRV_20261129_PXL_SMPTE_OV', 8977, [['Credits', 8226]]),
      it('Added clip', 'Post Credits', 42, [], 'extra'),
      it('Black MOS 5sec', 'Black MOS 5sec', 5, [['Show End']]),
    ],
  }
}
test('paste check: the real GDC text matches, a made up name for an added clip is fine', () => {
  const r = PB.checkPaste(doomsday(), GDC_REAL, [])
  assert.deepEqual(r.problems, [])
  assert.ok(r.ok && r.timed)
  assert.equal(r.clips, 11)
  assert.equal(r.cues, 6)
  assert.equal(r.total, U.parseDur('2:50:52'))
  assert.deepEqual(r.notes, ['"Post Credits" is AvengersDooms_PRO-Tag-2D_S_EN-EN-CCAP_US_51-HI-VI_4K_MRV_20261220_PXL_SMPTE_OV on GDC'])
  // Windows line ends, everything on one line, and names cut off with dots read the same
  for (const t of [GDC_REAL.replace(/\n/g, '\r\n'), GDC_REAL.replace(/\n/g, ' '), GDC_REAL.replace('_20261129_PXL_SMPTE_OV', '\u2026').replace('_20261210_INS_SMPTE_OV', '...')]) {
    assert.deepEqual(PB.checkPaste(doomsday(), t, []).problems, [])
  }
  assert.ok(PB.checkPaste(doomsday(), GDC_REAL.replace('-GEN_', '-GPG_'), []).ok)
})
test('paste check: every kind of mistake in the real GDC text is named', () => {
  const look = (f) => PB.checkPaste(doomsday(), f(GDC_REAL), [])
  const cut = (n) => (t) => t.split(/(?=\[\d\d:\d\d:\d\d - )/).filter((_, i) => i !== n).join('')
  assert.deepEqual(look(cut(4)).problems, ['Missing: Jumanji: Open World'])
  assert.deepEqual(look(cut(4)).rows, { 4: 'Missing' })
  assert.deepEqual(look(cut(9)).problems, ['Missing: Post Credits'])
  assert.deepEqual(look((t) => t.replace('Cue:00:14:12[008] Coke\n', '')).problems, ['Cue missing: Coke on Coke Flight 12 ad'])
  assert.deepEqual(look((t) => t.replace('Show Start - Scope', 'Show Start - Flat')).problems, ['Cue missing: Show Start - Scope on Black MOS 1min', 'Cue that should not be there: Show Start - Flat on number 1'])
  assert.deepEqual(look((t) => t.replace('Cue:02:37:34[013]', 'Cue:02:27:34[013]')).problems, ['Cue at the wrong time: Credits is at 2:27:34, it should be at 2:37:34'])
  assert.deepEqual(look((t) => t.replace('Cue:00:15:13[006] Trailers\n', '').replace('_INS_SMPTE_OV\n', '_INS_SMPTE_OV\nCue:00:16:13[006] Trailers\n')).problems, ['Cue on the wrong clip: Trailers is on number 5, it should be on Chevy ad'])
  assert.deepEqual(look((t) => t.replace('early-PG13 20261221', 'early-PG13 20261214')).problems, ['Wrong clip: number 2 is Fb-SV early-PG13 20261214, it should be SV ad (early)'])
  assert.deepEqual(look((t) => t.replace('[02:50:47 - 02:50:52]\n11', '[02:50:47 - 02:52:47]\n11\nMAR.OLD\n[02:52:47 - 02:52:52]\n12').replace('Cue:02:50:47', 'Cue:02:52:47')).problems, ['Should not be there: number 11, MAR.OLD'])
  assert.deepEqual(look((t) => t.replace('[02:50:47 - 02:50:52]', '[02:50:47 - 02:51:12]')).problems, ['Wrong length: Black MOS 5sec runs 0:25 on GDC and 0:05 here'])
  const parts = GDC_REAL.split(/(?=\[\d\d:\d\d:\d\d - )/)
  ;[parts[4], parts[5]] = [parts[5], parts[4]]
  assert.match(look(() => parts.join('\n')).problems.join(), /^Wrong spot: .* it should be number \d$/)
  assert.match(look(cut(0)).problems[0], /the top was not copied/)
  assert.ok(look(() => '[00:00:00 - 00:01:00]\n1\nBlack MOS 1min\n[00:01:00 - 02:00:00]\n2\nOther').unreadable)
})

test('party playlists: one short backup per film, on both screens, in the framing of the film', () => {
  const films = ['LONG_FTR', 'FLAT_FTR', 'F200_FTR'].map((k, i) => ({ id: 'f' + i, featureKey: k, start: '2026-11-23', end: '2026-11-25', slots: [['S1', 'S2', 'S3'][i]] }))
  const plan = PB.buildPlan(PB.loadData(synth()), { films: films.concat({ id: 'again', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S4'] }) })
  assert.equal(plan.parties.length, 3, 'a film that is in the plan twice gets one')
  const [scope, flat, f200] = plan.parties
  const cues = (p) => p.items.map((i) => i.cues.map((c) => c.label).join('+'))
  assert.match(scope.name, /^PARTY /)
  assert.deepEqual(scope.screenList, [1, 2])
  assert.deepEqual(scope.items.map((i) => i.slot), ['black_start', 'preshow', 'card', 'feature', 'black_end'])
  assert.deepEqual(cues(scope), ['Show Start - Scope', 'Feature', '', 'Credits', 'Show End'])
  assert.deepEqual(cues(flat), ['Show Start - Flat', 'Feature', '', 'Credits', 'Show End'])
  assert.deepEqual(cues(f200), ['Show Start - Flat', 'Feature', '', 'Projector F-200+Credits', 'Show End'])
  assert.equal(scope.totalTC, scope.items.reduce((s, i) => s + i.runtime, 0))
  assert.equal(f200.totalWall - f200.totalTC, 10)
  assert.ok(!plan.playlists.some((p) => p.party) && !plan.schedule.some((e) => e.pl.party), 'never scheduled')
  assert.ok(!JSON.stringify(PB.summarize(plan)).includes('PARTY'), 'never in a saved week')
})
test('party playlists: says so when the other screen has no key', () => {
  const kdm = (cpl, notes) => row({ role: 'KDM', cpl_name: cpl, start_date: '2026-11-01 00:00', end_date: '2026-12-30 23:59', notes })
  const rows = synth().concat(row({ role: 'KDM', cpl_name: '(key list)' }), kdm('LONG_FTR', 'B15262'))
  const plan = PB.buildPlan(PB.loadData(rows), { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'] }] })
  assert.deepEqual(plan.parties[0].issues[1], { miss: '', key: '' })
  assert.match(plan.parties[0].issues[2].key, /No key for Cinema 2/)
  assert.ok(!plan.flags.some((f) => /Cinema 2/.test(f.text)), 'the backup never raises a flag for the week')
})
test('party playlists: the real PARTY Doomsday from the theatre passes the paste check', () => {
  const d = doomsday().items
  const pl = { items: [d[0], Object.assign({}, d[6], { runtime: 31.6 }), Object.assign({}, d[7], { runtime: 5.6 }), d[8], d[10]] }
  const text = `[00:00:00 - 00:01:00]\n1\nBlack MOS 1min\nCue:00:00:00[000] Show Start - Scope\n[00:01:00 - 00:01:31]\n2\nDeSimone_PreShow_2024_scope_dcp\nCue:00:01:00[000] Feature\n[00:01:31 - 00:01:37]\n3\nPG-13_RTG_S_EN-XX_2K_20251001\n[00:01:37 - 02:31:13]\n4\n4KCC\nAvengersDooms_FTR-2D_S_EN-EN-CCAP_US-13_51-HI-VI_4K_MRV_20261129_PXL_SMPTE_OV\nCue:02:18:43[001] Credits\n[02:31:13 - 02:31:18]\n5\nBlack MOS 5sec\nCue:02:31:13[021] Show End`
  const r = PB.checkPaste(pl, text, [])
  assert.deepEqual(r.problems, [])
  assert.equal(r.cues, 4)
})

test('paste check: the number can be stuck to the times and the badges', () => {
  const d = doomsday().items
  const party = { items: [d[0], Object.assign({}, d[6], { runtime: 31.6 }), Object.assign({}, d[7], { runtime: 5.4 }), d[8], d[10]] }
  // copied out of the real GDC on 2026-12-24, same playlist, other way of highlighting
  const text = `[00:00:00 - 00:01:00]1\nBlack MOS 1min\nCue:00:00:00[000] Show Start - Scope\n[00:01:00 - 00:01:31]2\nDeSimone_PreShow_2024_scope_dcp\nCue:00:01:00[000] Feature\n[00:01:31 - 00:01:37]3\nPG-13_RTG_S_EN-XX_2K_20251001\n[00:01:37 - 02:31:13]44KCC\nAvengersDooms_FTR-2D_S_EN-EN-CCAP_US-13_51-HI-VI_4K_MRV_20261129_PXL_SMPTE_OV\nCue:02:18:43[001] Credits\n[02:31:13 - 02:31:18]5\nBlack MOS 5sec\nCue:02:31:13[021] Show End`
  assert.deepEqual(PB.checkPaste(party, text, []).problems, [])
  // the long one the same way, where number 10 is stuck to 4KCC and is not a name the site knows
  const glued = GDC_REAL.replace(/\]\n(\d+)\n4KCC/g, ']$14KCC').replace(/\]\n(\d+)\n/g, ']$1\n')
  assert.match(glued, /\]104KCC\n/)
  const r = PB.checkPaste(doomsday(), glued, [])
  assert.deepEqual(r.problems, [])
  assert.match(r.notes[0], /is AvengersDooms_PRO-Tag/)
  // number, badges and name all on one line
  assert.deepEqual(PB.checkPaste(doomsday(), GDC_REAL.replace(/\]\n(\d+)\n(4KCC\n)?/g, (m, n, b) => `]${n}${b ? '4KCC ' : ''}`), []).problems, [])
})

test('paste check: the number in brackets after a cue time is not added to it', () => {
  // copied out of the real GDC on 2026-12-24
  const text = `[00:00:00 - 00:01:00]1\nBlack MOS 1min\nCue:00:00:00[000] Show Start - Scope\n[00:01:00 - 00:14:12]2\nFb-SV early-PG13 20261221\n[00:14:12 - 00:20:27]3\nFb-SV late-PG13 20261221\n[00:20:27 - 00:21:28]4\nKO60-FLT12-GEN_ADV_S_EN-XX_US_51_2K_KO_20261118_CC_IOP_OV\nCue:00:20:27[638] Coke\n[00:21:28 - 00:22:28]5\nTRL.GMC.1126.478_chvyhol60_scope\nCue:00:21:28[276] Trailers\n[00:22:28 - 00:24:56]64K\nArtificial_TLR-1_S_EN-XX_CA_51_4K_EP_20261106_DLX_SMPTE_OV\n[00:24:56 - 00:28:16]74KCC\nAvengersDooms_TLR-7-2D_S_EN-EN-CCAP_US-GB_51-HI_4K_DI_20261120_DLX_SMPTE_OV\n[00:28:16 - 00:30:16]8\nMAR.GEI.1126.533_geico26hol_scope\n[00:30:16 - 00:30:48]9\nDeSimone_PreShow_2024_scope_dcp\nCue:00:30:16[023] Feature\n[00:30:48 - 00:30:53]10\nPG-13_RTG_S_EN-XX_2K_20251001\n[00:30:53 - 02:31:34]114KCC\nJumanjiOpnWrld_FTR_S_EN-EN-CCAP_OV_51-HI-VI_4K_SPE_20261210_PXB_SMPTE_OV\nCue:02:22:42[002] Credits\n[02:31:34 - 02:31:39]12\nBlack MOS 5sec\nCue:02:31:34[002] Show End`
  const d = doomsday().items
  const it = (label, cpl, runtime, cues) => ({ label, cpl, runtime, kind: 'x', cues: cues || [] })
  const items = [d[0], d[1], it('SV ad (late)', 'Fb-SV late-PG13 20261221', 375.3), d[2], d[3], it('Artificial', 'Artificial_TLR-1_S_EN-XX_CA_51_4K_EP_20261106_DLX_SMPTE_OV', 148.6), it('Avengers: Doomsday', 'AvengersDooms_TLR-7-2D_S_EN-EN-CCAP_US-GB_51-HI_4K_DI_20261120_DLX_SMPTE_OV', 200), d[5], d[6], d[7], it('Jumanji: Open World', 'JumanjiOpnWrld_FTR_S_EN-EN-CCAP_OV_51-HI-VI_4K_SPE_20261210_PXB_SMPTE_OV', 7240.4, [{ label: 'Credits', at: 6708 }]), d[10]]
  const r = PB.checkPaste({ items }, text, [])
  assert.deepEqual(r.problems, [])
  assert.equal(r.clips, 12)
  assert.equal(r.cues, 6)
  assert.match(PB.checkPaste({ items }, text.replace('Cue:00:20:27[638]', 'Cue:00:20:40[638]'), []).problems.join(), /Coke is at 0:20:40, it should be at 0:20:27/)
})

test('either Coke spot of the flight passes the paste check', () => {
  const rows = synth().map((x) => (x.role === 'COKE' ? Object.assign({}, x, { cpl_name: `KO60-FLT12-GEN_ADV_${x.format[0]}_X` }) : x))
  const pl = PB.buildPlan(PB.loadData(rows), { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'] }] }).playlists[0]
  assert.ok(PB.checkPaste(pl, pl.items.map((i) => i.cpl.replace('-GEN_', '-GPG_')).join('\n'), []).ok)
})

test('keys are read out of a pasted KDM page', () => {
  const text = 'Title\tValid from\tValid to\nLONG_FTR\t2026-11-26 00:01:00\t2026-12-04 23:59:00\nMID_FTR\tno dates here\n'
  assert.deepEqual(PB.keyInPaste(text, 'LONG_FTR', known), [{ from: '2026-11-26 00:01', to: '2026-12-04 23:59' }])
  assert.deepEqual(PB.keyInPaste(text, 'MID_FTR', known), [{ from: null, to: null }])
  assert.deepEqual(PB.keyInPaste(text, 'FLAT_FTR', known), [])
})

// copied out of the film details on the real GDC on 2026-12-24
const KEYS_REAL = `CPL UUID: 897fa4cd-fc26-4b1f-b213-2fdc04f092ad
CPL Title: IPlayRocky_FTR_F-200_EN-XX-CCAP_US_51-HI-VI_4K_AMGM_20260826_DLX_SMPTE_OV
Duration: 02:08:16
Certificate Validity: 19-04-2021 22:43:27 UTC - 16-04-2036 22:43:27 UTC
Encrypted: Yes
KDM/LDM List: KDM UUID: caade32b-f8a7-4d2d-89ae-020c0e93a1db
KDM Annotation: IPlayRocky_FTR_F-200_EN-XX-CCAP_US_51-HI-VI_4K_AMGM_20260826_DLX_SMPTE_OV
Stated Validity: 24-12-2026 06:01:00 UTC - 01-01-2027 09:59:00 UTC
KDM UUID: cf8887a6-8f0d-4ed7-b407-1de00ddafdf8
KDM Annotation: IPlayRocky_FTR_F-200_EN-XX-CCAP_US_51-HI-VI_4K_AMGM_20260826_DLX_SMPTE_OV
Stated Validity: 17-12-2026 06:01:00 UTC - 25-12-2026 09:59:00 UTC(expire in 1 days)


CPL UUID: b3a542af-1382-460c-847e-2cf47b4e810d
CPL Title: AvengersDooms_FTR-2D_S_EN-EN-CCAP_US-13_51-HI-VI_4K_MRV_20261129_PXL_SMPTE_OV
Duration: 02:29:37
Certificate Validity: 13-09-2022 16:28:16 UTC - 22-09-2037 01:25:18 UTC
Encrypted: Yes
KDM/LDM List: KDM UUID: 5e63b41f-997e-40ca-9702-896f2dfb15fb
KDM Annotation: AvengersDooms_FTR-2D_S_EN-EN-CCAP_US-13_51-HI-VI_4K_MRV_20261129_PXL_SMPTE_OV
Stated Validity: 16-12-2026 06:00:00 UTC - 08-01-2027 10:00:00 UTC`
test('keys: the real film details from GDC, day first and in UTC', () => {
  const rocky = 'IPlayRocky_FTR_F-200_EN-XX-CCAP_US_51-HI-VI_4K_AMGM_20260826_DLX_SMPTE_OV'
  const want = [
    { cpl: rocky, id: 'caade32b-f8a7-4d2d-89ae-020c0e93a1db', from: '2026-12-24 00:01', to: '2027-01-01 03:59' },
    { cpl: rocky, id: 'cf8887a6-8f0d-4ed7-b407-1de00ddafdf8', from: '2026-12-17 00:01', to: '2026-12-25 03:59' },
    { cpl: 'AvengersDooms_FTR-2D_S_EN-EN-CCAP_US-13_51-HI-VI_4K_MRV_20261129_PXL_SMPTE_OV', id: '5e63b41f-997e-40ca-9702-896f2dfb15fb', from: '2026-12-16 00:00', to: '2027-01-08 04:00' },
  ]
  assert.deepEqual(PB.readKeys(KEYS_REAL), want)
  assert.deepEqual(PB.readKeys(KEYS_REAL.replace(/\n/g, '\r\n')), want)
  assert.deepEqual(PB.readKeys(KEYS_REAL.replace(/\n/g, ' ')), want, 'all on one line')
  // only the last part, with and without the UUID line
  const last = KEYS_REAL.split('KDM/LDM List: ')[2]
  assert.deepEqual(PB.readKeys(last), [want[2]])
  assert.deepEqual(PB.readKeys(last.slice(last.indexOf('KDM Annotation'))), [Object.assign({}, want[2], { id: '' })])
  // no key on the projector, and summer time
  assert.deepEqual(PB.readKeys('CPL UUID: 1\nCPL Title: A_FTR\nEncrypted: Yes\nKDM/LDM List: '), [{ cpl: 'A_FTR', none: true }])
  assert.equal(PB.readKeys('KDM Annotation: A_FTR\nStated Validity: 03-07-2026 05:01:00 UTC - 10-07-2026 08:59:00 UTC')[0].from, '2026-07-03 00:01')
  assert.deepEqual(PB.readKeys('hello'), [])
})
test('keys: two keys that follow each other cover a run, a hole between them does not', () => {
  const shows = PB.showTimes([{ startDate: '2026-12-23', endDate: '2026-12-26', showtimeSec: 68400, featureStartSec: 69000, featureEndSec: 87000 }])
  assert.deepEqual(shows.map((s) => s.to), ['2026-12-24 00:10', '2026-12-25 00:10', '2026-12-26 00:10', '2026-12-27 00:10'], 'a show can end after midnight')
  const keys = PB.readKeys(KEYS_REAL).slice(0, 2)
  assert.deepEqual(PB.keyGaps(keys, shows), [])
  assert.deepEqual(PB.keyGaps([keys[1]], shows).map((s) => s.day), ['2026-12-25', '2026-12-26'])
})
test('party playlists: two keys for one film are enough', () => {
  const kdm = (from, to) => row({ role: 'KDM', cpl_name: 'LONG_FTR', start_date: from, end_date: to, notes: 'B15262' })
  const rows = synth().concat(row({ role: 'KDM', cpl_name: '(key list)' }), kdm('2026-11-01 00:00', '2026-11-25 03:59'), kdm('2026-11-24 00:01', '2026-12-04 03:59'))
  const plan = PB.buildPlan(PB.loadData(rows), { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-25', slots: ['S1'] }] })
  assert.equal(plan.parties[0].issues[1].key, '')
})

// copied out of the list view of the real GDC scheduler on 2026-12-24
const day = (date, name, a, b, week) => `${date}\n${name}\n${a} - ${a.startsWith('15') ? '18:10' : '21:10'}\t\t${week} Doomsday\n${b} - 21:10\t\t${week} Doomsday`
const BOOKED_REAL = [day('December 26, 2026', 'Saturday', '15:19', '18:19', 'SVW51'), day('December 27, 2026', 'Sunday', '15:19', '18:19', 'SVW51'), day('December 28, 2026', 'Monday', '15:20', '18:20', 'SVW52'), day('December 29, 2026', 'Tuesday', '15:20', '18:20', 'SVW52'), day('December 30, 2026', 'Wednesday', '15:20', '18:20', 'SVW52')].join('\n')
const bookedPlan = () => {
  const pl = (name, total) => ({ name, totalTC: total, totalWall: total })
  const [a, b] = [pl('SVW51 Avengers: Doomsday', 10252), pl('SVW52 Avengers: Doomsday', 10210)]
  const e = (p, startDate, endDate, startClock) => ({ pl: p, screen: 1, startDate, endDate, startClock })
  return { playlists: [a, b], closed: ['2026-12-25', '2026-12-31'], schedule: [e(a, '2026-12-26', '2026-12-27', '15:19:32'), e(a, '2026-12-26', '2026-12-27', '18:19:32'), e(b, '2026-12-28', '2026-12-30', '15:20:14'), e(b, '2026-12-28', '2026-12-30', '18:20:14'), e(b, '2027-01-01', '2027-01-01', '15:20:14')] }
}
test('schedule check: the real GDC list, one month at a time', () => {
  const plan = bookedPlan()
  const got = PB.readSchedule(BOOKED_REAL)
  assert.deepEqual(Object.keys(got), ['2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30'])
  assert.deepEqual(got['2026-12-26'][0], { start: 15 * 3600 + 19 * 60, end: 18 * 3600 + 10 * 60, name: 'SVW51 Doomsday' })
  for (const t of [BOOKED_REAL.replace(/\n/g, '\r\n'), BOOKED_REAL.replace(/[\n\t]+/g, ' ')]) assert.deepEqual(Object.values(PB.readSchedule(t)).map((x) => x.map((y) => y.start)), Object.values(got).map((x) => x.map((y) => y.start)))
  const r = PB.checkSchedule(plan, 1, got)
  assert.deepEqual([r.problems, r.notes], [[], []])
  assert.deepEqual(r.waiting, ['2027-01-01'])
  assert.deepEqual([...r.entries.values()].map((x) => x.waiting.length), [0, 0, 0, 0, 1])
  const jan = PB.readSchedule('January 1, 2027\nFriday\n15:20 - 18:10\t\tSVW52 Doomsday')
  assert.deepEqual(PB.checkSchedule(plan, 1, Object.assign({}, got, jan)).waiting, [])
  assert.deepEqual(PB.readSchedule('nothing here'), {})
})
test('schedule check: every kind of mistake is named, with its days', () => {
  const look = (f) => PB.checkSchedule(bookedPlan(), 1, PB.readSchedule(f(BOOKED_REAL)))
  const only = (r) => r.problems.map((p) => `${p.text} ${p.days.map((d) => d.slice(8)).join()}`)
  assert.deepEqual(only(look((t) => t.replace('18:19 - 21:10\t\tSVW51 Doomsday\n', ''))), ['Missing: SVW51 Avengers: Doomsday at 18:19:32 26'])
  assert.deepEqual(only(look((t) => t.replace(/15:20/g, '15:30'))), ['Wrong time: SVW52 Avengers: Doomsday starts at 15:30, it should be 15:20:14 28,29,30'])
  assert.deepEqual(only(look((t) => t.replace(/SVW52/g, 'SVW51'))), ['Wrong playlist: 15:20 plays SVW51 Doomsday, it should be SVW52 Avengers: Doomsday 28,29,30', 'Wrong playlist: 18:20 plays SVW51 Doomsday, it should be SVW52 Avengers: Doomsday 28,29,30'])
  assert.deepEqual(only(look((t) => t + '\n21:30 - 23:00\t\tSVW52 Doomsday')), ['Should not be there: SVW52 Doomsday at 21:30 30'])
  assert.deepEqual(only(look((t) => t + '\nDecember 31, 2026\nThursday\n15:20 - 18:10\t\tSVW52 Doomsday')), ['Closed that day, but SVW52 Doomsday is on at 15:20 31'])
  // a day in the middle that has nothing on it is not in the list at all
  assert.deepEqual(only(look((t) => t.replace(/December 29[^]*?(?=December 30)/, ''))), ['Missing: SVW52 Avengers: Doomsday at 15:20:14 29', 'Missing: SVW52 Avengers: Doomsday at 18:20:14 29'])
  const near = look((t) => t.replace('15:19', '15:20'))
  assert.deepEqual(near.problems, [])
  assert.match(near.notes[0].text, /shows 15:20 and should show 15:19, so check the seconds \(15:19:32\)/)
  assert.match(look((t) => t.replace('18:10', '18:02')).notes[0].text, /ends at 18:02 on GDC and at 18:10 here/)
  assert.match(look((t) => t.replace('SVW51 Doomsday', 'SVW51 AVG')).notes[0].text, /make sure that is the one/)
  // days before and after the plan are somebody else's
  assert.deepEqual(only(look((t) => 'December 20, 2026\nSunday\n15:00 - 17:00\t\tSVW50 Old\n' + t)).length, 0)
})

test('a saved playlist is reported when the sheet moves on under it', () => {
  const plan = PB.summarize(PB.buildPlan(PB.loadData(onScreens({})), { films: [{ id: 'a', featureKey: 'LONG_FTR', start: '2026-11-23', end: '2026-11-29', slots: ['S1'] }] }))
  const look = (rows, today) => PB.savedProblems(PB.loadData(rows), null, plan.playlists[0], plan.schedule, [], today || '2026-11-23')
  const same = onScreens({})
  assert.deepEqual(look(same), [])
  assert.match(look(same.filter((x) => x.cpl_name !== 'COKE_S')).join(), /Coke ad is not in the sheet anymore/)
  assert.match(look(same.map((x) => (x.cpl_name === 'TF_S' ? Object.assign({}, x, { runtime_sec: 140 }) : x))).join(), /different length now.*10s/)
  const swap = same.map((x) => (x.cpl_name === 'CHEVY_S' ? Object.assign({}, x, { end_date: '2026-11-25' }) : x)).concat(row({ role: 'CHEVY', format: 'SCOPE', rating: 'ALL', start_date: '2026-11-26', cpl_name: 'CHEVY_NEW', runtime_sec: 60, on_screens: '1,2' }))
  assert.match(look(swap).join(), /Chevy ad should be CHEVY_NEW from 11\/26/)
  assert.match(look(onScreens({ SVE_47: '2' })).join(), /not on Cinema 1/)
  assert.match(look(same.concat(row({ role: 'KDM', cpl_name: '(key list)' }))).join(), /No key for LONG_FTR/)
  assert.deepEqual(look(same.filter((x) => x.cpl_name !== 'COKE_S'), '2026-11-30'), [], 'a finished playlist is left alone')
})
