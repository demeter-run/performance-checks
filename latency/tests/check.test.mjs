// latency/check.js run by k6 against a local stub. Needs k6 on PATH, or its
// path in K6. Run from the repository root: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { embed } from '../embed.mjs'

const K6 = process.env.K6 || 'k6'
const LATENCY = fileURLToPath(new URL('..', import.meta.url))
const TABLE = JSON.parse(readFileSync(join(LATENCY, 'lookup-table.mainnet.json'), 'utf8'))
const REQUESTS = JSON.parse(readFileSync(join(LATENCY, 'requests.json'), 'utf8'))
const KEY = 'test-key-7f3a19'
const N = REQUESTS.endpoints.length

// A Blockfrost-shaped stub: 200 to everything, 500 where `fail` says, and
// Cloudflare's trace naming `colo`. It records each request's path,
// headers and the client port its connection came from. `close` ends every
// connection after its answer; `hang` never answers.
async function stub({ fail = () => false, colo = 'FRA', close = false, hang = false } = {}) {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ path: req.url, headers: req.headers, port: req.socket.remotePort })
    if (hang) return
    if (close) res.setHeader('connection', 'close')
    if (req.url === '/cdn-cgi/trace') return res.end(`fl=1\ncolo=${colo}\n`)
    res.writeHead(fail(req.url) ? 500 : 200, { 'content-type': 'application/json' })
    res.end('{"answer":"body-never-logged"}')
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const shut = () => new Promise((ok) => (server.closeAllConnections(), server.close(ok)))
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: shut }
}

