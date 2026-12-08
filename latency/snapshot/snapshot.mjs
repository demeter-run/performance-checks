#!/usr/bin/env node
// Reads the latency check's series from a Grafana Cloud stack's hosted
// Prometheus and writes the snapshot the page reads: latest.json and one
// file per hour, YYYY/MM/DD/HH.json. Figures and fields: ../README.md and
// schema.v1.json. The token is read from the environment and only ever sent
// as the Authorization header.
//
//   GRAFANA_URL=https://<stack>.grafana.net GRAFANA_READ_TOKEN=… \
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

export function build(samples, { now, config = CONFIG }) {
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
    generated: new Date(now * 1000).toISOString().replace(/\.\d+Z$/, 'Z'),
    target: config.target,
    source: 'Grafana Synthetic Monitoring scripted checks running latency/check.js',
    not_read: config.not_read,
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
  const snapshot = validate(build(runs(series), { now }))
  const dated = write(snapshot, opts.out)
  const filled = snapshot.rows.filter((r) => !r.empty).length
  console.log(`wrote ${dated} and latest.json: ${filled} of ${snapshot.rows.length} rows with runs`)
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(`snapshot: ${e.message}`)
    process.exit(1)
  })
}
