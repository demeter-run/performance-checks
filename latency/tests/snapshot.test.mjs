// latency/snapshot/snapshot.mjs over k6 samples made here, and against
// recorded k6 API answers (fixtures/k6-answers.json) and a stub of the API.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG, build, fetchK6, fresh, places, quantile, readK6, validate, windowStart, windowStarts, windows, write } from '../snapshot/snapshot.mjs'

const NOW = Date.parse('2026-12-08T13:00:00Z') / 1000
const HOUR = 3600
const DAY = 24 * HOUR
const WIN = windows()
const REQUESTS = JSON.parse(readFileSync(new URL('../requests.json', import.meta.url), 'utf8'))
const find = (list, keys) => list.filter((r) => Object.entries(keys).every(([k, v]) => r[k] === v))

// Samples as a k6 read returns them: one per request, sequence or unsent
// count of a run, at the run's time.
const COMMON = { table: 'cardano-mainnet/1', script: 'latency-v1.0.0', target: 'demeter', location: 'Ohio' }
const request = (t, v, labels = {}) => ({ labels: { __name__: 'latency_request_ms', scenario: 'endpoints', name: '/txs/{hash}', connection: 'new', status: '200', ...COMMON, ...labels }, t, v })
const unsent = (t, v, labels = {}) => ({ labels: { __name__: 'latency_not_sent', scenario: 'endpoints', name: '/txs/{hash}', connection: 'new', ...COMMON, ...labels }, t, v })
const sequence = (t, v, labels = {}) => ({ labels: { __name__: 'latency_wallet_total_ms', connection: 'warm', status: 'ok', ...COMMON, ...labels }, t, v })
const snapshotOf = (samples, k6 = true) => build(samples, { now: NOW, k6 })
const rowOf = (samples, keys) => find(snapshotOf(samples).rows, { location: 'Ohio', scenario: 'endpoints', endpoint: '/txs/{hash}', connection: 'new', ...keys })[0]

// Ohio, /txs/{hash} on new connections, every 2 hours for 40 days: run k at
// NOW - k * 2 h - 10 min, worth 100 + k % 50 ms; run 5 got no answer.
const SCHEDULED = Array.from({ length: 480 }, (_, k) => (k === 5 ? request(NOW - k * 7200 - 600, 10000.5, { status: '0' }) : request(NOW - k * 7200 - 600, 100 + (k % 50))))
function expected(window, q) {
  const ok = []
  for (let k = 0; k * 7200 + 600 < window; k++) if (k !== 5) ok.push(100 + (k % 50))
  return Math.round(quantile(ok.sort((a, b) => a - b), q) * 10) / 10
}

test("each figure's window comes from config.json, and the longest bounds the read", () => {
  assert.deepEqual(WIN, { p50_24h: 7 * DAY, p95_7d: 30 * DAY, p95_24h: 7 * DAY, longest: 30 * DAY })
  assert.deepEqual(windows({ windows_d: { p50_24h: 1, p95_7d: 7, p95_24h: 1 } }).longest, 7 * DAY)
  assert.throws(() => windows({ windows_d: { p50_24h: 7, p95_7d: 1.5, p95_24h: 7 } }), /windows_d\.p95_7d must be a whole number of days/)
  assert.throws(() => windows({}), /windows_d\.p50_24h/)
})

test('the places are the k6 zone map, in its order', () => {
  assert.deepEqual(places(), ['Ohio', 'NorthVirginia', 'Frankfurt', 'SaoPaulo', 'Singapore'])
  assert.deepEqual(CONFIG.datasource, undefined)
})

test('the snapshot validates against the schema', () => {
  assert.doesNotThrow(() => validate(snapshotOf(SCHEDULED)))
})

