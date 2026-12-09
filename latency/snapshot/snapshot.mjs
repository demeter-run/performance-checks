#!/usr/bin/env node
// Reads the latency check's series from a Grafana Cloud stack's hosted
// Prometheus, and the warm figures from the Grafana Cloud k6 test's runs, and
// writes the snapshot the page reads: latest.json and one file per hour,
// YYYY/MM/DD/HH.json. Figures and fields: ../README.md and schema.v1.json.
// Tokens are read from the environment and only ever sent as the
// Authorization header. Without K6_READ_TOKEN, or when the k6 read fails,
// the warm rows stay empty and the snapshot's not_read says why.
//
//   GRAFANA_URL=https://<stack>.grafana.net GRAFANA_READ_TOKEN=… K6_READ_TOKEN=… \
//     node latency/snapshot/snapshot.mjs --out data/latency
//   node latency/snapshot/snapshot.mjs --recorded series.json --now 2026-12-08T13:00:00Z --out DIR
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv from 'ajv/dist/2020.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
export const CONFIG = read(join(HERE, 'config.json'))
export const SCHEMA = read(join(HERE, 'schema.v1.json'))
const REQUESTS = read(join(HERE, '..', 'requests.json'))

const HOUR = 3600
const DAY = 24 * HOUR
const REQUEST = 'probe_latency_request_ms'
const SEQUENCE = 'probe_latency_wallet_total_ms'
const NOT_SENT = 'probe_latency_not_sent'
const RUN_START = 'probe_latency_run_start_ms'
const CONNECTIONS = ['new', 'warm']
const stamp = (t) => new Date(t * 1000).toISOString().replace(/\.\d+Z$/, 'Z')

// The series of the last 7 days, one query per day, merged per series, and
// of two check periods before them, so a run begun before the week is seen
// at its start. `insecure` lets a test reach a local stub over http.
export async function fetchSeries({ grafanaUrl, token, now, config = CONFIG, insecure = false }) {
  const scheme = insecure ? /^https?:\/\/[A-Za-z0-9.:-]+$/ : /^https:\/\/[A-Za-z0-9.-]+$/
  if (!scheme.test(grafanaUrl || '')) throw new Error('GRAFANA_URL must be https://<host>, without a path')
  if (!token) throw new Error('GRAFANA_READ_TOKEN is not set')
  if (!/^[A-Za-z0-9_.-]+$/.test(config.target) || !/^[A-Za-z0-9_-]+$/.test(config.datasource)) throw new Error('config.json: target or datasource holds an unexpected character')
  if (!Number.isInteger(config.frequency_s) || config.frequency_s <= 0) throw new Error('config.json: frequency_s must be a whole number of seconds')
  const selector = `{__name__=~"${REQUEST}|${SEQUENCE}|${NOT_SENT}|${RUN_START}",target="${config.target}"}`
  const ranges = [...Array.from({ length: 7 }, (_, day) => ['1d', now - day * DAY]), [`${2 * config.frequency_s}s`, now - 7 * DAY]]
  const merged = new Map()
  for (const [day, [range, time]] of ranges.entries()) {
    const params = new URLSearchParams({ query: `${selector}[${range}]`, time: String(time) })
    const url = `${grafanaUrl}/api/datasources/proxy/uid/${config.datasource}/api/v1/query?${params}`
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) })
    if (!res.ok) throw new Error(`the query for day ${day} answered HTTP ${res.status}`)
    const body = await res.json()
    if (body.status !== 'success' || body.data?.resultType !== 'matrix') throw new Error(`the query for day ${day} did not return a matrix`)
    for (const s of body.data.result) {
      const key = JSON.stringify(Object.entries(s.metric).sort())
      const seen = merged.get(key)
      if (seen) seen.values.push(...s.values)
      else merged.set(key, { metric: s.metric, values: [...s.values] })
    }
  }
  return [...merged.values()]
}