// Runs k6 once; returns its output and the metric points it wrote.
async function k6(env, script = join(LATENCY, 'check.js')) {
  const dir = mkdtempSync(join(tmpdir(), 'latency-k6-'))
  try {
    const out = join(dir, 'points.json')
    const child = spawn(K6, ['run', '--quiet', '--log-format', 'raw', '--out', `json=${out}`, script], {
      env: { PATH: process.env.PATH, HOME: dir, API_KEY: KEY, ...env },
    })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    const code = await new Promise((ok, fail) => child.on('error', fail).on('close', ok))
    const points = readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((p) => p.type === 'Point')
    return { code, output, points, raw: readFileSync(out, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const of = (points, metric) => points.filter((p) => p.metric === metric).map((p) => ({ value: p.data.value, ...p.data.tags }))

test('every request is tagged with its pattern, scenario, weight, table, script and measured connection', async () => {
  const s = await stub()
  try {
    const { code, points } = await k6({ BASE_URL: s.url, SEED: 'tags', LOCATION: 'Ohio' })
    assert.equal(code, 0)
    const requests = of(points, 'latency_request_ms')
    assert.equal(requests.length, 2 * N + REQUESTS.wallet.length)
    for (const r of requests) {
      assert.ok(REQUESTS.endpoints.includes(r.name) || REQUESTS.wallet.includes(r.name), r.name)
      assert.ok(['endpoints', 'wallet'].includes(r.scenario))
      assert.ok(['none', 'light', 'medium', 'heavy'].includes(r.weight), r.weight)
      assert.equal(r.table, 'cardano-mainnet/1')
      assert.match(r.script, /^latency-v\d+\.\d+\.\d+$/)
      assert.ok(['new', 'warm'].includes(r.connection))
      assert.ok(!/addr1|stake1|pool1|[0-9a-f]{56}/.test(JSON.stringify(r)), 'a tag holds an id')
    }
    for (const p of points.filter((p) => p.metric.startsWith('http_req'))) assert.equal(p.data.tags.url, undefined)
    assert.deepEqual(of(points, 'latency_request_ms').filter((r) => r.scenario === 'wallet').map((r) => Number(r.step)), REQUESTS.wallet.map((_, i) => i + 1))
  } finally {
    await s.close()
  }
})

test('the new pass opens a connection per request; the warm pass rides one after its opener', async () => {
  const s = await stub()
  try {
    const { points } = await k6({ BASE_URL: s.url, SEED: 'conn', LOCATION: 'Ohio', SCENARIOS: 'endpoints' })
    const requests = of(points, 'latency_request_ms')
    assert.deepEqual(requests.slice(0, N).map((r) => r.connection), Array(N).fill('new'))
    assert.deepEqual(requests.slice(N).map((r) => r.connection), Array(N).fill('warm'))
    const connects = points.filter((p) => p.metric === 'http_req_connecting' && p.data.tags.scenario === 'endpoints').map((p) => p.data.value)
    // The opener, then the warm pass: no connect time after the opener.
    assert.ok(connects[N] > 0)
    assert.deepEqual(connects.slice(N + 1), Array(N).fill(0))
    const ports = s.seen.filter((r) => r.path !== '/health').map((r) => r.port)
    assert.equal(new Set(ports.slice(0, N)).size, N)
    assert.equal(new Set(ports.slice(N)).size, 1)
  } finally {
    await s.close()
  }
})

test('the wallet sequence runs on one connection and records its total', async () => {
  const s = await stub()
  try {
    const { points, output } = await k6({ BASE_URL: s.url, SEED: 'wallet', LOCATION: 'Ohio', SCENARIOS: 'wallet' })
    const calls = of(points, 'latency_request_ms')
    assert.deepEqual(calls.map((r) => r.connection), ['new', ...Array(calls.length - 1).fill('warm')])
    const [total] = of(points, 'latency_wallet_total_ms')
    assert.equal(total.connection, 'warm')
    assert.equal(total.status, 'ok')
    assert.ok(Math.abs(total.value - calls.reduce((a, r) => a + r.value, 0)) < 1e-6)
    assert.match(output, /wallet 14\/14 total=\d+ms on one connection/)
    const row = TABLE.wallet.find((w) => s.seen.some((r) => r.path === `/addresses/${w.address}/utxos`))
    assert.ok(row, 'the wallet calls come from one row of the table')
    assert.ok(s.seen.some((r) => r.path === `/blocks/${row.block}`) && s.seen.some((r) => r.path === `/txs/${row.hash}/metadata`))
    const assets = s.seen.filter((r) => r.path.startsWith('/assets/')).map((r) => r.path)
    assert.deepEqual(assets, row.assets.map((a) => `/assets/${a}`), 'the two tokens are the row\'s own')
    for (const r of calls) assert.equal(r.weight, /\{/.test(r.name) ? row.weight : 'none', r.name)
    assert.equal(total.weight, row.weight)
  } finally {
    await s.close()
  }
})

test("a 500 on one endpoint fails that endpoint's check only, and the run goes on", async () => {
  const s = await stub({ fail: (path) => /^\/pools\/pool1[a-z0-9]+$/.test(path) })
  try {
    const { code, points, output } = await k6({ BASE_URL: s.url, SEED: 'fail', LOCATION: 'Ohio', SCENARIOS: 'endpoints', WARM: '0' })
    assert.equal(code, 0)
    const requests = of(points, 'latency_request_ms')
    assert.equal(requests.length, N)
    assert.deepEqual(requests.filter((r) => r.status !== '200').map((r) => r.name), ['/pools/{pool_id}'])
    const failed = points.filter((p) => p.metric === 'checks' && p.data.value === 0).map((p) => p.data.tags.check)
    assert.deepEqual(failed, ['endpoints new /pools/{pool_id} is 200'])
    assert.match(output, /endpoints new 13\/14; failed: endpoints new \/pools\/\{pool_id\} status=500/)
    assert.ok(!output.includes('body-never-logged'))
  } finally {
    await s.close()
  }
})

test('the key travels in its header only: never in a URL, a tag or the output', async () => {
  const s = await stub()
  try {
    const { output, raw } = await k6({ BASE_URL: s.url, SEED: 'key', LOCATION: 'Ohio', KEY_HEADER: 'x-probe-key' })
    for (const r of s.seen.filter((r) => r.path !== '/cdn-cgi/trace')) {
      assert.equal(r.headers['x-probe-key'], KEY)
      assert.ok(!r.path.includes(KEY))
    }
    assert.ok(!output.includes(KEY))
    assert.ok(!raw.includes(KEY))
  } finally {
    await s.close()
  }
})

test('a fixed seed draws the same ids; places in one run draw different ones', async () => {
  const s = await stub()
  try {
    const paths = async (env) => {
      const from = s.seen.length
      await k6({ BASE_URL: s.url, SCENARIOS: 'endpoints', WARM: '0', ...env })
      return s.seen.slice(from).map((r) => r.path)
    }
    const a = await paths({ SEED: 'same', LOCATION: 'Frankfurt' })
    const b = await paths({ SEED: 'same', LOCATION: 'Frankfurt' })
    assert.deepEqual(a, b)
    const other = await paths({ SEED: 'other', LOCATION: 'Frankfurt' })
    assert.notDeepEqual(a, other)
    const stake = (list) => list.find((p) => /^\/accounts\/stake1[a-z0-9]+$/.test(p))
    const places = ['Ohio', 'NorthVirginia', 'Frankfurt', 'SaoPaulo', 'Singapore']
    const drawn = []
    for (const place of places) drawn.push(stake(await paths({ SEED: 'same', LOCATION: place })))
    assert.equal(new Set(drawn).size, places.length, 'two places drew the same stake address')
  } finally {
    await s.close()
  }
})

test('each place asks for the wallet row draws() names for it, a different row per place', async () => {
  const s = await stub()
  const dir = mkdtempSync(join(tmpdir(), 'latency-wallet-'))
  try {
    const seed = 'wallet-places'
    const places = ['Ohio', 'NorthVirginia', 'Frankfurt', 'SaoPaulo', 'Singapore']
    const script = join(dir, 'rows.js')
    writeFileSync(script, `import { draws } from ${JSON.stringify(join(LATENCY, 'check.js'))}
export default function () {
  console.log(JSON.stringify(${JSON.stringify(places)}.map((p) => draws(${JSON.stringify(seed)}, p).wallet.row)))
}
`)
    const replay = await k6({ BASE_URL: 'http://127.0.0.1:1' }, script)
    assert.equal(replay.code, 0, replay.output)
    const expected = JSON.parse(replay.output.split('\n').find((l) => l.startsWith('[')))
    const asked = []
    for (const place of places) {
      const from = s.seen.length
      const run = await k6({ BASE_URL: s.url, SEED: seed, LOCATION: place, SCENARIOS: 'wallet' })
      assert.equal(run.code, 0, run.output)
      const rows = s.seen.slice(from).map((r) => /^\/addresses\/([^/?]+)\/utxos$/.exec(r.path)).filter(Boolean).map((m) => m[1])
      assert.equal(rows.length, 1, `${place}: ${run.output}`)
      asked.push(rows[0])
    }
    assert.deepEqual(asked, expected, 'the run asks for the rows draws() replays')
    assert.equal(new Set(asked).size, places.length, 'two places asked for the same wallet row')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await s.close()
  }
})

test('the wallet rows hold ids of their own: none in another kind, none in another row', () => {
  const values = (entry) => Object.entries(entry).filter(([k]) => k !== 'weight' && k !== 'why').flatMap(([, v]) => [].concat(v).map(String))
  const others = new Set(Object.entries(TABLE).filter(([k, v]) => Array.isArray(v) && k !== 'wallet').flatMap(([, v]) => v.flatMap(values)))
  const seen = new Set()
  for (const row of TABLE.wallet) {
    assert.equal(row.assets.length, 2, row.address)
    assert.ok(['light', 'medium', 'heavy'].includes(row.weight), row.address)
    for (const id of values(row)) {
      assert.ok(!others.has(id), `${id} is in another kind too`)
      assert.ok(!seen.has(id), `${id} is in two wallet rows`)
      seen.add(id)
    }
  }
})

test("without a place, the check asks Cloudflare's trace and logs the seed", async () => {
  const s = await stub({ colo: 'SIN' })
  try {
    const { output } = await k6({ BASE_URL: s.url, SCENARIOS: 'endpoints', WARM: '0', RUNNER: 'test' })
    assert.equal(s.seen[0].path, '/cdn-cgi/trace')
    assert.match(output, /latency-v\S+ table=cardano-mainnet\/1 seed=\d+\/test place=SIN offset=4 warm=off/)
  } finally {
    await s.close()
  }
})

test('past the run budget, the rest is recorded as not sent', async () => {
  const s = await stub()
  try {
    const { points, output } = await k6({ BASE_URL: s.url, SEED: 'budget', LOCATION: 'Ohio', RUN_BUDGET_S: '-1' })
    assert.equal(of(points, 'latency_request_ms').length, 0)
    assert.equal(of(points, 'latency_not_sent').reduce((a, r) => a + r.value, 0), 2 * N + REQUESTS.wallet.length)
    assert.match(output, /not sent \(run budget\)/)
  } finally {
    await s.close()
  }
})

test('the embedded form runs alone, without local files or an environment', async () => {
  const s = await stub()
  const dir = mkdtempSync(join(tmpdir(), 'latency-embed-'))
  try {
    const file = join(dir, 'check.embedded.js')
    writeFileSync(file, embed({ table: TABLE, env: { BASE_URL: s.url, WARM: '0', LOCATION: 'Ohio', API_KEY: KEY } }))
    const { code, points } = await k6({ API_KEY: '' }, file)
    assert.equal(code, 0)
    assert.equal(of(points, 'latency_request_ms').length, N + REQUESTS.wallet.length)
    assert.ok(s.seen.every((r) => r.path === '/cdn-cgi/trace' || r.headers.project_id === KEY))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await s.close()
  }
})

test('cloud.js runs the check once in each of the five load zones', async () => {
  const child = spawn(K6, ['inspect', '-e', 'BASE_URL=http://127.0.0.1:1', join(LATENCY, 'cloud.js')], { env: { PATH: process.env.PATH, HOME: tmpdir() } })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  assert.equal(await new Promise((ok) => child.on('close', ok)), 0)
  const options = JSON.parse(out)
  assert.deepEqual(Object.values(options.cloud.distribution).map((z) => z.percent), [20, 20, 20, 20, 20])
  assert.equal(options.scenarios.check.vus, 5)
  assert.equal(options.scenarios.check.iterations, 1)
  // Grafana Cloud k6 refuses a test that turns any of these off.
  for (const tag of ['status', 'method', 'name', 'group', 'check', 'error']) assert.ok(options.systemTags.includes(tag), tag)
  assert.ok(!options.systemTags.includes('url'))
})

test('a request that never had a connection is new, and so is a wallet of them', async () => {
  const s = await stub()
  await s.close()
  const { code, points } = await k6({ BASE_URL: s.url, SEED: 'refused', LOCATION: 'Ohio' })
  assert.equal(code, 0)
  const requests = of(points, 'latency_request_ms')
  assert.equal(requests.length, 2 * N + REQUESTS.wallet.length)
  for (const r of requests) assert.deepEqual([r.connection, r.status], ['new', '0'], r.name)
  const [total] = of(points, 'latency_wallet_total_ms')
  assert.deepEqual([total.connection, total.status], ['new', 'failed'])
})

test('a runner that keeps no connection gets every request filed as new, whatever the pass meant', async () => {
  const s = await stub({ close: true })
  try {
    const { points, output } = await k6({ BASE_URL: s.url, SEED: 'close', LOCATION: 'Ohio' })
    const requests = of(points, 'latency_request_ms')
    assert.equal(requests.length, 2 * N + REQUESTS.wallet.length)
    for (const r of requests) assert.deepEqual([r.connection, r.status], ['new', '200'], r.name)
    assert.equal(of(points, 'latency_wallet_total_ms')[0].connection, 'new')
    assert.match(output, /wallet 14\/14 total=\d+ms on 14 connections/)
  } finally {
    await s.close()
  }
})

test('second draws spread the ids no place drew first, and share as few as the table allows, never with the same places', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'latency-draws-'))
  try {
    const places = ['Ohio', 'NorthVirginia', 'Frankfurt', 'SaoPaulo', 'Singapore']
    const seeds = Array.from({ length: 40 }, (_, i) => 'spread-' + i)
    const script = join(dir, 'draws.js')
    writeFileSync(script, `import { draws } from ${JSON.stringify(join(LATENCY, 'check.js'))}
export default function () {
  const out = {}
  for (const seed of ${JSON.stringify(seeds)}) out[seed] = ${JSON.stringify(places)}.map((p) => draws(seed, p))
  console.log(JSON.stringify(out))
}
`)
    const { code, output } = await k6({ BASE_URL: 'http://127.0.0.1:1' }, script)
    assert.equal(code, 0, output)
    const all = JSON.parse(output.split('\n').find((l) => l.startsWith('{')))
    const sharedBy = {}
    for (const seed of seeds) {
      const byPlace = all[seed]
      for (const kind of Object.keys(byPlace[0].endpoints)) {
        const fresh = byPlace.map((d) => d.endpoints[kind].new)
        const warm = byPlace.map((d) => d.endpoints[kind].warm)
        assert.equal(new Set(fresh).size, places.length, `${seed} ${kind}: two places drew the same first id`)
        assert.equal(new Set(warm).size, places.length, `${seed} ${kind}: two places drew the same warm id`)
        warm.forEach((id, p) => assert.notEqual(id, fresh[p], `${seed} ${kind}: ${places[p]} drew its own id twice`))
        const sharing = places.filter((_, p) => fresh.includes(warm[p]))
        assert.equal(sharing.length, Math.max(0, 2 * places.length - TABLE[kind].length), `${seed} ${kind}`)
        for (const place of sharing) (sharedBy[kind] ||= new Set()).add(place)
      }
      // The wallet: a row per place, and none of its ids among the endpoints' draws.
      assert.equal(new Set(byPlace.map((d) => d.wallet.row)).size, places.length, `${seed}: two places drew the same wallet row`)
      const asked = new Set(byPlace.flatMap((d) => Object.values(d.endpoints).flatMap((e) => [e.new, e.warm])))
      for (const d of byPlace) for (const id of [d.wallet.row, ...d.wallet.assets]) assert.ok(!asked.has(id), `${seed}: the wallet asks ${id}, an endpoints id`)
    }
    // Over many runs, every place takes its turn sharing.
    for (const kind of Object.keys(sharedBy)) assert.equal(sharedBy[kind].size, places.length, kind)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cloud.js names its runner in the seed, and RUNNER overrides it', async () => {
  const s = await stub()
  try {
    const cloud = await k6({ BASE_URL: s.url, LOCATION: 'Ohio', SCENARIOS: 'endpoints', WARM: '0' }, join(LATENCY, 'cloud.js'))
    assert.equal(cloud.code, 0)
    assert.match(cloud.output, /seed=\d+\/cloud-k6 place=Ohio/)
    const plain = await k6({ BASE_URL: s.url, LOCATION: 'Ohio', SCENARIOS: 'endpoints', WARM: '0' })
    assert.match(plain.output, /seed=\d+ place=Ohio/)
    const given = await k6({ BASE_URL: s.url, LOCATION: 'Ohio', SCENARIOS: 'endpoints', WARM: '0', RUNNER: 'mine' }, join(LATENCY, 'cloud.js'))
    assert.match(given.output, /seed=\d+\/mine place=Ohio/)
  } finally {
    await s.close()
  }
})

test("each run records its start once, a value no other run has", async () => {
  const s = await stub()
  try {
    const before = Date.now()
    const one = await k6({ BASE_URL: s.url, LOCATION: 'Ohio', SCENARIOS: 'endpoints', WARM: '0', TARGET: 'demeter' })
    const two = await k6({ BASE_URL: s.url, LOCATION: 'Ohio', SCENARIOS: 'endpoints', WARM: '0', TARGET: 'demeter' })
    const [a] = of(one.points, 'latency_run_start_ms')
    const [b] = of(two.points, 'latency_run_start_ms')
    assert.equal(of(one.points, 'latency_run_start_ms').length, 1)
    assert.ok(a.value >= before && b.value > a.value, `${before} ${a.value} ${b.value}`)
    assert.deepEqual([a.target, a.table], ['demeter', 'cardano-mainnet/1'])
    assert.match(a.script, /^latency-v\d+\.\d+\.\d+$/)
    // The start comes before the run's first request.
    const [first] = one.points.filter((p) => p.metric === 'latency_request_ms')
    assert.ok(Date.parse(first.data.time) >= a.value)
  } finally {
    await s.close()
  }
})

test('the run ends within its budget: the clock starts before locating, and a request goes only if its timeout fits', async () => {
  const s = await stub({ hang: true })
  try {
    const { points } = await k6({ BASE_URL: s.url, SEED: 'slow', SCENARIOS: 'endpoints', WARM: '0', TIMEOUT_S: '1', RUN_BUDGET_S: '3' })
    assert.equal(s.seen[0].path, '/cdn-cgi/trace')
    const [iteration] = of(points, 'iteration_duration')
    assert.ok(iteration.value < 3400, `the run took ${iteration.value} ms`)
    const sent = of(points, 'latency_request_ms')
    const notSent = of(points, 'latency_not_sent')
    assert.ok(sent.length >= 1 && sent.length <= 2, String(sent.length))
    assert.equal(sent.length + notSent.reduce((a, r) => a + r.value, 0), N)
    for (const r of notSent) assert.deepEqual([r.connection, r.scenario], ['new', 'endpoints'])
    assert.ok(notSent.every((r) => REQUESTS.endpoints.includes(r.name)))
  } finally {
    await s.close()
  }
})