test('figures carry their percentile over their own window, run count and failure count', () => {
  const row = rowOf(SCHEDULED)
  assert.equal(row.empty, false)
  // Every 2 hours: 84 runs in 7 days, 360 in 30.
  assert.deepEqual(row.p50_24h, { value_ms: expected(WIN.p50_24h, 0.5), runs: 84, failures: 1, not_sent: 0 })
  assert.deepEqual(row.p95_7d, { value_ms: expected(WIN.p95_7d, 0.95), runs: 360, failures: 1, not_sent: 0 })
  assert.equal(row.script, 'latency-v1.0.0')
  assert.equal(row.table, 'cardano-mainnet/1')
})

test('a place with no run yields rows marked empty, not zeros', () => {
  const s = snapshotOf(SCHEDULED)
  const virginia = s.rows.filter((r) => r.location === 'NorthVirginia')
  assert.equal(virginia.length, 2 * (REQUESTS.endpoints.length + REQUESTS.wallet.length))
  for (const r of [...virginia, ...find(s.sequences, { location: 'NorthVirginia' }), ...find(s.pooled, { location: 'NorthVirginia' })]) {
    assert.equal(r.empty, true)
    assert.equal(r.p50_24h, undefined)
    assert.equal(r.p95_7d, undefined)
    assert.equal(r.p95_24h, undefined)
  }
  assert.deepEqual(s.not_read, [])
})

test("a row with runs in the p95's window but none in the p50's has a null p50", () => {
  const row = rowOf([request(NOW - 10 * DAY, 80), request(NOW - 20 * DAY, 90)])
  assert.deepEqual(row.p50_24h, { value_ms: null, runs: 0, failures: 0, not_sent: 0 })
  assert.deepEqual(row.p95_7d, { value_ms: 89.5, runs: 2, failures: 0, not_sent: 0 })
})

test('a row whose runs are all older than the longest window is empty', () => {
  assert.equal(rowOf([request(NOW - WIN.longest - HOUR, 80)]).empty, true)
})

test('wallet calls keep their step and connection; the sequence on one connection counts its failed runs', () => {
  const step = (k, v, n, connection) => request(NOW - k * 7200, v, { scenario: 'wallet', step: String(n), name: REQUESTS.wallet[n - 1], connection })
  const samples = []
  for (const [k, v] of [[1, 40], [2, 50], [3, 60]]) {
    samples.push(step(k, v + 30, 1, 'new'), step(k, v, 9, 'warm'), sequence(NOW - k * 7200, v * 14, { status: k === 3 ? 'failed' : 'ok' }))
  }
  const s = snapshotOf(samples)
  const [nine] = find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 9, connection: 'warm' })
  assert.equal(nine.endpoint, '/assets/{asset}')
  assert.deepEqual(nine.p50_24h, { value_ms: 50, runs: 3, failures: 0, not_sent: 0 })
  assert.deepEqual(find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 1, connection: 'new' })[0].p50_24h.value_ms, 80)
  assert.equal(find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 1, connection: 'warm' })[0].empty, true)
  assert.equal(find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 10, connection: 'warm' })[0].empty, true)
  const [total] = find(s.sequences, { location: 'Ohio', connection: 'warm' })
  assert.deepEqual(total.p50_24h, { value_ms: 630, runs: 3, failures: 1 })
  // No run measures the sequence on new connections.
  for (const r of find(s.sequences, { connection: 'new' })) assert.equal(r.empty, true)
})

test('places the configuration does not list are kept, after the listed ones', () => {
  const locations = [...new Set(snapshotOf([...SCHEDULED, request(NOW - HOUR, 150, { location: 'Tokyo' })]).rows.map((r) => r.location))]
  assert.deepEqual(locations, ['Ohio', 'NorthVirginia', 'Frankfurt', 'SaoPaulo', 'Singapore', 'Tokyo'])
})

test('the pooled p95 covers every endpoint of the scenario over its window', () => {
  const both = [...SCHEDULED, ...SCHEDULED.map((r) => ({ ...r, labels: { ...r.labels, name: '/epochs/latest' }, v: r.v + 1 }))]
  const [pooled] = find(snapshotOf(both).pooled, { location: 'Ohio', scenario: 'endpoints', connection: 'new' })
  assert.equal(pooled.p95_24h.runs, 2 * 84)
  assert.equal(pooled.p95_24h.failures, 2)
})

