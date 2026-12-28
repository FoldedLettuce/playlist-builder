const test = require('node:test')
const assert = require('node:assert')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const PB = require('../public/engine.js')
const sample = require('../data/sample-rows.json')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-'))
function boot(port, env) {
  const p = spawn('node', ['--no-warnings', path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(port), DB_FILE: path.join(tmp, `h${port}.db`) }, env),
    stdio: 'ignore',
  })
  return p
}
const wait = async (port) => {
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`http://localhost:${port}/data/rows`)
      return
    } catch (e) {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  throw new Error('server did not start')
}
const post = (url, body, headers) => fetch(url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: JSON.stringify(body) })

function makePayload() {
  const ctx = PB.loadData(sample)
  const key = (t) => ctx.features.find((f) => f.title === t).key
  const state = { films: [{ id: 'f1', featureKey: key('Hexed'), start: '2026-11-25', end: '2026-12-01', slots: ['S2', 'S4'], ratingOverride: '', trailerCount: 0, exclude: [] }], slots: PB.DEFAULT_SLOTS, slotsTouched: false }
  const plan = PB.buildPlan(ctx, state)
  return { label: 'SVW47 · Hexed · 11/25–12/1', note: 'test note', input: state, plan: PB.summarize(plan), fetchedAt: new Date().toISOString() }
}

test('sample data cannot be saved by default (history is permanent, no junk)', async () => {
  const s = boot(3601, {})
  try {
    await wait(3601)
    const r = await post('http://localhost:3601/data/plans', makePayload())
    assert.equal(r.status, 409)
    const rows = await (await fetch('http://localhost:3601/data/rows')).json()
    assert.equal(rows.canSave, false)
  } finally {
    s.kill()
  }
})

test('admin is off without a password', async () => {
  const s = boot(3602, {})
  try {
    await wait(3602)
    assert.equal((await fetch('http://localhost:3602/admin')).status, 404)
    for (const p of ['session', 'plans', 'trailers', 'export', 'rules']) assert.equal((await fetch('http://localhost:3602/manage/api/' + p)).status, 404)
  } finally {
    s.kill()
  }
})

test('save, admin login, browse, export, permanence', async () => {
  const s = boot(3603, { ALLOW_SAMPLE_SAVE: '1', ADMIN_PASSWORD: 'correct horse battery', ADMIN_PATH: '/x-secret' })
  const B = 'http://localhost:3603'
  try {
    await wait(3603)
    assert.equal((await post(B + '/data/plans', { plan: { playlists: [], schedule: [] }, input: {} })).status, 400)
    const ok = await post(B + '/data/plans', makePayload())
    assert.equal(ok.status, 200)
    const { id } = await ok.json()
    assert.equal(id, 1)

    // admin: locked until login
    assert.equal((await fetch(B + '/manage/api/plans')).status, 401)
    const old = await fetch(B + '/x-secret', { redirect: 'manual' })
    assert.deepEqual([old.status, old.headers.get('location')], [302, '/#trailers'], 'the old address forwards to the site')
    const bad = await post(B + '/manage/api/login', { password: 'nope' })
    assert.equal(bad.status, 401)
    const good = await post(B + '/manage/api/login', { password: 'correct horse battery' })
    assert.equal(good.status, 200)
    const cookie = good.headers.get('set-cookie').split(';')[0]
    assert.match(good.headers.get('set-cookie'), /HttpOnly/i)
    assert.match(good.headers.get('set-cookie'), /SameSite=Strict/i)
    const H = { cookie }

    const list = await (await fetch(B + '/manage/api/plans', { headers: H })).json()
    assert.equal(list.length, 1)
    assert.match(list[0].playlists, /SVW47 Hexed/)
    const det = await (await fetch(B + '/manage/api/plans/1', { headers: H })).json()
    assert.equal(det.note, 'test note')
    assert.equal(det.input.films[0].start, '2026-11-25')
    assert.ok(det.plan.schedule.length >= 2)
    const hist = await (await fetch(B + '/manage/api/history/Hexed', { headers: H })).json()
    assert.ok(hist.length >= 2)
    const exp = await (await fetch(B + '/manage/api/export', { headers: H })).json()
    assert.equal(exp.length, 1)
    const rm = await (await fetch(B + '/manage/api/roadmap', { headers: H })).text()
    assert.match(rm, /Roadmap/)

    // forged / tampered cookie is rejected
    const forged = 'pb_admin=' + (Date.now() + 1e9) + '.deadbeef'
    assert.equal((await fetch(B + '/manage/api/plans', { headers: { cookie: forged } })).status, 401)
  } finally {
    s.kill()
  }
  // permanence: even direct SQL can't delete or edit saved plans
  const db = new DatabaseSync(path.join(tmp, 'h3603.db'))
  assert.throws(() => db.exec('DELETE FROM plans'), /permanent/)
  assert.throws(() => db.exec("UPDATE plans SET label='x'"), /permanent/)
  assert.throws(() => db.exec('DELETE FROM plan_shows'), /permanent/)
  db.close()
})

