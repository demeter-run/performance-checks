// latency/snapshot/snapshot.mjs against recorded series (fixtures/series.json,
// written by fixtures/make-series.mjs) and a stub of the Grafana proxy, and
// against recorded k6 API answers (fixtures/k6-answers.json) and a stub of it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, fetchK6, fetchSeries, quantile, readK6, runs, validate, write } from '../snapshot/snapshot.mjs'
import { NOW } from './fixtures/make-series.mjs'

const SERIES = JSON.parse(readFileSync(new URL('./fixtures/series.json', import.meta.url), 'utf8'))
const REQUESTS = JSON.parse(readFileSync(new URL('../requests.json', import.meta.url), 'utf8'))
const snapshot = () => build(runs(SERIES), { now: NOW })
const find = (list, keys) => list.filter((r) => Object.entries(keys).every(([k, v]) => r[k] === v))

// The fixture's Ohio /txs/{hash} runs: run k is worth 100 + k % 50 ms, k
// hours and 10 minutes ago; run 5 failed.
function expected(hours, q) {
  const ok = []
  for (let k = 0; k * 3600 + 600 < hours * 3600; k++) if (k !== 5) ok.push(100 + (k % 50))
  ok.sort((a, b) => a - b)
  const pos = q * (ok.length - 1)
  return ok[Math.floor(pos)] + (ok[Math.ceil(pos)] - ok[Math.floor(pos)]) * (pos - Math.floor(pos))
}

test('the snapshot validates against the schema', () => {
  assert.doesNotThrow(() => validate(snapshot()))
})

test("one run is one change of the run's start; its rewrites are not runs", () => {
  assert.equal(runs(SERIES).filter((r) => r.labels.probe === 'Ohio' && r.labels.name === '/txs/{hash}').length, 192)
})

test('figures carry their percentile, run count and failure count', () => {
  const [row] = find(snapshot().rows, { location: 'Ohio', scenario: 'endpoints', endpoint: '/txs/{hash}', connection: 'new' })
  assert.equal(row.empty, false)
  assert.deepEqual(row.p50_24h, { value_ms: Math.round(expected(24, 0.5) * 10) / 10, runs: 24, failures: 1, not_sent: 0 })
  assert.deepEqual(row.p95_7d, { value_ms: Math.round(expected(168, 0.95) * 10) / 10, runs: 168, failures: 1, not_sent: 0 })
  assert.equal(row.script, 'latency-v1.0.0')
  assert.equal(row.table, 'cardano-mainnet/1')
})

test('a location with no runs yields rows marked empty, not zeros', () => {
  const s = snapshot()
  const virginia = s.rows.filter((r) => r.location === 'NorthVirginia')
  assert.equal(virginia.length, 2 * (REQUESTS.endpoints.length + REQUESTS.wallet.length))
  for (const r of [...virginia, ...find(s.sequences, { location: 'NorthVirginia' }), ...find(s.pooled, { location: 'NorthVirginia' })]) {
    assert.equal(r.empty, true)
    assert.equal(r.p50_24h, undefined)
    assert.equal(r.p95_7d, undefined)
    assert.equal(r.p95_24h, undefined)
  }
  for (const r of find(s.rows, { connection: 'warm' })) assert.equal(r.empty, true)
  assert.equal(s.not_read.length, 1)
})

test('a row with runs in the week but none in the day has a null day figure', () => {
  const [row] = find(snapshot().rows, { location: 'Frankfurt', endpoint: '/epochs/latest', connection: 'new' })
  assert.deepEqual(row.p50_24h, { value_ms: null, runs: 0, failures: 0, not_sent: 0 })
  assert.deepEqual(row.p95_7d, { value_ms: 89.5, runs: 2, failures: 0, not_sent: 0 })
})

test('wallet calls keep their step, and the sequence total counts its failed runs', () => {
  const s = snapshot()
  const [step] = find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 9, connection: 'new' })
  assert.equal(step.endpoint, '/assets/{asset}')
  assert.deepEqual(step.p50_24h, { value_ms: 50, runs: 3, failures: 0, not_sent: 0 })
  assert.equal(find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 10, connection: 'new' })[0].empty, true)
  const [total] = find(s.sequences, { location: 'Ohio', connection: 'new' })
  assert.deepEqual(total.p50_24h, { value_ms: 630, runs: 3, failures: 1 })
})