// Synthetic Monitoring stamps every series of a run with the run's time and
// rewrites them, restamped, until the next run. The run's start is unique
// per run: a time where it changes is a run of that check on that probe, and
// the samples stamped then are that run's; the rewrites are left out.
export function runs(series) {
  const at = (m, t) => JSON.stringify([m.probe, m.job, m.instance, t])
  const started = new Set()
  for (const s of series.filter((s) => s.metric.__name__ === RUN_START)) {
    let last
    for (const [t, v] of s.values.map(([t, v]) => [Number(t), Number(v)]).sort((a, b) => a[0] - b[0])) {
      if (v !== last) started.add(at(s.metric, t))
      last = v
    }
  }
  const out = []
  for (const s of series.filter((s) => s.metric.__name__ !== RUN_START)) {
    for (const [t, v] of s.values) if (started.has(at(s.metric, Number(t)))) out.push({ labels: s.metric, t: Number(t), v: Number(v) })
  }
  return out
}

const K6_API = 'https://api.k6.io'
// k6 cloud answers aggregates of a run, not its samples, and counts no trend.
// Grouped by every tag, a warm group holds one request (one virtual user and
// one iteration per zone, each endpoint and wallet step once on the warm
// pass), so the group's mean is that request's time. Trends answer the
// mean as histogram_avg (avg takes no grouping on a trend); counters
// answer increase.
const K6_METRICS = [
  { name: REQUEST, metric: 'latency_request_ms', by: 'load_zone,scenario,name,step,connection,status,script,table,target' },
  { name: SEQUENCE, metric: 'latency_wallet_total_ms', by: 'load_zone,connection,status,script,table,target' },
  { name: NOT_SENT, metric: 'latency_not_sent', by: 'load_zone,scenario,name,step,connection,script,table,target', counter: true },
]
const K6_SOURCE = 'Grafana Synthetic Monitoring scripted checks (new connections) and a Grafana Cloud k6 test (warm connections), both running latency/check.js'
const SM_SOURCE = 'Grafana Synthetic Monitoring scripted checks running latency/check.js'