test('made up addresses do not get around the login limit', async () => {
  const s = boot(3619, { ADMIN_PASSWORD: 'pw' })
  try {
    await wait(3619)
    let last
    for (let i = 0; i < 31; i++) last = await post('http://localhost:3619/manage/api/login', { password: 'bad' }, { 'X-Forwarded-For': '9.9.9.' + i })
    assert.equal(last.status, 429)
  } finally {
    s.kill()
  }
})

test('admin login is rate limited', async () => {
  const s = boot(3604, { ADMIN_PASSWORD: 'pw' })
  try {
    await wait(3604)
    let last
    for (let i = 0; i < 6; i++) last = await post('http://localhost:3604/manage/api/login', { password: 'bad' + i })
    assert.equal(last.status, 429)
    assert.equal((await post('http://localhost:3604/manage/api/login', { password: 'pw' })).status, 429, 'even the right password waits')
  } finally {
    s.kill()
  }
})

test('staff basic auth protects the builder and the save endpoint', async () => {
  const s = boot(3605, { APP_USER: 'staff', APP_PASS: 'hunter2', ALLOW_SAMPLE_SAVE: '1' })
  try {
    await wait(3605).catch(() => {})
    assert.equal((await fetch('http://localhost:3605/')).status, 401)
    assert.equal((await post('http://localhost:3605/data/plans', makePayload())).status, 401)
    const auth = { Authorization: 'Basic ' + Buffer.from('staff:hunter2').toString('base64') }
    assert.equal((await fetch('http://localhost:3605/', { headers: auth })).status, 200)
  } finally {
    s.kill()
  }
})

test('/healthz answers without a login (for Docker and Uptime Kuma)', async () => {
  const s = boot(3606, { APP_USER: 'staff', APP_PASS: 'hunter2' })
  try {
    await wait(3606).catch(() => {})
    const r = await fetch('http://localhost:3606/healthz')
    assert.equal(r.status, 200)
    assert.equal(await r.text(), 'ok')
    assert.equal((await fetch('http://localhost:3606/data/rows')).status, 401, 'everything else still needs the login')
    assert.equal((await fetch('http://localhost:3606/data/now')).status, 401)
  } finally {
    s.kill()
  }
})