test('locations the configuration does not list are kept, after the listed ones', () => {
  const locations = [...new Set(snapshot().rows.map((r) => r.location))]
  assert.deepEqual(locations, ['Ohio', 'NorthVirginia', 'Frankfurt', 'SaoPaulo', 'Singapore', 'Tokyo'])
})

test('the pooled p95 covers every endpoint of the scenario over a day', () => {
  const [pooled] = find(snapshot().pooled, { location: 'Ohio', scenario: 'endpoints', connection: 'new' })
  assert.deepEqual(pooled.p95_24h, { value_ms: Math.round(expected(24, 0.95) * 10) / 10, runs: 24, failures: 1, not_sent: 0 })
})

test('quantile interpolates between ranks and is null on nothing', () => {
  assert.equal(quantile([], 0.5), null)
  assert.equal(quantile([10], 0.95), 10)
  assert.equal(quantile([10, 20], 0.5), 15)
  assert.equal(quantile([1, 2, 3, 4, 5], 0.95), 4.8)
})

test('the schema refuses a zero standing in for an empty row', () => {
  const s = snapshot()
  const i = s.rows.findIndex((r) => r.empty)
  s.rows[i] = { ...s.rows[i], p50_24h: { value_ms: 0, runs: 0, failures: 0 } }
  assert.throws(() => validate(s), /does not match/)
})