test('quantile interpolates between ranks and is null on nothing', () => {
  assert.equal(quantile([], 0.5), null)
  assert.equal(quantile([10], 0.95), 10)
  assert.equal(quantile([10, 20], 0.5), 15)
  assert.equal(quantile([1, 2, 3, 4, 5], 0.95), 4.8)
})

test('the schema refuses a zero standing in for an empty row', () => {
  const s = snapshotOf(SCHEDULED)
  const i = s.rows.findIndex((r) => r.empty)
  s.rows[i] = { ...s.rows[i], p50_24h: { value_ms: 0, runs: 0, failures: 0 } }
  assert.throws(() => validate(s), /does not match/)
})

test('it writes latest.json and the hour file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'latency-snapshot-'))
  try {
    const dated = write(snapshotOf(SCHEDULED), dir)
    assert.equal(dated, join(dir, '2026', '12', '08', '13.json'))
    assert.equal(readFileSync(dated, 'utf8'), readFileSync(join(dir, 'latest.json'), 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requests the run budget left unsent count in their figure, apart from the runs', () => {
  const sent = [120, 130, 140, 150].map((v, k) => request(NOW - (k + 1) * 7200, v))
  const left = [1, 1, 1].map((v, k) => unsent(NOW - (k + 1) * 7200, v))
  assert.deepEqual(rowOf([...sent, ...left]).p50_24h, { value_ms: 135, runs: 4, failures: 0, not_sent: 3 })
  // A row only ever left unsent is not empty: it says so.
  const only = rowOf(left)
  assert.equal(only.empty, false)
  assert.deepEqual(only.p95_7d, { value_ms: null, runs: 0, failures: 0, not_sent: 3 })
  const [pooled] = find(snapshotOf([...sent, ...left]).pooled, { location: 'Ohio', scenario: 'endpoints', connection: 'new' })
  assert.equal(pooled.p95_24h.not_sent, 3)
  assert.doesNotThrow(() => validate(snapshotOf([...sent, ...left])))
})

test("a row's figures come from its newest run's script and table only", () => {
  const old = [500, 500, 600, 700].map((v, k) => request(NOW - 6 * DAY - k * 7200, v))
  const v2 = { script: 'latency-v1.1.0', table: 'cardano-mainnet/2' }
  const fresh = [100, 110, 120].map((v, k) => request(NOW - (k + 1) * HOUR, v, v2))
  const r = rowOf([...old, ...fresh])
  assert.equal(r.script, 'latency-v1.1.0')
  assert.equal(r.table, 'cardano-mainnet/2')
  assert.deepEqual(r.p95_7d, { value_ms: 119, runs: 3, failures: 0, not_sent: 0 })
  assert.deepEqual(r.p50_24h, { value_ms: 110, runs: 3, failures: 0, not_sent: 0 })
})

test('the README states the runs a place has in each window, from the schedule config.json names', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const perDay = 24 / CONFIG.k6.every_h
  assert.ok(Number.isInteger(perDay))
  assert.match(readme, new RegExp(`every ${CONFIG.k6.every_h} hours`))
  assert.ok(readme.includes(`${perDay} runs a day`), `the README counts ${perDay} runs a day`)
  assert.doesNotMatch(readme, /hourly/i)
  for (const [key, days] of Object.entries(CONFIG.windows_d)) {
    assert.ok(readme.includes(`${days} days`), `the README names the ${key} window, ${days} days`)
    assert.ok(readme.includes(`${perDay * days} runs`), `the README counts the runs of ${days} days, ${perDay * days}`)
  }
})

// SCHEDULED for Singapore too, and a config whose window_starts starts
// Singapore's windows 3 days before NOW.
const STARTED = { ...CONFIG, window_starts: [{ since: '2026-12-05T13:00:00Z', locations: ['Singapore'], reason: 'origin added' }] }
const BOTH = [...SCHEDULED, ...SCHEDULED.map((r) => ({ ...r, labels: { ...r.labels, location: 'Singapore' } }))]

test("a window start drops its locations' earlier runs, and only theirs", () => {
  const s = build(BOTH, { now: NOW, config: STARTED, k6: true })
  assert.doesNotThrow(() => validate(s))
  const at = (location) => find(s.rows, { location, scenario: 'endpoints', endpoint: '/txs/{hash}', connection: 'new' })[0]
  // Runs every 2 hours, the newest 10 minutes old: 36 in 3 days, run 5 failed.
  const after = []
  for (let k = 0; k * 7200 + 600 < 3 * DAY; k++) if (k !== 5) after.push(100 + (k % 50))
  const p = (q) => Math.round(quantile(after.sort((a, b) => a - b), q) * 10) / 10
  assert.equal(at('Singapore').window_start, '2026-12-05T13:00:00Z')
  assert.deepEqual(at('Singapore').p50_24h, { value_ms: p(0.5), runs: 36, failures: 1, not_sent: 0 })
  assert.deepEqual(at('Singapore').p95_7d, { value_ms: p(0.95), runs: 36, failures: 1, not_sent: 0 })
  assert.equal(find(s.pooled, { location: 'Singapore', scenario: 'endpoints', connection: 'new' })[0].p95_24h.runs, 36)
  assert.equal(find(s.sequences, { location: 'Singapore', connection: 'warm' })[0].window_start, '2026-12-05T13:00:00Z')
  // Ohio keeps its whole windows and carries no window start.
  assert.equal(at('Ohio').window_start, undefined)
  assert.deepEqual(at('Ohio'), rowOf(SCHEDULED))
})

test('a window start with no run after it leaves the row empty; one outside the longest window changes nothing', () => {
  const now = Date.parse('2026-12-05T13:05:00Z') / 1000
  const s = build(BOTH, { now, config: STARTED, k6: true })
  const [row] = find(s.rows, { location: 'Singapore', endpoint: '/txs/{hash}', connection: 'new' })
  assert.deepEqual(row, { location: 'Singapore', scenario: 'endpoints', endpoint: '/txs/{hash}', connection: 'new', empty: true, window_start: '2026-12-05T13:00:00Z' })
  assert.doesNotThrow(() => validate(s))
  // Before since, the entry is not yet in force; past the longest window, no longer.
  assert.equal(windowStart('Singapore', now - HOUR, STARTED), null)
  assert.equal(windowStart('Singapore', now + 31 * DAY, STARTED), null)
  assert.equal(windowStart('Singapore', NOW, STARTED), NOW - 3 * DAY)
})

test('a window start between the short and the long window clips only the long figure', () => {
  // 20 days before NOW: the 7-day figures keep their 84 runs, the 30-day p95 keeps 240 of 360.
  const config = { ...CONFIG, window_starts: [{ since: '2026-11-18T13:00:00Z', locations: ['Ohio'], reason: 'origin added' }] }
  const walls = Array.from({ length: 360 }, (_, k) => sequence(NOW - k * 7200 - 600, 500 + (k % 50)))
  const s = build([...SCHEDULED, ...walls], { now: NOW, config, k6: true })
  assert.doesNotThrow(() => validate(s))
  const [r] = find(s.rows, { location: 'Ohio', scenario: 'endpoints', endpoint: '/txs/{hash}', connection: 'new' })
  assert.equal(r.window_start, '2026-11-18T13:00:00Z')
  assert.equal(r.p50_24h.runs, 84)
  assert.equal(r.p95_7d.runs, 240)
  assert.equal(find(s.pooled, { location: 'Ohio', scenario: 'endpoints', connection: 'new' })[0].p95_24h.runs, 84)
  const [wall] = find(s.sequences, { location: 'Ohio', connection: 'warm' })
  assert.equal(wall.empty, false)
  assert.equal(wall.window_start, '2026-11-18T13:00:00Z')
  assert.equal(wall.p50_24h.runs, 84)
  assert.equal(wall.p95_7d.runs, 240)
})

test('the latest window start in force wins, and "all" covers every place', () => {
  const config = {
    ...CONFIG,
    window_starts: [
      { since: '2026-12-01T00:00:00Z', locations: 'all', reason: 'service changed' },
      { since: '2026-12-06T00:00:00+02:00', locations: ['Ohio', 'Frankfurt'], reason: 'origin added' },
    ],
  }
  assert.equal(windowStart('Ohio', NOW, config), Date.parse('2026-12-05T22:00:00Z') / 1000)
  assert.equal(windowStart('Singapore', NOW, config), Date.parse('2026-12-01T00:00:00Z') / 1000)
})

test('window_starts refuses an entry without a time, known places or a reason', () => {
  assert.deepEqual(windowStarts({ ...CONFIG, window_starts: [] }), [])
  // The committed config, whatever entries it holds, is valid.
  assert.doesNotThrow(() => windowStarts())
  const bad = (entry) => () => windowStarts({ ...CONFIG, window_starts: [entry] })
  const ok = { since: '2026-12-05T13:00:00Z', locations: ['Singapore'], reason: 'origin added' }
  assert.throws(bad({ ...ok, since: 'yesterday' }), /window_starts\[0\]\.since/)
  assert.throws(bad({ ...ok, since: '2026-12-05T13:00:00' }), /window_starts\[0\]\.since/)
  assert.throws(bad({ ...ok, locations: ['Tokyo'] }), /window_starts\[0\]\.locations/)
  assert.throws(bad({ ...ok, locations: [] }), /window_starts\[0\]\.locations/)
  assert.throws(bad({ ...ok, reason: ' ' }), /window_starts\[0\]\.reason/)
  assert.throws(() => windowStarts({ ...CONFIG, window_starts: {} }), /must be a list/)
})

test('a snapshot of the same hour, under 40 minutes old, that read k6 is fresh; an older one, one of the hour before, or one that could not read k6, is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'latency-fresh-'))
  try {
    assert.equal(fresh(dir, NOW), false)
    write(snapshotOf(SCHEDULED), dir)
    assert.equal(fresh(dir, NOW + 20 * 60), true)
    assert.equal(fresh(dir, NOW + 40 * 60 - 1), true)
    assert.equal(fresh(dir, NOW + 40 * 60), false)
    // A snapshot from after `now` (a replay) is not taken as fresh.
    assert.equal(fresh(dir, NOW - 60), false)
    write(snapshotOf(SCHEDULED, 'the k6 read failed: HTTP 500'), dir)
    assert.equal(fresh(dir, NOW + 20 * 60), false)
    // A :45 snapshot does not stand in for the next hour's :25 run, 39 minutes on;
    // a :25 snapshot does for the same hour's :45 run.
    write(build(SCHEDULED, { now: NOW + 45 * 60 + 10, k6: true }), dir)
    assert.equal(fresh(dir, NOW + HOUR + 25 * 60), false)
    write(build(SCHEDULED, { now: NOW + 25 * 60 + 10, k6: true }), dir)
    assert.equal(fresh(dir, NOW + 45 * 60), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const K6 = JSON.parse(readFileSync(new URL('./fixtures/k6-answers.json', import.meta.url), 'utf8'))
const AGGREGATE = /^\/cloud\/v5\/test_runs\((\d+)\)\/query_aggregate_k6\(metric='([a-z_]+)',query='([^']*)',start=([0-9T:Z-]+),end=([0-9T:Z-]+)\)$/

// A stub of the k6 API answering from the fixture; `answer` may override a
// path with a body, with a number for an HTTP error, with [status, body]
// for an error with a body, or with 'drop' to close the connection unanswered.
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
    if (body === 'drop') return req.socket.destroy()
    // Reusing a socket after an error answer stalls fetch here for about half a second.
    if (typeof body === 'number' || Array.isArray(body)) res.setHeader('connection', 'close')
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
// Retries wait no time here; the tests that count them say so.
const k6Read = (api, extra = {}) => fetchK6({ token: 'k6-token', now: NOW, api, backoff_ms: 0, ...extra })
const k6Why = (api, extra = {}) => readK6({ token: 'k6-token', now: NOW, api, backoff_ms: 0, ...extra })

test("it reads the k6 test's completed runs of the longest window, one aggregate per metric and run, with the token and stack", async () => {
  await k6Stub(async (api, asked) => {
    const got = await k6Read(api)
    // Two runs of the last week and one 20 days old, inside the p95's 30 days.
    assert.equal(got.runs, 3)
    for (const a of asked) {
      assert.equal(a.auth, 'Bearer k6-token')
      assert.equal(a.stack, '1265911')
    }
    // The second page goes past the window, so the third is never asked.
    const pages = asked.filter((a) => a.url.startsWith('/cloud/v6/'))
    assert.deepEqual(pages.map((a) => new URL(a.url, 'http://stub').searchParams.get('$skip')), [null, '2'])
    const aggregates = asked.map((a) => AGGREGATE.exec(new URL(a.url, 'http://stub').pathname)).filter(Boolean)
    // The run refused at configuration and the one before the window are not read.
    assert.deepEqual([...new Set(aggregates.map((m) => m[1]))].sort(), ['9133000', '9166500', '9166700'])
    assert.equal(aggregates.length, 9)
    const ohio = aggregates.find((m) => m[1] === '9166700' && m[2] === 'latency_request_ms')
    assert.equal(decodeURIComponent(ohio[3]), 'histogram_avg by (load_zone,scenario,name,step,connection,status,script,table,target)')
    const wallet = aggregates.find((m) => m[1] === '9166700' && m[2] === 'latency_wallet_total_ms')
    assert.equal(decodeURIComponent(wallet[3]), 'histogram_avg by (load_zone,connection,status,script,table,target)')
    assert.deepEqual([ohio[4], ohio[5]], ['2026-12-08T12:10:40Z', '2026-12-08T12:11:47Z'])
    const unsent = aggregates.find((m) => m[2] === 'latency_not_sent')
    assert.match(decodeURIComponent(unsent[3]), /^increase by \(/)
  })
})

test('k6 samples are the target\'s, on new and warm connections, at the place config.json names', async () => {
  const { samples } = await k6Stub((api) => k6Read(api))
  assert.ok(samples.every((s) => s.labels.target === 'demeter'))
  assert.deepEqual([...new Set(samples.map((s) => s.labels.connection))].sort(), ['new', 'warm'])
  assert.deepEqual([...new Set(samples.map((s) => s.labels.location))].sort(), ['Ohio', 'SaoPaulo', 'amazon:jp:tokyo'])
  const s = validate(snapshotOf(samples))
  assert.deepEqual(s.not_read, [])
  assert.match(s.source, /k6/)
  assert.doesNotMatch(s.source, /Synthetic Monitoring/)
  const [warm] = find(s.rows, { location: 'Ohio', scenario: 'endpoints', endpoint: '/txs/{hash}', connection: 'warm' })
  // The run 20 days old counts in the 30-day p95, not in the 7-day p50.
  assert.deepEqual(warm.p50_24h, { value_ms: 38, runs: 2, failures: 0, not_sent: 0 })
  assert.deepEqual(warm.p95_7d, { value_ms: 44.5, runs: 3, failures: 0, not_sent: 0 })
  const [fresh] = find(s.rows, { location: 'Ohio', scenario: 'endpoints', endpoint: '/txs/{hash}', connection: 'new' })
  assert.deepEqual(fresh.p50_24h, { value_ms: 75.4, runs: 2, failures: 0, not_sent: 0 })
  assert.deepEqual(fresh.p95_7d, { value_ms: 89.1, runs: 3, failures: 0, not_sent: 0 })
  // The wallet's first call opens its connection; the rest ride it.
  assert.equal(find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 1, connection: 'new' })[0].p50_24h.value_ms, 61.8)
  assert.equal(find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 1, connection: 'warm' })[0].empty, true)
  assert.equal(find(s.rows, { location: 'Ohio', scenario: 'wallet', step: 2, connection: 'warm' })[0].p50_24h.value_ms, 30.4)
  assert.deepEqual(find(s.sequences, { location: 'Ohio', connection: 'warm' })[0].p50_24h, { value_ms: 552.3, runs: 1, failures: 0 })
  // A sequence that had to reopen its connection is not the sequence on new connections.
  assert.equal(find(s.sequences, { location: 'Ohio', connection: 'new' })[0].empty, true)
  assert.deepEqual(find(s.rows, { location: 'SaoPaulo', endpoint: '/txs/{hash}', connection: 'warm' })[0].p50_24h, { value_ms: null, runs: 1, failures: 1, not_sent: 0 })
  assert.deepEqual(find(s.rows, { location: 'Ohio', endpoint: '/pools/{pool_id}', connection: 'warm' })[0].p95_7d, { value_ms: null, runs: 0, failures: 0, not_sent: 1 })
  // A place with no run.
  for (const r of find(s.rows, { location: 'Singapore' })) assert.equal(r.empty, true)
})

