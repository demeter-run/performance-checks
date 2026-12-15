#!/usr/bin/env node
// Reads the Grafana Cloud k6 test's runs and writes the snapshot the page
// reads: latest.json and one file per hour, YYYY/MM/DD/HH.json, beside the
// lookup table it measured with. Figures and fields: ../README.md and
// schema.v1.json. When latest.json read k6 in the
// same UTC hour, under 40 minutes ago, nothing is taken. The token is read
// from the environment and only ever sent as the Authorization header. Without
// K6_READ_TOKEN nothing is written; when the k6 read still fails after its
// retries, every row is empty and the snapshot's not_read says why.
//
//   K6_READ_TOKEN=… node latency/snapshot/snapshot.mjs --out snapshot
//   node latency/snapshot/snapshot.mjs --recorded k6.json --now 2026-12-08T13:00:00Z --out DIR
//
// --api URL reads a stand-in for the k6 API instead, as the tests do.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv from 'ajv/dist/2020.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
export const CONFIG = read(join(HERE, 'config.json'))
export const SCHEMA = read(join(HERE, 'schema.v1.json'))
const REQUESTS = read(join(HERE, '..', 'requests.json'))
export const TABLE = join(HERE, '..', 'lookup-table.mainnet.json')

const DAY = 24 * 3600
const REQUEST = 'latency_request_ms'
const SEQUENCE = 'latency_wallet_total_ms'
const NOT_SENT = 'latency_not_sent'
const CONNECTIONS = ['new', 'warm']
const FIGURES = ['p50_24h', 'p95_7d', 'p95_24h']
const stamp = (t) => new Date(t * 1000).toISOString().replace(/\.\d+Z$/, 'Z')
// A snapshot younger than this is not taken again, unless it could not read k6.
export const FRESH_S = 40 * 60

// Each published figure's window in seconds, from config.json's windows_d
// (the figures keep the names of schema version 1); `longest` bounds the
// runs read and decides when a row is empty.
export function windows(config = CONFIG) {
  const days = config.windows_d || {}
  for (const key of FIGURES) {
    if (!Number.isInteger(days[key]) || days[key] <= 0) throw new Error(`config.json: windows_d.${key} must be a whole number of days`)
  }
  const out = Object.fromEntries(FIGURES.map((key) => [key, days[key] * DAY]))
  return { ...out, longest: Math.max(...Object.values(out)) }
}

// The places, in the order config.json's k6 zone map gives them.
export const places = (config = CONFIG) => [...new Set(Object.values(config.k6?.load_zones || {}))]

// config.json's window_starts, checked: each entry starts the windows of its
// locations (a list of places, or "all") at `since`, for a change that makes
// earlier runs describe a different service.
export function windowStarts(config = CONFIG) {
  const list = config.window_starts ?? []
  if (!Array.isArray(list)) throw new Error('config.json: window_starts must be a list')
  const known = places(config)
  return list.map((e, i) => {
    const at = `config.json: window_starts[${i}]`
    const since = typeof e?.since === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(e.since) ? Date.parse(e.since) / 1000 : NaN
    if (!Number.isFinite(since)) throw new Error(`${at}.since must be an RFC 3339 time in whole seconds`)
    if (e.locations !== 'all' && !(Array.isArray(e.locations) && e.locations.length && e.locations.every((l) => known.includes(l)))) {
      throw new Error(`${at}.locations must be "all" or a list of the places the k6 zone map names`)
    }
    if (typeof e.reason !== 'string' || !e.reason.trim()) throw new Error(`${at}.reason must say why`)
    return { since, locations: e.locations }
  })
}

// Where a location's windows start at `now`: the latest window start in force
// for it that falls inside the longest window, or null when none does.
export function windowStart(location, now, config = CONFIG) {
  const from = now - windows(config).longest
  const starts = windowStarts(config)
    .filter((e) => (e.locations === 'all' || e.locations.includes(location)) && e.since > from && e.since <= now)
    .map((e) => e.since)
  return starts.length ? Math.max(...starts) : null
}

// Whether the snapshot in `out` read k6, is under FRESH_S old at `now` and
// falls in the same UTC hour, so that taking another adds nothing. The hour
// test keeps a :45 snapshot from standing in for the next hour's :25.
export function fresh(out, now) {
  const file = join(out, 'latest.json')
  if (!existsSync(file)) return false
  const last = read(file)
  const generated = Date.parse(last.generated) / 1000
  const age = now - generated
  const sameHour = Math.floor(generated / 3600) === Math.floor(now / 3600)
  return age >= 0 && age < FRESH_S && sameHour && Array.isArray(last.not_read) && !last.not_read.length
}