// The k6 test's completed runs of the last 7 days, each run's warm requests,
// sequences and unsent requests as samples in the checks' terms (the load
// zone as config.json names it). New connections are the checks' to measure.
// `api` lets a test reach a local stub.
export async function fetchK6({ token, now, config = CONFIG, api = K6_API, concurrency = 4 }) {
  if (!token) throw new Error('K6_READ_TOKEN is not set')
  // A header refuses other characters, and fetch's error would quote the token.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('K6_READ_TOKEN holds a character a header cannot carry')
  const { stack_id: stack, load_test: test, load_zones: zones = {} } = config.k6 || {}
  if (!Number.isInteger(stack) || !Number.isInteger(test)) throw new Error('config.json: k6.stack_id and k6.load_test must be whole numbers')
  const origin = new URL(api).origin
  const headers = { Authorization: `Bearer ${token}`, 'X-Stack-Id': String(stack) }
  const get = async (path) => {
    const res = await fetch(origin + path, { headers, signal: AbortSignal.timeout(60_000) })
    if (!res.ok) {
      // k6 says why it refused a query in error.message. The token is masked
      // before the cut, which could leave a part of it that no longer matches.
      const why = await res.json().then((b) => b?.error?.message, () => null)
      const said = typeof why === 'string' && why ? `: ${why.split(token).join('[token]').slice(0, 200)}` : ''
      throw new Error(`k6 ${path.split('?')[0]} answered HTTP ${res.status}${said}`)
    }
    return res.json()
  }

  const since = now - 7 * DAY
  const runs = []
  let page = `/cloud/v6/load_tests/${test}/test_runs?$orderby=created%20desc&$top=100`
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
    const next = body['@nextLink'] && oldest > since ? new URL(body['@nextLink']) : null
    if (next && next.origin !== origin) throw new Error('the k6 test runs answer links outside the API')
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
        if (labels.target !== config.target || labels.connection !== 'warm') continue
        // increase extrapolates over the range: an unsent count can come back fractional.
        out.push({ labels: { __name__: m.name, ...labels, probe: zones[labels.load_zone] || labels.load_zone }, t: run.t, v: m.counter ? Math.round(v) : v })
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

// The k6 samples, or why they were not read. A failed read leaves only the
// warm rows empty: the checks' figures still publish, and not_read names the
// cause (never the token).
export async function readK6({ token, now, recorded = false, ...opts }) {
  if (recorded) return { why: 'a recorded run reads no k6 test' }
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
// run: a changed script or table is a changed figure, never mixed in.
function row(keys, list, now, shape) {
  const recent = list.filter((r) => r.t > now - 7 * DAY && r.t <= now)
  if (!recent.length) return { ...keys, empty: true }
  const { script, table } = recent.reduce((a, r) => (r.t > a.t ? r : a)).labels
  const runs = recent.filter((r) => r.labels.script === script && r.labels.table === table)
  const requests = shape !== 'sequence'
  const figures =
    shape === 'pooled'
      ? { p95_24h: figure(runs, now, DAY, 0.95, requests) }
      : { p50_24h: figure(runs, now, DAY, 0.5, requests), p95_7d: figure(runs, now, 7 * DAY, 0.95, requests) }
  return { ...keys, empty: false, ...figures, script, table }
}

// `k6` is true when the k6 test was read, otherwise why it was not.
export function build(samples, { now, config = CONFIG, k6 = 'the snapshot ran without reading the k6 test' }) {
  const groups = new Map()
  const add = (key, r) => (groups.get(key) || groups.set(key, []).get(key)).push(r)
  for (const r of samples) {
    const l = r.labels
    if (l.__name__ === SEQUENCE) add(['sequence', l.probe, l.connection].join('|'), r)
    if (l.__name__ !== REQUEST && l.__name__ !== NOT_SENT) continue
    add(['request', l.probe, l.scenario, l.step || '', l.name, l.connection].join('|'), r)
    add(['pooled', l.probe, l.scenario, l.connection].join('|'), r)
  }
  const seen = [...new Set(samples.map((r) => r.labels.probe).filter(Boolean))]
  const locations = [...config.locations, ...seen.filter((p) => !config.locations.includes(p)).sort()]
  const get = (...key) => groups.get(key.join('|')) || []
  const rows = []
  const pooled = []
  const sequences = []
  for (const location of locations) {
    for (const connection of CONNECTIONS) {
      for (const endpoint of REQUESTS.endpoints) {
        rows.push(row({ location, scenario: 'endpoints', endpoint, connection }, get('request', location, 'endpoints', '', endpoint, connection), now))
      }
      REQUESTS.wallet.forEach((endpoint, i) => {
        rows.push(row({ location, scenario: 'wallet', step: i + 1, endpoint, connection }, get('request', location, 'wallet', String(i + 1), endpoint, connection), now))
      })
      for (const scenario of ['endpoints', 'wallet']) {
        pooled.push(row({ location, scenario, connection }, get('pooled', location, scenario, connection), now, 'pooled'))
      }
      sequences.push(row({ location, connection }, get('sequence', location, connection), now, 'sequence'))
    }
  }
  return {
    schema: 1,
    generated: stamp(now),
    target: config.target,
    source: k6 === true ? K6_SOURCE : SM_SOURCE,
    not_read: k6 === true ? [] : [{ figures: 'connection warm, and the wallet sequence on one connection', runner: 'Grafana Cloud k6', why: k6 }],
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
    if (!['--out', '--now', '--recorded'].includes(argv[i]) || argv[i + 1] === undefined) throw new Error(`usage: snapshot.mjs --out DIR [--now TIME] [--recorded FILE]; got ${argv[i]}`)
    opts[argv[i].slice(2)] = argv[i + 1]
  }
  if (!opts.out) throw new Error('--out DIR is required')
  return opts
}

async function main() {
  const opts = args(process.argv.slice(2))
  const now = Math.floor((opts.now ? Date.parse(opts.now) : Date.now()) / 1000)
  if (!Number.isFinite(now)) throw new Error(`--now ${opts.now} is not a time`)
  const series = opts.recorded
    ? read(opts.recorded)
    : await fetchSeries({ grafanaUrl: process.env.GRAFANA_URL, token: process.env.GRAFANA_READ_TOKEN, now })
  const k6 = await readK6({ token: process.env.K6_READ_TOKEN, now, recorded: Boolean(opts.recorded) })
  if (k6.why?.startsWith('the k6 read failed')) console.error(`snapshot: ${k6.why}`)
  const snapshot = validate(build([...runs(series), ...(k6.samples || [])], { now, k6: k6.why ?? true }))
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
