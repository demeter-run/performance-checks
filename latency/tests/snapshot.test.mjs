// latency/snapshot/snapshot.mjs against recorded series (fixtures/series.json,
// written by fixtures/make-series.mjs) and a stub of the Grafana proxy.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, fetchSeries, quantile, runs, validate, write } from '../snapshot/snapshot.mjs'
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

test('one run is one stretch of repeated values', () => {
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

test('it reads 7 days, one query a day, through the data source proxy with the token', async () => {
  const asked = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stub')
    asked.push({ path: url.pathname, query: url.searchParams.get('query'), time: Number(url.searchParams.get('time')), auth: req.headers.authorization })
    const end = Number(url.searchParams.get('time'))
    const result = SERIES.map((s) => ({ metric: s.metric, values: s.values.filter(([t]) => t > end - 86400 && t <= end) })).filter((s) => s.values.length)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ status: 'success', data: { resultType: 'matrix', result } }))
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  try {
    // fetchSeries asks for https; the stub speaks http, so the check is bypassed here only.
    const grafanaUrl = `http://127.0.0.1:${server.address().port}`
    await assert.rejects(fetchSeries({ grafanaUrl, token: 't', now: NOW }), /GRAFANA_URL must be https/)
    const got = await fetchSeries({ grafanaUrl, token: 'secret-token', now: NOW, insecure: true })
    assert.equal(asked.length, 7)
    for (const [day, a] of asked.entries()) {
      assert.equal(a.path, '/api/datasources/proxy/uid/grafanacloud-prom/api/v1/query')
      assert.equal(a.query, '{__name__=~"probe_latency_request_ms|probe_latency_wallet_total_ms|probe_latency_not_sent",target="demeter"}[1d]')
      assert.equal(a.time, NOW - day * 86400)
      assert.equal(a.auth, 'Bearer secret-token')
    }
    // Merged across days, the runs are the recorded ones within the week.
    const week = runs(SERIES).filter((r) => r.t > NOW - 7 * 86400)
    assert.equal(runs(got).length, week.length)
  } finally {
    await new Promise((ok) => server.close(ok))
  }
})

// Series shaped as Synthetic Monitoring writes them: a run every 15 minutes
// from `start`, its value repeated on the 2-minute grid until the next run.
function scheduled(metric, labels, start, values) {
  const out = []
  values.forEach((v, k) => {
    const t = start + k * 900
    for (let i = 0; i < 8; i++) if (i * 120 < 900) out.push([t + i * 120, String(v)])
  })
  const common = { probe: 'Ohio', scenario: 'endpoints', name: '/pools/{pool_id}', connection: 'new', table: 'cardano-mainnet/1', script: 'latency-v1.0.0', target: 'demeter' }
  return { metric: { __name__: metric, ...common, ...labels }, values: out }
}
const row = (series, keys) => find(build(runs(series), { now: NOW }).rows, { location: 'Ohio', scenario: 'endpoints', connection: 'new', ...keys })[0]

test('repeated equal values are as many runs as the schedule says: failures before connect all count', () => {
  const failed = scheduled('probe_latency_request_ms', { status: '0' }, NOW - 3 * 3600, Array(8).fill(0))
  assert.equal(runs([failed]).length, 8)
  assert.deepEqual(row([failed], { endpoint: '/pools/{pool_id}' }).p50_24h, { value_ms: null, runs: 8, failures: 8, not_sent: 0 })
  // An equal value that comes back off the schedule is still the same run.
  const late = { ...failed, values: [[NOW - 3600, '5'], [NOW - 3600 + 400, '5']] }
  assert.equal(runs([late]).length, 1)
})

test('requests the run budget left unsent count in their figure, apart from the runs', () => {
  const sent = scheduled('probe_latency_request_ms', { status: '200' }, NOW - 2 * 3600, [120, 130, 140, 150])
  const unsent = scheduled('probe_latency_not_sent', {}, NOW - 3600, [1, 1, 1])
  assert.deepEqual(row([sent, unsent], { endpoint: '/pools/{pool_id}' }).p50_24h, { value_ms: 135, runs: 4, failures: 0, not_sent: 3 })
  // A row only ever left unsent is not empty: it says so.
  const only = row([unsent], { endpoint: '/pools/{pool_id}' })
  assert.equal(only.empty, false)
  assert.deepEqual(only.p95_7d, { value_ms: null, runs: 0, failures: 0, not_sent: 3 })
  const [pooled] = find(build(runs([sent, unsent]), { now: NOW }).pooled, { location: 'Ohio', scenario: 'endpoints', connection: 'new' })
  assert.equal(pooled.p95_24h.not_sent, 3)
  assert.doesNotThrow(() => validate(build(runs([sent, unsent]), { now: NOW })))
})

test("a row's figures come from its newest run's script and table only", () => {
  const old = scheduled('probe_latency_request_ms', { status: '200' }, NOW - 6 * 86400, [500, 500, 600, 700])
  const v2 = { script: 'latency-v1.1.0', table: 'cardano-mainnet/2', status: '200' }
  const fresh = scheduled('probe_latency_request_ms', v2, NOW - 3600, [100, 110, 120])
  const r = row([old, fresh], { endpoint: '/pools/{pool_id}' })
  assert.equal(r.script, 'latency-v1.1.0')
  assert.equal(r.table, 'cardano-mainnet/2')
  assert.deepEqual(r.p95_7d, { value_ms: 119, runs: 3, failures: 0, not_sent: 0 })
  assert.deepEqual(r.p50_24h, { value_ms: 110, runs: 3, failures: 0, not_sent: 0 })
})