test('in-use trailers: closed without a token, token protected, only running or scheduled playlists, even with staff login on', async () => {
  const off = boot(3610, {})
  try {
    await wait(3610)
    assert.equal((await fetch('http://localhost:3610/api/in-use')).status, 401)
  } finally {
    off.kill()
  }
  const s = boot(3611, { ALLOW_SAMPLE_SAVE: '1', API_TOKEN: 'script-token-123', APP_USER: 'u', APP_PASS: 'p' })
  const B = 'http://localhost:3611'
  const staff = { Authorization: 'Basic ' + Buffer.from('u:p').toString('base64') }
  try {
    await wait3611()
    assert.equal((await fetch(B + '/api/in-use')).status, 401)
    assert.equal((await fetch(B + '/api/in-use', { headers: { Authorization: 'Bearer nope' } })).status, 401)
    assert.equal((await post(B + '/data/plans', makePayload(), staff)).status, 200)
    const get = async (today) => (await fetch(B + '/api/in-use?today=' + today, { headers: { Authorization: 'Bearer script-token-123' } })).json()
    const live = await get('2026-11-30')
    assert.ok(live.trailers.length >= 4, 'running playlist protects its trailers')
    assert.ok(live.trailers.every((t) => t.cpl && t.lastDay >= '2026-11-30' && t.playlists.length))
    assert.equal((await get('2026-12-02')).trailers.length, 0, 'finished playlists protect nothing')
  } finally {
    s.kill()
  }
  async function wait3611() {
    for (let i = 0; i < 50; i++) {
      try {
        await fetch(B + '/healthz')
        return
      } catch (e) {
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    throw new Error('server did not start')
  }
})

test('recent playlists: returns the saved trailers so a held over film can reuse them, behind the staff login', async () => {
  const s = boot(3612, { ALLOW_SAMPLE_SAVE: '1', APP_USER: 'u', APP_PASS: 'p' })
  const B = 'http://localhost:3612'
  const staff = { Authorization: 'Basic ' + Buffer.from('u:p').toString('base64') }
  try {
    await wait(3612).catch(() => {})
    for (let i = 0; i < 50; i++) {
      try {
        await fetch(B + '/healthz')
        break
      } catch (e) {
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    assert.equal((await fetch(B + '/data/recent')).status, 401, 'needs the staff login')
    const empty = await (await fetch(B + '/data/recent?today=2026-11-30', { headers: staff })).json()
    assert.deepEqual(empty.playlists, [])
    assert.equal((await post(B + '/data/plans', makePayload(), staff)).status, 200)
    const got = await (await fetch(B + '/data/recent?today=2026-11-30', { headers: staff })).json()
    assert.ok(got.playlists.length >= 1)
    const p = got.playlists[0]
    assert.equal(p.title, 'Hexed')
    assert.ok(p.start && p.end && p.planId)
    assert.ok(p.trailers.length >= 4 && p.trailers.every((t) => t.cpl && t.key), JSON.stringify(p.trailers))
    const old = await (await fetch(B + '/data/recent?today=2027-06-30', { headers: staff })).json()
    assert.deepEqual(old.playlists, [], 'plans older than 90 days are not offered')
  } finally {
    s.kill()
  }
})

test('a new save can take over from an older one, the history itself never changes', async () => {
  const s = boot(3613, { ALLOW_SAMPLE_SAVE: '1', API_TOKEN: 'tok' })
  const B = 'http://localhost:3613'
  const auth = { headers: { Authorization: 'Bearer tok' } }
  try {
    await wait(3613)
    const one = makePayload()
    const { id: a } = await (await post(B + '/data/plans', one)).json()
    // same film from the 27th on, with one trailer less
    const two = makePayload()
    two.replaces = [a, 999]
    two.plan.playlists.forEach((p) => {
      if (p.start < '2026-11-27') p.start = '2026-11-27'
    })
    const cut = one.plan.playlists[0].items.filter((i) => i.kind === 'trailer')[0].cpl
    two.plan.playlists.forEach((p) => (p.items = p.items.filter((i) => i.cpl !== cut)))
    const { id: b } = await (await post(B + '/data/plans', two)).json()
    const used = async (d) => (await (await fetch(B + '/api/in-use?today=' + d, auth)).json()).trailers.find((t) => t.cpl === cut)
    assert.equal((await used('2026-11-25')).lastDay, '2026-11-26', 'the old plan still counts until the new one starts')
    assert.equal(await used('2026-11-27'), undefined)
    const recent = await (await fetch(B + '/data/recent?today=2026-11-25')).json()
    assert.deepEqual(recent.plans.map((p) => [p.id, p.end]), [[b, '2026-12-01'], [a, '2026-11-26']])
    const db = new DatabaseSync(path.join(tmp, 'h3613.db'))
    assert.equal(db.prepare('SELECT count(*) n FROM plans').get().n, 2)
    assert.throws(() => db.exec('DELETE FROM plan_replaced'), /permanent/)
    db.close()
  } finally {
    s.kill()
  }
})

test('shared draft: needs the current revision, a stale one never overwrites', async () => {
  const s = boot(3614, { ALLOW_SAMPLE_SAVE: '1' })
  const B = 'http://localhost:3614/data/draft'
  const put = (rev, note) => fetch(B, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rev, state: { films: [], slots: [], note } }) })
  try {
    await wait(3614)
    assert.deepEqual(await (await fetch(B)).json(), { rev: 0, state: null })
    assert.equal((await (await put(0, 'a')).json()).rev, 1)
    assert.equal((await put(0, 'b')).status, 409)
    assert.equal((await (await fetch(B)).json()).state.note, 'a')
    assert.equal((await (await put(1, 'c')).json()).rev, 2)
    assert.equal((await fetch(B, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"rev":2}' })).status, 400)
  } finally {
    s.kill()
  }
})

test('the script checking in is remembered, and out of date playlists are listed for it', async () => {
  const s = boot(3615, { ALLOW_SAMPLE_SAVE: '1', API_TOKEN: 'tok' })
  const B = 'http://localhost:3615'
  try {
    await wait(3615)
    assert.equal((await (await fetch(B + '/data/rows')).json()).scriptSeen, null)
    const now = async () => (await fetch(B + '/data/now')).json()
    const { app, ...rest } = await now()
    assert.match(app, /^[0-9a-f]{12}$/) // the version of the site, an open page loads itself again when it changes
    assert.deepEqual(rest, { mark: '', plan: 0, rev: 0, scriptSeen: null })
    const p = makePayload()
    p.plan.playlists[0].items.find((i) => i.kind === 'trailer').cpl = 'Gone_TLR-1'
    await post(B + '/data/plans', p)
    const got = await (await fetch(B + '/api/in-use?today=2026-11-25', { headers: { Authorization: 'Bearer tok' } })).json()
    assert.ok(got.problems.some((x) => /Gone_TLR-1/.test(x.text) && x.playlist && x.planId === 1), JSON.stringify(got.problems))
    assert.ok((await (await fetch(B + '/data/rows')).json()).scriptSeen)
    assert.equal((await now()).plan, 1, 'an open page sees that a week was saved')
  } finally {
    s.kill()
  }
})

test('script upload: token only, feeds the builder, never emptied by a bad run, rules move over once', async () => {
  const s = boot(3616, { API_TOKEN: 'tok', ADMIN_PASSWORD: 'pw' })
  const B = 'http://localhost:3616'
  const auth = { Authorization: 'Bearer tok' }
  const headers = Object.keys(sample[0])
  const pd = { name: 'Playlist Data', headers, rows: sample.map((r) => headers.map((h) => r[h])) }
  const send = (body, h) => post(B + '/api/in-use', body, h || auth)
  try {
    await wait(3616)
    const rows = async () => (await fetch(B + '/data/rows')).json()
    const ask = async () => (await fetch(B + '/api/in-use?today=2026-11-25', { headers: auth })).json()
    assert.equal((await rows()).source, 'sample')
    assert.equal((await ask()).rules, null)
    assert.equal((await send({ tabs: [pd] }, { Authorization: 'Bearer no' })).status, 401)
    assert.equal((await send({ mark: 'm1', tabs: [pd, { name: 'Delete', headers: [], rows: [['Old_TLR-1', 'why']] }], rules: [{ slug: 'Hexed', action: 'map', tmdb: '123' }, { slug: 'x', action: 'BOGUS' }] })).status, 200)
    const got = await rows()
    assert.equal(got.source, 'script')
    assert.equal(got.canSave, true, 'real data, so saving is on even without DATA_SOURCE=sheet')
    assert.equal(PB.loadData(got.rows).features.length, PB.loadData(sample).features.length)
    const back = await ask()
    assert.equal(back.mark, 'm1')
    assert.deepEqual(back.rules, [{ slug: 'HEXED', action: 'MAP', tmdb: '123', release: '', note: '' }])
    // broken uploads change nothing, an upload without playlist data keeps the last one
    assert.equal((await send({ tabs: [Object.assign({}, pd, { rows: [] })] })).status, 400)
    assert.equal((await send({ tabs: [{ name: 'Playlist Data', headers: ['a'], rows: [['b']] }] })).status, 400)
    assert.equal((await send({ mark: 'm2', tabs: [{ name: 'Delete', headers: [], rows: [] }], rules: [{ slug: 'Other', action: 'IGNORE' }] })).status, 200)
    assert.equal((await rows()).rows.length, sample.length)
    assert.equal((await ask()).rules.length, 1, 'the sheet rules are only taken once')

    // admin side
    assert.equal((await fetch(B + '/manage/api/trailers')).status, 401)
    assert.equal((await post(B + '/manage/api/rules', { slug: 'a', action: 'KEEP' })).status, 401)
    const login = await post(B + '/manage/api/login', { password: 'pw' })
    const cookie = { Cookie: login.headers.get('set-cookie').split(';')[0] }
    const t = await (await fetch(B + '/manage/api/trailers', { headers: cookie })).json()
    assert.deepEqual(t.tabs.Delete.rows, [])
    assert.equal(t.tabs['Playlist Data'], undefined)
    const rule = (b, method) => fetch(B + '/manage/api/rules', { method: method || 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, cookie), body: JSON.stringify(b) })
    assert.equal((await rule({ slug: 'New-Film', action: 'MAP', tmdb: 'abc' })).status, 400)
    assert.equal((await rule({ slug: 'New-Film', action: 'MAP' })).status, 400)
    assert.equal((await rule({ slug: 'New-Film', action: 'MAP', tmdb: '77' })).status, 200)
    assert.equal((await rule({ slug: 'New-Film', action: 'ALLOW' })).status, 200)
    assert.equal((await rule({ slug: 'HEXED', action: 'MAP' }, 'DELETE')).status, 200)
    assert.deepEqual((await ask()).rules.map((r) => [r.slug, r.action, r.tmdb]), [['NEW-FILM', 'ALLOW', ''], ['NEW-FILM', 'MAP', '77']])
  } finally {
    s.kill()
  }
})

test('everything under /api needs the token, so a proxy can let /api/* through', async () => {
  const s = boot(3617, { API_TOKEN: 'tok', ALLOW_SAMPLE_SAVE: '1' })
  const B = 'http://localhost:3617'
  const auth = { Authorization: 'Bearer tok' }
  try {
    await wait(3617)
    for (const p of ['script', 'in-use', 'rows', 'pair/x', 'plans', 'recent', 'draft', 'whatever', ''])
      for (const method of ['GET', 'POST', 'PUT', 'DELETE']) assert.equal((await fetch(`${B}/api/${p}`, { method })).status, 401, `${method} /api/${p}`)
    assert.equal((await fetch(B + '/api/script', { headers: auth })).status, 200)
    assert.equal((await fetch(B + '/api/in-use', { headers: auth })).status, 200, 'the old name still works')
    assert.equal((await fetch(B + '/api/rows', { headers: auth })).status, 404)
    assert.equal((await fetch(B + '/data/rows')).status, 200)
    // a proxy that lets /api/* through must not be a way around to the private part (fetch would tidy the path, so ask by hand)
    for (const path of ['/api/../data/rows', '/api/%2e%2e/data/rows', '/api/..%2fdata/rows', '/api//data/rows', '/api/../index.html'])
      assert.equal(await new Promise((ok, no) => require('node:http').get({ port: 3617, path }, (r) => (r.resume(), ok(r.statusCode))).on('error', no)), 401, path)
  } finally {
    s.kill()
  }
})

test('pairing: a computer only gets in after approval on the admin page, and then the door closes', async () => {
  const s = boot(3618, { ADMIN_PASSWORD: 'pw' })
  const B = 'http://localhost:3618'
  const hash = (k) => require('node:crypto').createHash('sha256').update(k).digest('hex')
  const ask = (key, name) => post(B + '/api/pair', { id: hash(key), name })
  const use = async (key) => (await fetch(B + '/api/script', { headers: { Authorization: 'Bearer ' + key } })).status
  try {
    await wait(3618)
    const login = await post(B + '/manage/api/login', { password: 'pw' })
    const H = { Cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' }
    const admin = (method, body) => fetch(B + '/manage/api/pairing', { method, headers: H, body: body && JSON.stringify(body) })
    assert.equal((await post(B + '/api/pair', { id: 'x' })).status, 400)
    assert.equal((await ask('theatre', 'BOOTH')).status, 202)
    assert.equal((await ask('stranger', 'BOOTH')).status, 202)
    assert.equal(await use('theatre'), 401, 'asking alone opens nothing')
    assert.equal(await use(hash('theatre')), 401, 'the id is not the key')
    const p = await (await admin('GET')).json()
    assert.equal(p.pending.length, 2)
    const mine = p.pending.find((x) => x.id === hash('theatre'))
    assert.equal(mine.code, (hash('theatre').slice(0, 4) + '-' + hash('theatre').slice(4, 8)).toUpperCase())
    assert.equal((await post(B + '/manage/api/pairing', { approve: mine.id })).status, 401, 'admin login needed')
    assert.equal((await admin('POST', { approve: mine.id })).status, 200)
    assert.equal(await use('theatre'), 200)
    assert.equal(await use('stranger'), 401)
    assert.equal((await ask('late', 'x')).status, 403, 'closed after the first approval')
    const way = (await (await admin('GET')).json()).way
    assert.deepEqual([way.via, way.path], ['paired', '/api/script'])
    assert.equal((await (await admin('GET')).json()).pending.length, 0)
    assert.equal((await admin('POST', { open: true })).status, 200)
    assert.equal((await ask('late', 'x')).status, 202, 'opened again on purpose')
    for (let i = 0; i < 12; i++) await ask('spam' + i, 'x')
    assert.equal((await (await admin('GET')).json()).pending.length, 10, 'can not be flooded')
    await admin('DELETE', { id: mine.id })
    assert.equal(await use('theatre'), 401, 'disconnected')
  } finally {
    s.kill()
  }
})