const K6_API = 'https://api.k6.io'
// k6 cloud answers aggregates of a run, not its samples, and counts no trend.
// Grouped by every tag, a group holds one request (one virtual user and one
// iteration per zone, each endpoint once per pass and each wallet step once),
// so the group's mean is that request's time. Trends answer the mean as
// histogram_avg (avg takes no grouping on a trend); counters answer increase.
const K6_METRICS = [
  { metric: REQUEST, by: 'load_zone,scenario,name,step,connection,status,script,table,target' },
  { metric: SEQUENCE, by: 'load_zone,connection,status,script,table,target' },
  { metric: NOT_SENT, by: 'load_zone,scenario,name,step,connection,script,table,target', counter: true },
]
const K6_SOURCE = 'a Grafana Cloud k6 test running latency/check.js through latency/cloud.js (new and warm connections)'
const K6_RUNNER = 'Grafana Cloud k6'

// The k6 test's completed runs within the longest window, each run's
// requests, sequences and unsent requests as samples, at the place
// config.json names for the load zone. `api` lets a test reach a local stub.
// A refusal, a timeout or a dropped connection is retried `tries` times in
// all, waiting `backoff_ms`, then 4 times that, between them.
export async function fetchK6({ token, now, config = CONFIG, api = K6_API, concurrency = 4, tries = 3, backoff_ms = 2000 }) {
  if (!token) throw new Error('K6_READ_TOKEN is not set')
  // A header refuses other characters, and fetch's error would quote the token.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('K6_READ_TOKEN holds a character a header cannot carry')
  const { stack_id: stack, load_test: test, load_zones: zones = {} } = config.k6 || {}
  if (!Number.isInteger(stack) || !Number.isInteger(test)) throw new Error('config.json: k6.stack_id and k6.load_test must be whole numbers')
  const origin = new URL(api).origin
  const headers = { Authorization: `Bearer ${token}`, 'X-Stack-Id': String(stack) }
  const get = async (path) => {
    let res
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= tries
      try {
        res = await fetch(origin + path, { headers, signal: AbortSignal.timeout(60_000) })
      } catch (e) {
        if (last) throw e
        res = null
      }
      if (last || (res && res.status !== 429 && res.status < 500)) break
      await res?.body?.cancel()
      await new Promise((ok) => setTimeout(ok, backoff_ms * 4 ** (attempt - 1)))
    }
    if (!res.ok) {
      // k6 says why it refused a query in error.message. The token is masked
      // before the cut, which could leave a part of it that no longer matches.
      const why = await res.json().then((b) => b?.error?.message, () => null)
      const said = typeof why === 'string' && why ? `: ${why.split(token).join('[token]').slice(0, 200)}` : ''
      throw new Error(`k6 ${path.split('?')[0]} answered HTTP ${res.status}${said}`)
    }
    return res.json()
  }

  const since = now - windows(config).longest
  const runs = []
  const runsPath = `/cloud/v6/load_tests/${test}/test_runs`
  let page = `${runsPath}?$orderby=created%20desc&$top=100`
  for (let pages = 0; page; pages++) {
    if (pages === 50) throw new Error('the k6 test runs answer pages on past 50 pages')
    const body = await get(page)
    if (!Array.isArray(body.value)) throw new Error('the k6 test runs answer holds no list')
    for (const r of body.value) {
      const t = Date.parse(r.created) / 1000
      const ended = Date.parse(r.ended) / 1000
      if (r.status !== 'completed' || !(t > since && t <= now)) continue
      if (!Number.isInteger(r.id) || !(ended >= t)) throw new Error(`k6 run ${r.id} has no id or end`)
      runs.push({ id: r.id, t: Math.floor(t), start: stamp(Math.floor(t)), end: stamp(Math.ceil(ended)) })
    }
    const oldest = Math.min(...body.value.map((r) => Date.parse(r.created) / 1000))
    // The next-page link may be relative or name another host: only its path
    // and query are followed, on the configured API, so the token stays there.
    const next = body['@nextLink'] && oldest > since ? new URL(body['@nextLink'], api) : null
    if (next && next.pathname !== runsPath) throw new Error(`the k6 test runs answer links to ${next.origin}${next.pathname}, not the test runs`)
    page = next ? next.pathname + next.search : null
  }

  const aggregate = async (run, metric, query) => {
    // The query is a quoted function argument: escape its parentheses too.
    const quoted = encodeURIComponent(query).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    const args = `metric='${metric}',query='${quoted}',start=${run.start},end=${run.end}`
    const body = await get(`/cloud/v5/test_runs(${run.id})/query_aggregate_k6(${args})`)
    if (body.status !== 'success' || !Array.isArray(body.data?.result)) throw new Error(`k6 run ${run.id}: ${metric} did not return a vector`)
    return body.data.result.map(({ metric: { __name__, test_run_id, ...labels }, values }) => ({ labels, v: Number(values.at(-1)[1]) }))
  }
  const samplesOf = async (run) => {
    const out = []
    for (const m of K6_METRICS) {
      for (const { labels, v } of await aggregate(run, m.metric, `${m.counter ? 'increase' : 'histogram_avg'} by (${m.by})`)) {
        if (labels.target !== config.target) continue
        // The test runs the sequence on one connection; one it had to reopen
        // is not the sequence on new connections, which no run measures.
        if (m.metric === SEQUENCE && labels.connection !== 'warm') continue
        // increase extrapolates over the range: an unsent count can come back fractional.
        out.push({ labels: { __name__: m.metric, ...labels, location: zones[labels.load_zone] || labels.load_zone }, t: run.t, v: m.counter ? Math.round(v) : v })
      }
    }
    return out
  }
  const samples = []
  for (let i = 0; i < runs.length; i += concurrency) {
    for (const list of await Promise.all(runs.slice(i, i + concurrency).map(samplesOf))) samples.push(...list)
  }
  return { runs: runs.length, samples }
}