test('without the k6 token every row is empty and not_read says why', async () => {
  const k6 = await readK6({ token: '', now: NOW })
  assert.equal(k6.samples, undefined)
  const s = validate(snapshotOf([], k6.why))
  assert.deepEqual(s.not_read, [{ figures: 'every figure, on new and warm connections', runner: 'Grafana Cloud k6', why: 'K6_READ_TOKEN was not set, so the k6 test that measures these was not read' }])
  // The page finds the connections not read by these words.
  assert.match(s.not_read[0].figures, /\bnew\b/)
  assert.match(s.not_read[0].figures, /\bwarm\b/)
  for (const r of [...s.rows, ...s.pooled, ...s.sequences]) assert.equal(r.empty, true)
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

// Fails the first `times` asks of each path matching `match` with `how`.
function flaky(match, how, times = 1) {
  const seen = new Map()
  return (url) => {
    if (!match(url)) return null
    const n = (seen.get(url.href) || 0) + 1
    seen.set(url.href, n)
    return n <= times ? how : null
  }
}
const asks = (asked, part) => asked.filter((a) => a.url.includes(part)).length

test('a refusal for load, a server error or a dropped connection is asked again, and the read goes on', async () => {
  const whole = await k6Stub((api) => k6Read(api))
  for (const how of [429, 500, 503, [502, { error: { message: 'bad gateway' } }], 'drop']) {
    await k6Stub(async (api, asked) => {
      const got = await k6Read(api)
      assert.deepEqual(got, whole, `after ${JSON.stringify(how)}`)
      assert.equal(asks(asked, '9166700)/query_aggregate_k6(metric=\'latency_request_ms\''), 2)
      assert.equal(asks(asked, '/cloud/v6/'), 4)
    }, flaky((url) => url.pathname.includes('query_aggregate_k6') || url.pathname.endsWith('/test_runs'), how))
  }
})

test('a request still failing after its tries fails the read; a refused query is not asked again', async () => {
  await k6Stub(async (api, asked) => {
    await assert.rejects(k6Read(api), / answered HTTP 503$/)
    assert.equal(asks(asked, '/cloud/v6/'), 3)
  }, (url) => (url.pathname.endsWith('/test_runs') ? 503 : null))
  await k6Stub(async (api, asked) => {
    await assert.rejects(k6Read(api, { tries: 2 }), / answered HTTP 500$/)
    assert.equal(asks(asked, '/cloud/v6/'), 2)
  }, (url) => (url.pathname.endsWith('/test_runs') ? 500 : null))
  for (const status of [400, 401, 404]) {
    await k6Stub(async (api, asked) => {
      await assert.rejects(k6Read(api), new RegExp(` answered HTTP ${status}`))
      assert.equal(asks(asked, '/cloud/v6/'), 1)
    }, (url) => (url.pathname.endsWith('/test_runs') ? status : null))
  }
})

test('retries wait backoff_ms, then 4 times that', async () => {
  await k6Stub(async (api) => {
    const start = Date.now()
    await assert.rejects(k6Read(api, { backoff_ms: 30 }), / answered HTTP 503$/)
    assert.ok(Date.now() - start >= 30 + 120 - 5)
  }, (url) => (url.pathname.endsWith('/test_runs') ? 503 : null))
})

test('a failed k6 read leaves every row empty and says why', async () => {
  const s = await k6Stub(async (api) => {
    const k6 = await k6Why(api)
    assert.equal(k6.samples, undefined)
    return validate(snapshotOf(k6.samples || [], k6.why ?? true))
  }, (url) => (url.pathname.includes('query_aggregate_k6') ? 500 : null))
  assert.equal(s.not_read.length, 1)
  assert.match(s.not_read[0].why, /^the k6 read failed: k6 \/cloud\/v5\/test_runs\(\d+\)\/query_aggregate_k6\(metric='latency_request_ms'.* answered HTTP 500$/)
  for (const r of [...s.rows, ...s.pooled, ...s.sequences]) assert.equal(r.empty, true)
})

test('a query k6 refuses names its reason in not_read', async () => {
  const message = 'Metric query expression not found: avg by (load_zone) for metric type trend'
  const { why } = await k6Stub(
    (api) => k6Why(api),
    (url) => (url.pathname.includes('query_aggregate_k6') ? [400, { error: { code: 'error', message } }] : null),
  )
  assert.match(why, /^the k6 read failed: k6 \/cloud\/v5\/test_runs\(\d+\)\/query_aggregate_k6\(metric='latency_request_ms'.* answered HTTP 400: /)
  assert.ok(why.endsWith(`: ${message}`))
})

test("k6's reason is cut at 200 characters, and a token it quotes is masked before the cut", async () => {
  const token = 'glsa_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd'
  const message = `${'x'.repeat(180)} bad token ${token} and more`
  const { why } = await k6Stub(
    (api) => k6Why(api, { token }),
    (url) => (url.pathname.includes('query_aggregate_k6') ? [401, { error: { code: 'error', message } }] : null),
  )
  assert.ok(why.endsWith(`: ${message.split(token).join('[token]').slice(0, 200)}`))
  for (let i = 0; i + 8 <= token.length; i++) assert.ok(!why.includes(token.slice(i, i + 8)))
})

test('an error body without a string message leaves only the status', async () => {
  for (const body of [{ error: { code: 'x' } }, { error: { message: 123 } }, { error: 'bad gateway' }]) {
    const { why } = await k6Stub(
      (api) => k6Why(api),
      (url) => (url.pathname.includes('query_aggregate_k6') ? [502, body] : null),
    )
    assert.match(why, / answered HTTP 502$/)
  }
})

test('the k6 read names why it was skipped, and never the token', async () => {
    assert.match((await readK6({ token: '', now: NOW })).why, /K6_READ_TOKEN was not set/)
  const odd = 'secret-\nvalue'
  const { why } = await k6Why('http://127.0.0.1:9', { token: odd })
  assert.equal(why, 'the k6 read failed: K6_READ_TOKEN holds a character a header cannot carry')
  const refused = await k6Stub((api) => k6Why(api), (url) => (url.pathname.endsWith('/test_runs') ? 503 : null))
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
  const s = validate(snapshotOf(samples))
  assert.equal(find(s.rows, { location: 'Ohio', endpoint: '/pools/{pool_id}', connection: 'warm' })[0].p95_7d.not_sent, 1)
})