test('it writes latest.json and the hour file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'latency-snapshot-'))
  try {
    const dated = write(snapshot(), dir)
    assert.equal(dated, join(dir, '2026', '12', '08', '13.json'))
    assert.equal(readFileSync(dated, 'utf8'), readFileSync(join(dir, 'latest.json'), 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('it reads 7 days, one query a day, and two check periods before them, through the data source proxy with the token', async () => {
  const asked = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stub')
    asked.push({ path: url.pathname, query: url.searchParams.get('query'), time: Number(url.searchParams.get('time')), auth: req.headers.authorization })
    const end = Number(url.searchParams.get('time'))
    const [, n, unit] = /\[(\d+)([ds])\]$/.exec(url.searchParams.get('query'))
    const range = Number(n) * (unit === 'd' ? 86400 : 1)
    const result = SERIES.map((s) => ({ metric: s.metric, values: s.values.filter(([t]) => t > end - range && t <= end) })).filter((s) => s.values.length)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ status: 'success', data: { resultType: 'matrix', result } }))
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  try {
    // fetchSeries asks for https; the stub speaks http, so the check is bypassed here only.
    const grafanaUrl = `http://127.0.0.1:${server.address().port}`
    await assert.rejects(fetchSeries({ grafanaUrl, token: 't', now: NOW }), /GRAFANA_URL must be https/)
    const got = await fetchSeries({ grafanaUrl, token: 'secret-token', now: NOW, insecure: true })
    assert.equal(asked.length, 8)
    const selector = '{__name__=~"probe_latency_request_ms|probe_latency_wallet_total_ms|probe_latency_not_sent|probe_latency_run_start_ms",target="demeter"}'
    for (const [day, a] of asked.entries()) {
      assert.equal(a.path, '/api/datasources/proxy/uid/grafanacloud-prom/api/v1/query')
      assert.equal(a.query, selector + (day < 7 ? '[1d]' : '[1800s]'))
      assert.equal(a.time, NOW - Math.min(day, 7) * 86400)
      assert.equal(a.auth, 'Bearer secret-token')
    }
    // Merged across days, the runs are the recorded ones within the week and the lead-in.
    const read = runs(SERIES).filter((r) => r.t > NOW - 7 * 86400 - 1800)
    assert.equal(runs(got).length, read.length)
  } finally {
    await new Promise((ok) => server.close(ok))
  }
})

// Series shaped as Synthetic Monitoring writes them: each run stamped with
// its time, then rewritten, restamped, every 2 minutes until 10 s before the
// next run; with the probe's run-start gauge, written the same way.
const COMMON = { probe: 'Ohio', job: 'Latency endpoints', instance: 'https://api.example', table: 'cardano-mainnet/1', script: 'latency-v1.0.0', target: 'demeter' }
const REQUEST = { scenario: 'endpoints', name: '/pools/{pool_id}', connection: 'new' }
function written(times, valueOf) {
  const out = []
  times.forEach((t, k) => {
    const next = k + 1 < times.length ? times[k + 1] : t + 900
    for (let at = t; at === t || at < next - 10; at += 120) out.push([at, String(valueOf(t, k))])
  })
  return out
}
function sm(times, values, labels = {}, metric = 'probe_latency_request_ms') {
  return [
    { metric: { __name__: metric, ...COMMON, ...REQUEST, ...labels }, values: written(times, (_, k) => values[k]) },
    { metric: { __name__: 'probe_latency_run_start_ms', ...COMMON }, values: written(times, (t) => t * 1000 + 1500) },
  ]
}
const every = (start, n) => Array.from({ length: n }, (_, k) => start + k * 900)
function scheduled(metric, labels, start, values) {
  return sm(every(start, values.length), values, labels, metric)[0]
}
const gauge = (...lists) => sm([...new Set(lists.flat())].sort((a, b) => a - b), [])[1]
const row = (series, keys) => find(build(runs(series), { now: NOW }).rows, { location: 'Ohio', scenario: 'endpoints', connection: 'new', ...keys })[0]

test('repeated equal values are as many runs as there were: failures before connect all count', () => {
  const failed = sm(every(NOW - 3 * 3600, 8), Array(8).fill(0), { status: '0' })
  assert.equal(runs(failed).length, 8)
  assert.deepEqual(row(failed, { endpoint: '/pools/{pool_id}' }).p50_24h, { value_ms: null, runs: 8, failures: 8, not_sent: 0 })
})

test("equal values keep counting when the check's schedule changes phase", () => {
  // A first run that took 60 s pushes the ticker back; an agent restart
  // picks a new offset mid-streak.
  const t0 = NOW - 4 * 3600
  const times = [t0, t0 + 960, t0 + 1860, t0 + 1860 + 433, t0 + 1860 + 433 + 900, t0 + 1860 + 433 + 1800]
  const failed = sm(times, Array(times.length).fill(10000.5), { status: '0' })
  assert.deepEqual(runs(failed).map((r) => r.t), times)
  assert.deepEqual(row(failed, { endpoint: '/pools/{pool_id}' }).p50_24h, { value_ms: null, runs: 6, failures: 6, not_sent: 0 })
})

test('without its run-start gauge, a series counts no runs', () => {
  assert.equal(runs([sm(every(NOW - 3600, 3), [5, 5, 5])[0]]).length, 0)
})

test('a run that began before the week is not counted from its rewrites inside it', () => {
  const series = sm([NOW - 7 * 86400 - 100, NOW - 3600], [700, 100], { status: '200' })
  assert.deepEqual(runs(series).map((r) => r.v), [700, 100])
  assert.deepEqual(row(series, { endpoint: '/pools/{pool_id}' }).p95_7d, { value_ms: 100, runs: 1, failures: 0, not_sent: 0 })
})

test('requests the run budget left unsent count in their figure, apart from the runs', () => {
  const sent = scheduled('probe_latency_request_ms', { status: '200' }, NOW - 2 * 3600, [120, 130, 140, 150])
  const unsent = scheduled('probe_latency_not_sent', {}, NOW - 3600, [1, 1, 1])
  const both = gauge(every(NOW - 2 * 3600, 4), every(NOW - 3600, 3))
  assert.deepEqual(row([sent, unsent, both], { endpoint: '/pools/{pool_id}' }).p50_24h, { value_ms: 135, runs: 4, failures: 0, not_sent: 3 })
  // A row only ever left unsent is not empty: it says so.
  const only = row([unsent, both], { endpoint: '/pools/{pool_id}' })
  assert.equal(only.empty, false)
  assert.deepEqual(only.p95_7d, { value_ms: null, runs: 0, failures: 0, not_sent: 3 })
  const [pooled] = find(build(runs([sent, unsent, both]), { now: NOW }).pooled, { location: 'Ohio', scenario: 'endpoints', connection: 'new' })
  assert.equal(pooled.p95_24h.not_sent, 3)
  assert.doesNotThrow(() => validate(build(runs([sent, unsent, both]), { now: NOW })))
})

test("a row's figures come from its newest run's script and table only", () => {
  const old = scheduled('probe_latency_request_ms', { status: '200' }, NOW - 6 * 86400, [500, 500, 600, 700])
  const v2 = { script: 'latency-v1.1.0', table: 'cardano-mainnet/2', status: '200' }
  const fresh = scheduled('probe_latency_request_ms', v2, NOW - 3600, [100, 110, 120])
  const r = row([old, fresh, gauge(every(NOW - 6 * 86400, 4), every(NOW - 3600, 3))], { endpoint: '/pools/{pool_id}' })
  assert.equal(r.script, 'latency-v1.1.0')
  assert.equal(r.table, 'cardano-mainnet/2')
  assert.deepEqual(r.p95_7d, { value_ms: 119, runs: 3, failures: 0, not_sent: 0 })
  assert.deepEqual(r.p50_24h, { value_ms: 110, runs: 3, failures: 0, not_sent: 0 })
})

const K6 = JSON.parse(readFileSync(new URL('./fixtures/k6-answers.json', import.meta.url), 'utf8'))
const AGGREGATE = /^\/cloud\/v5\/test_runs\((\d+)\)\/query_aggregate_k6\(metric='([a-z_]+)',query='([^']*)',start=([0-9T:Z-]+),end=([0-9T:Z-]+)\)$/