// The k6 samples, or why they were not read (never the token).
export async function readK6({ token, now, ...opts }) {
  if (!token) return { why: 'K6_READ_TOKEN was not set, so the k6 test that measures these was not read' }
  try {
    return await fetchK6({ token, now, ...opts })
  } catch (e) {
    const message = String(e?.message ?? e) + (e?.cause?.code ? ` (${e.cause.code})` : '')
    const cause = message.split(token).join('[token]').slice(0, 500)
    return { why: `the k6 read failed: ${cause}` }
  }
}

// Linear interpolation between the closest ranks, as Prometheus does.
export function quantile(sorted, q) {
  if (!sorted.length) return null
  const pos = q * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

// A figure over the window: the percentile of the answered runs, the runs
// sent and failed, and (for requests) how many the run budget left unsent.
function figure(list, now, window, q, requests) {
  const inWindow = list.filter((r) => r.t > now - window && r.t <= now)
  const sent = inWindow.filter((r) => r.labels.__name__ !== NOT_SENT)
  const ok = sent.filter((r) => r.labels.status === '200' || r.labels.status === 'ok')
  const value = quantile(ok.map((r) => r.v).sort((a, b) => a - b), q)
  const out = { value_ms: value === null ? null : Math.round(value * 10) / 10, runs: sent.length, failures: sent.length - ok.length }
  if (requests) out.not_sent = inWindow.filter((r) => r.labels.__name__ === NOT_SENT).reduce((a, r) => a + r.v, 0)
  return out
}

// A row's figures come from one script and one table, those of its newest
// run: a changed script or table is a changed figure, never mixed in. With a
// window start, every figure counts only the runs after it.
function row(keys, list, now, win, start, shape) {
  const from = Math.max(now - win.longest, start ?? -Infinity)
  const recent = list.filter((r) => r.t > from && r.t <= now)
  const started = start === null ? {} : { window_start: stamp(start) }
  if (!recent.length) return { ...keys, empty: true, ...started }
  const { script, table } = recent.reduce((a, r) => (r.t > a.t ? r : a)).labels
  const runs = recent.filter((r) => r.labels.script === script && r.labels.table === table)
  const requests = shape !== 'sequence'
  const figures =
    shape === 'pooled'
      ? { p95_24h: figure(runs, now, win.p95_24h, 0.95, requests) }
      : { p50_24h: figure(runs, now, win.p50_24h, 0.5, requests), p95_7d: figure(runs, now, win.p95_7d, 0.95, requests) }
  return { ...keys, empty: false, ...started, ...figures, script, table }
}

// `k6` is true when the k6 test was read, otherwise why it was not.
export function build(samples, { now, config = CONFIG, k6 = 'the snapshot ran without reading the k6 test' }) {
  const win = windows(config)
  const groups = new Map()
  const add = (key, r) => (groups.get(key) || groups.set(key, []).get(key)).push(r)
  for (const r of samples) {
    const l = r.labels
    if (l.__name__ === SEQUENCE) add(['sequence', l.location, l.connection].join('|'), r)
    if (l.__name__ !== REQUEST && l.__name__ !== NOT_SENT) continue
    add(['request', l.location, l.scenario, l.step || '', l.name, l.connection].join('|'), r)
    add(['pooled', l.location, l.scenario, l.connection].join('|'), r)
  }
  const listed = places(config)
  const seen = [...new Set(samples.map((r) => r.labels.location).filter(Boolean))]
  const locations = [...listed, ...seen.filter((p) => !listed.includes(p)).sort()]
  const get = (...key) => groups.get(key.join('|')) || []
  const rows = []
  const pooled = []
  const sequences = []
  for (const location of locations) {
    const start = windowStart(location, now, config)
    for (const connection of CONNECTIONS) {
      for (const endpoint of REQUESTS.endpoints) {
        rows.push(row({ location, scenario: 'endpoints', endpoint, connection }, get('request', location, 'endpoints', '', endpoint, connection), now, win, start))
      }
      REQUESTS.wallet.forEach((endpoint, i) => {
        rows.push(row({ location, scenario: 'wallet', step: i + 1, endpoint, connection }, get('request', location, 'wallet', String(i + 1), endpoint, connection), now, win, start))
      })
      for (const scenario of ['endpoints', 'wallet']) {
        pooled.push(row({ location, scenario, connection }, get('pooled', location, scenario, connection), now, win, start, 'pooled'))
      }
      sequences.push(row({ location, connection }, get('sequence', location, connection), now, win, start, 'sequence'))
    }
  }
  return {
    schema: 1,
    generated: stamp(now),
    target: config.target,
    source: K6_SOURCE,
    not_read: k6 === true ? [] : [{ figures: 'every figure, on new and warm connections', runner: K6_RUNNER, why: k6 }],
    rows,
    pooled,
    sequences,
  }
}

export function validate(snapshot) {
  const check = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true }).compile(SCHEMA)
  if (!check(snapshot)) throw new Error('the snapshot does not match schema.v1.json: ' + JSON.stringify(check.errors.slice(0, 5)))
  return snapshot
}

