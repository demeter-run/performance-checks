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
const CONNECTIONS = ['new', 'warm']

// The series of the last 7 days, one query per day, merged per series.
// `insecure` lets a test reach a local stub over http.
export async function fetchSeries({ grafanaUrl, token, now, config = CONFIG, insecure = false }) {
  const scheme = insecure ? /^https?:\/\/[A-Za-z0-9.:-]+$/ : /^https:\/\/[A-Za-z0-9.-]+$/
  if (!scheme.test(grafanaUrl || '')) throw new Error('GRAFANA_URL must be https://<host>, without a path')
  if (!token) throw new Error('GRAFANA_READ_TOKEN is not set')
  if (!/^[A-Za-z0-9_.-]+$/.test(config.target) || !/^[A-Za-z0-9_-]+$/.test(config.datasource)) throw new Error('config.json: target or datasource holds an unexpected character')
  const selector = `{__name__=~"${REQUEST}|${SEQUENCE}",target="${config.target}"}`
  const merged = new Map()
  for (let day = 0; day < 7; day++) {
    const params = new URLSearchParams({ query: `${selector}[1d]`, time: String(now - day * DAY) })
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

// Synthetic Monitoring repeats a run's value until the next run: a run is
// one stretch of equal values in a series, timed by its first sample.
export function runs(series) {
  const out = []
  for (const s of series) {
    let last
    for (const [t, v] of [...s.values].sort((a, b) => a[0] - b[0])) {
      if (v !== last) out.push({ labels: s.metric, t: Number(t), v: Number(v) })
      last = v
    }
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

function figure(list, now, window, q) {
  const inWindow = list.filter((r) => r.t > now - window && r.t <= now)
  const ok = inWindow.filter((r) => r.labels.status === '200' || r.labels.status === 'ok')
  const value = quantile(ok.map((r) => r.v).sort((a, b) => a - b), q)
  return { value_ms: value === null ? null : Math.round(value * 10) / 10, runs: inWindow.length, failures: inWindow.length - ok.length }
}

function row(keys, list, now, pooled) {
  const recent = list.filter((r) => r.t > now - 7 * DAY && r.t <= now)
  if (!recent.length) return { ...keys, empty: true }
  const distinct = (label) => [...new Set(recent.map((r) => r.labels[label]).filter(Boolean))].sort()
  const figures = pooled ? { p95_24h: figure(recent, now, DAY, 0.95) } : { p50_24h: figure(recent, now, DAY, 0.5), p95_7d: figure(recent, now, 7 * DAY, 0.95) }
  return { ...keys, empty: false, ...figures, scripts: distinct('script'), tables: distinct('table') }
}

export function build(samples, { now, config = CONFIG }) {
  const groups = new Map()
  const add = (key, r) => (groups.get(key) || groups.set(key, []).get(key)).push(r)
  for (const r of samples) {
    const l = r.labels
    if (l.__name__ === SEQUENCE) add(['sequence', l.probe, l.connection].join('|'), r)
    if (l.__name__ !== REQUEST) continue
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
        pooled.push(row({ location, scenario, connection }, get('pooled', location, scenario, connection), now, true))
      }
      sequences.push(row({ location, connection }, get('sequence', location, connection), now))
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