// A stub of the k6 API answering from the fixture; `answer` may override a
// path with a body, with a number for an HTTP error, or with
// [status, body] for an error with a body.
async function k6Stub(run, answer = () => null) {
  const asked = []
  // Taken once after listen: a request still in flight when a failed read
  // closes the stub must not ask the closed server for its address.
  let base
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stub')
    asked.push({ url: req.url, auth: req.headers.authorization, stack: req.headers['x-stack-id'] })
    let body = answer(url, base)
    const agg = AGGREGATE.exec(url.pathname)
    if (typeof body === 'number') {
      res.statusCode = body
      return res.end()
    }
    if (Array.isArray(body)) {
      res.statusCode = body[0]
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify(body[1]))
    }
    if (body) {
      // as given
    } else if (url.pathname === '/cloud/v6/load_tests/1483514/test_runs') {
      const page = K6.pages[Number(url.searchParams.get('$skip') || 0) / 2]
      body = page && { ...page, '@nextLink': base + page['@nextLink'] }
    } else if (agg) {
      body = { status: 'success', data: { resultType: 'vector', result: K6.aggregates[agg[1]]?.[agg[2]] ?? [] } }
    }
    res.statusCode = body ? 200 : 404
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(body || { error: 'not found' }))
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${server.address().port}`
  try {
    return await run(base, asked)
  } finally {
    await new Promise((ok) => server.close(ok))
  }
}
const k6Read = (api, extra = {}) => fetchK6({ token: 'k6-token', now: NOW, api, ...extra })

test("it reads the k6 test's completed runs of the week, one aggregate per metric and run, with the token and stack", async () => {
  await k6Stub(async (api, asked) => {
    const got = await k6Read(api)
    assert.equal(got.runs, 2)
    for (const a of asked) {
      assert.equal(a.auth, 'Bearer k6-token')
      assert.equal(a.stack, '1265911')
    }
    // The second page goes past the week, so the third is never asked.
    const pages = asked.filter((a) => a.url.startsWith('/cloud/v6/'))
    assert.deepEqual(pages.map((a) => new URL(a.url, 'http://stub').searchParams.get('$skip')), [null, '2'])
    const aggregates = asked.map((a) => AGGREGATE.exec(new URL(a.url, 'http://stub').pathname)).filter(Boolean)
    // The run refused at configuration and the one before the week are not read.
    assert.deepEqual([...new Set(aggregates.map((m) => m[1]))].sort(), ['9166500', '9166700'])
    assert.equal(aggregates.length, 6)
    const ohio = aggregates.find((m) => m[1] === '9166700' && m[2] === 'latency_request_ms')
    assert.equal(decodeURIComponent(ohio[3]), 'histogram_avg by (load_zone,scenario,name,step,connection,status,script,table,target)')
    const wallet = aggregates.find((m) => m[1] === '9166700' && m[2] === 'latency_wallet_total_ms')
    assert.equal(decodeURIComponent(wallet[3]), 'histogram_avg by (load_zone,connection,status,script,table,target)')
    assert.deepEqual([ohio[4], ohio[5]], ['2026-12-08T12:10:40Z', '2026-12-08T12:11:47Z'])
    const unsent = aggregates.find((m) => m[2] === 'latency_not_sent')
    assert.match(decodeURIComponent(unsent[3]), /^increase by \(/)
  })
})

test('k6 samples are the warm ones of the target, at the run, by the location config.json names', async () => {
  const { samples } = await k6Stub((api) => k6Read(api))
  assert.ok(samples.every((s) => s.labels.connection === 'warm' && s.labels.target === 'demeter'))
  assert.deepEqual([...new Set(samples.map((s) => s.labels.probe))].sort(), ['Ohio', 'SaoPaulo', 'amazon:jp:tokyo'])
  const s = validate(build([...runs(SERIES), ...samples], { now: NOW, k6: true }))
  assert.deepEqual(s.not_read, [])
  assert.match(s.source, /k6/)
  const [txs] = find(s.rows, { location: 'Ohio', scenario: 'endpoints', endpoint: '/txs/{hash}', connection: 'warm' })
  assert.deepEqual(txs.p50_24h, { value_ms: 35.9, runs: 1, failures: 0, not_sent: 0 })
  assert.deepEqual(txs.p95_7d, { value_ms: 39.9, runs: 2, failures: 0, not_sent: 0 })
  assert.equal(find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 1, connection: 'warm' })[0].p50_24h.value_ms, 30.4)
  assert.deepEqual(find(s.sequences, { location: 'Ohio', connection: 'warm' })[0].p50_24h, { value_ms: 552.3, runs: 1, failures: 0 })
  assert.deepEqual(find(s.rows, { location: 'SaoPaulo', endpoint: '/txs/{hash}', connection: 'warm' })[0].p50_24h, { value_ms: null, runs: 1, failures: 1, not_sent: 0 })
  assert.deepEqual(find(s.rows, { location: 'Ohio', endpoint: '/pools/{pool_id}', connection: 'warm' })[0].p95_7d, { value_ms: null, runs: 0, failures: 0, not_sent: 1 })
  // New connections stay the checks' own.
  assert.deepEqual(find(s.rows, { location: 'Ohio', endpoint: '/txs/{hash}', connection: 'new' }), find(snapshot().rows, { location: 'Ohio', endpoint: '/txs/{hash}', connection: 'new' }))
})

test('without the k6 test the warm rows are empty and not_read says why', () => {
  const s = validate(build(runs(SERIES), { now: NOW, k6: 'K6_READ_TOKEN was not set' }))
  assert.deepEqual(s.not_read.map((r) => [r.runner, r.why]), [['Grafana Cloud k6', 'K6_READ_TOKEN was not set']])
  for (const r of find(s.rows, { connection: 'warm' })) assert.equal(r.empty, true)
})

test('the k6 reader refuses a missing token, a failed answer and a link outside the API', async () => {
  await assert.rejects(k6Read('https://api.k6.io', { token: '' }), /K6_READ_TOKEN is not set/)
  await assert.rejects(k6Read('https://api.k6.io', { config: { target: 'demeter', k6: { stack_id: '1265911', load_test: 1 } } }), /whole numbers/)
  await k6Stub(async (api) => {
    await assert.rejects(k6Read(api), /^Error: k6 \/cloud\/v5\/test_runs\(9166700\)\/query_aggregate_k6\(metric='latency_wallet_total_ms'.* answered HTTP 500$/)
  }, (url) => (url.pathname.includes('9166700') && url.pathname.includes('wallet') ? 500 : null))
  await k6Stub(
    async (api) => assert.rejects(k6Read(api), /links outside the API/),
    (url) => (url.pathname.endsWith('/test_runs') ? { value: K6.pages[0].value, '@nextLink': 'https://elsewhere.example/cloud/v6/x' } : null),
  )
})

test('a failed k6 read leaves the warm rows empty and says why, and the checks still publish', async () => {
  const s = await k6Stub(async (api) => {
    const k6 = await readK6({ token: 'k6-token', now: NOW, api })
    assert.equal(k6.samples, undefined)
    return validate(build([...runs(SERIES), ...(k6.samples || [])], { now: NOW, k6: k6.why ?? true }))
  }, (url) => (url.pathname.includes('query_aggregate_k6') ? 500 : null))
  assert.equal(s.not_read.length, 1)
  assert.match(s.not_read[0].why, /^the k6 read failed: k6 \/cloud\/v5\/test_runs\(\d+\)\/query_aggregate_k6\(metric='latency_request_ms'.* answered HTTP 500$/)
  for (const r of find(s.rows, { connection: 'warm' })) assert.equal(r.empty, true)
  assert.deepEqual(find(s.rows, { connection: 'new' }), find(snapshot().rows, { connection: 'new' }))
  assert.ok(find(s.rows, { connection: 'new' }).some((r) => !r.empty))
})

test('a query k6 refuses names its reason in not_read', async () => {
  const message = 'Metric query expression not found: avg by (load_zone) for metric type trend'
  const { why } = await k6Stub(
    (api) => readK6({ token: 'k6-token', now: NOW, api }),
    (url) => (url.pathname.includes('query_aggregate_k6') ? [400, { error: { code: 'error', message } }] : null),
  )
  assert.match(why, /^the k6 read failed: k6 \/cloud\/v5\/test_runs\(\d+\)\/query_aggregate_k6\(metric='latency_request_ms'.* answered HTTP 400: /)
  assert.ok(why.endsWith(`: ${message}`))
})

test("k6's reason is cut at 200 characters, and a token it quotes is masked before the cut", async () => {
  const token = 'glsa_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd'
  const message = `${'x'.repeat(180)} bad token ${token} and more`
  const { why } = await k6Stub(
    (api) => readK6({ token, now: NOW, api }),
    (url) => (url.pathname.includes('query_aggregate_k6') ? [401, { error: { code: 'error', message } }] : null),
  )
  assert.ok(why.endsWith(`: ${message.split(token).join('[token]').slice(0, 200)}`))
  for (let i = 0; i + 8 <= token.length; i++) assert.ok(!why.includes(token.slice(i, i + 8)))
})

test('an error body without a string message leaves only the status', async () => {
  for (const body of [{ error: { code: 'x' } }, { error: { message: 123 } }, { error: 'bad gateway' }]) {
    const { why } = await k6Stub(
      (api) => readK6({ token: 'k6-token', now: NOW, api }),
      (url) => (url.pathname.includes('query_aggregate_k6') ? [502, body] : null),
    )
    assert.match(why, / answered HTTP 502$/)
  }
})

test('the k6 read names why it was skipped, and never the token', async () => {
  assert.deepEqual(await readK6({ token: 'k6-token', now: NOW, recorded: true }), { why: 'a recorded run reads no k6 test' })
  assert.match((await readK6({ token: '', now: NOW })).why, /K6_READ_TOKEN was not set/)
  const odd = 'secret-\nvalue'
  const { why } = await readK6({ token: odd, now: NOW, api: 'http://127.0.0.1:9' })
  assert.equal(why, 'the k6 read failed: K6_READ_TOKEN holds a character a header cannot carry')
  const refused = await k6Stub((api) => readK6({ token: 'k6-token', now: NOW, api }), (url) => (url.pathname.endsWith('/test_runs') ? 503 : null))
  assert.doesNotMatch(refused.why, /k6-token/)
})

test('an unsent count k6 extrapolated to a fraction is counted whole', async () => {
  const fraction = (url) => {
    const agg = AGGREGATE.exec(url.pathname)
    if (!agg || agg[1] !== '9166500' || agg[2] !== 'latency_not_sent') return null
    const [answer] = K6.aggregates['9166500'].latency_not_sent
    return { status: 'success', data: { resultType: 'vector', result: [{ ...answer, values: [[answer.values[0][0], '1.0000004']] }] } }
  }
  const { samples } = await k6Stub((api) => k6Read(api), fraction)
  const s = validate(build([...runs(SERIES), ...samples], { now: NOW, k6: true }))
  assert.equal(find(s.rows, { location: 'Ohio', endpoint: '/pools/{pool_id}', connection: 'warm' })[0].p95_7d.not_sent, 1)
})