// The lookup table the figures were measured with, copied into `out` as
// this checkout holds it, so the snapshot can be read with its ids.
export function writeTable(out) {
  mkdirSync(out, { recursive: true })
  copyFileSync(TABLE, join(out, 'lookup-table.mainnet.json'))
}

export function write(snapshot, out) {
  const [date, time] = snapshot.generated.split('T')
  const dated = join(out, ...date.split('-'), `${time.slice(0, 2)}.json`)
  const text = JSON.stringify(snapshot, null, 1) + '\n'
  mkdirSync(dirname(dated), { recursive: true })
  writeFileSync(dated, text)
  writeFileSync(join(out, 'latest.json'), text)
  return dated
}

function args(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--out', '--now', '--recorded', '--api'].includes(argv[i]) || argv[i + 1] === undefined) throw new Error(`usage: snapshot.mjs --out DIR [--now TIME] [--recorded FILE] [--api URL]; got ${argv[i]}`)
    opts[argv[i].slice(2)] = argv[i + 1]
  }
  if (!opts.out) throw new Error('--out DIR is required')
  if (opts.api !== undefined && !URL.canParse(opts.api)) throw new Error(`--api ${opts.api} is not a URL`)
  return opts
}

// A recorded read: the { runs, samples } a k6 read returns, saved as JSON.
function recorded(file) {
  const k6 = read(file)
  if (!Number.isInteger(k6?.runs) || !Array.isArray(k6.samples)) throw new Error(`${file} holds no { runs, samples } of a k6 read`)
  return k6
}

async function main() {
  const opts = args(process.argv.slice(2))
  const now = Math.floor((opts.now ? Date.parse(opts.now) : Date.now()) / 1000)
  if (!Number.isFinite(now)) throw new Error(`--now ${opts.now} is not a time`)
  const token = process.env.K6_READ_TOKEN
  if (!opts.recorded && !token) throw new Error('K6_READ_TOKEN is not set: the k6 test that measures every figure was not read, so no snapshot was written')
  writeTable(opts.out)
  if (fresh(opts.out, now)) {
    console.log(`latest.json is from this hour and under ${FRESH_S / 60} minutes old: no snapshot taken`)
    return
  }
  const k6 = opts.recorded ? recorded(opts.recorded) : await readK6({ token, now, ...(opts.api && { api: opts.api }) })
  if (k6.why) console.error(`snapshot: ${k6.why}`)
  const snapshot = validate(build(k6.samples || [], { now, k6: k6.why ?? true }))
  const dated = write(snapshot, opts.out)
  const filled = snapshot.rows.filter((r) => !r.empty).length
  console.log(`wrote ${dated} and latest.json: ${filled} of ${snapshot.rows.length} rows with runs` + (k6.why ? '; k6 not read' : `, ${k6.runs} k6 runs read`))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(`snapshot: ${e.message}`)
    process.exit(1)
  })
}
