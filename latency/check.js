// The latency method's check (README.md is the method). One GET to each
// endpoint on a new connection, the same endpoints again on one warm
// connection, and a wallet's refresh sequence on one connection. Runs
// unchanged under `k6 run` and Grafana Cloud k6; embed.mjs makes the
// one-file form a runner without local files needs.
import http from 'k6/http'
import { check } from 'k6'
import { Counter, Gauge, Trend } from 'k6/metrics'

const VERSION = '1.0.0'
const SCRIPT = 'latency-v' + VERSION

// embed.mjs replaces this line with the table, the request lists and settings.
const EMBEDDED = null

const TABLE = EMBEDDED ? EMBEDDED.table : JSON.parse(open(__ENV.TABLE || './lookup-table.mainnet.json'))
const REQUESTS = EMBEDDED ? EMBEDDED.requests : JSON.parse(open('./requests.json'))
// The runner's environment wins over embedded settings; an empty value does not count.
const ENV = Object.assign({}, EMBEDDED ? EMBEDDED.env : {})
for (const name in __ENV) if (__ENV[name] !== '') ENV[name] = __ENV[name]

const BASE_URL = String(ENV.BASE_URL || '').replace(/\/+$/, '')
const ORIGIN = (/^https?:\/\/[^/]+/.exec(BASE_URL) || [''])[0]
const API_KEY = ENV.API_KEY || ''
const KEY_HEADER = ENV.KEY_HEADER || 'project_id'
const WARM = !['0', 'false', 'off'].includes(String(ENV.WARM || '1').toLowerCase())
const SCENARIOS = String(ENV.SCENARIOS || 'endpoints,wallet').split(',').map((s) => s.trim())
const TIMEOUT_MS = Number(ENV.TIMEOUT_S || 10) * 1000
const TIMEOUT = TIMEOUT_MS + 'ms'
const BUDGET_MS = Number(ENV.RUN_BUDGET_S || 50) * 1000
const TARGET = ENV.TARGET || 'custom'
const TABLE_VERSION = TABLE.network + '/' + TABLE.version
const SLOT_MS = 15 * 60 * 1000

if (!ORIGIN) throw new Error('BASE_URL must be an http(s) URL')

// The measuring places, in a fixed order, by every name a runner gives them:
// a place's index spaces its ids from the other places' in the same run.
const PLACES = [
  ['ohio', 'amazonuscolumbus', 'cmh'],
  ['northvirginia', 'amazonusashburn', 'iad'],
  ['frankfurt', 'amazondefrankfurt', 'fra'],
  ['saopaulo', 'amazonbrsaopaulo', 'gru'],
  ['singapore', 'amazonsgsingapore', 'sin'],
]

export const options = {
  // Every system tag but `url`: the filled path holds the drawn ids.
  systemTags: ['proto', 'subproto', 'status', 'method', 'name', 'group', 'check', 'error_code', 'tls_version', 'scenario', 'service', 'expected_response'],
}

http.setResponseCallback(http.expectedStatuses(200))

const REQUEST_MS = new Trend('latency_request_ms', true)
const SEQUENCE_MS = new Trend('latency_wallet_total_ms', true)
const NOT_SENT = new Counter('latency_not_sent')
// The run's start in ms: unique per run, so a reader of the series can tell
// a run from a runner rewriting the previous run's values.
const RUN_START = new Gauge('latency_run_start_ms')

function hash(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0
  return h
}

// mulberry32: a small seeded generator, the same in every runner.
function random(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function permutation(list, key) {
  const out = list.slice()
  const next = random(hash(key))
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

const range = (n) => Array.from({ length: n }, (_, i) => i)

// A place's first draw of a kind: the entry at its own position in the
// run's permutation, which every place computes alike from the seed.
function first(run, pass, kind) {
  const list = permutation(TABLE[kind], run.seed + '/' + pass + '/' + kind)
  return list[run.offset % list.length]
}

// A second draw of the kind in the same run (the warm pass, the wallet's
// second token). Places take the ids no place drew first, in an order the
// seed sets; once those run out, the rest take another place's first id,
// never their own. Which places must share changes from run to run.
function second(run, pass, kind) {
  const key = run.seed + '/' + pass + '/' + kind
  const list = permutation(TABLE[kind], key)
  const n = PLACES.length
  if (run.offset >= n) return list[(run.offset + n) % list.length]
  const free = range(list.length).slice(n).concat(permutation(range(n), key + '/shared'))
  for (const place of permutation(range(n), key + '/order')) {
    const i = free.findIndex((position) => position !== place)
    const position = free.splice(Math.max(i, 0), 1)[0]
    if (place === run.offset) return list[position % list.length]
  }
}

const kindOf = (pattern) => (pattern.includes('{number}') ? 'epoch_blocks' : /\{(\w+)\}/.exec(pattern)[1])

function placeOffset(place) {
  const name = String(place).toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!name) return 0
  const index = PLACES.findIndex((names) => names.includes(name))
  return index >= 0 ? index : hash(name) % 1024
}

// The ids a place draws in a run, to replay a run by hand and for tests.
export function draws(seed, place) {
  const run = { seed: String(seed), offset: placeOffset(place) }
  const kinds = [...new Set(REQUESTS.endpoints.filter((p) => p.includes('{')).map(kindOf))]
  // An entry that fills several values (an epoch and a pool) has no single id.
  const id = (entry) => (entry.id !== undefined ? entry.id : JSON.stringify(entry))
  const endpoints = {}
  for (const kind of kinds) endpoints[kind] = { new: id(first(run, 'endpoints', kind)), warm: id(second(run, 'endpoints', kind)) }
  const wallet = { row: first(run, 'wallet', 'wallet').address, assets: [first(run, 'wallet', 'asset').id, second(run, 'wallet', 'asset').id] }
  return { endpoints, wallet }
}

function weightOf(kind, id) {
  const entry = TABLE[kind].find((e) => e.id === id)
  return entry ? entry.weight : 'unrated'
}

function locate() {
  const named = ENV.LOCATION || ENV.K6_CLOUDRUN_LOAD_ZONE
  if (named) return named
  // No place given (Synthetic Monitoring passes no environment): ask
  // Cloudflare which of its locations the request entered.
  const res = http.get(ORIGIN + '/cdn-cgi/trace', {
    headers: { Connection: 'close' },
    tags: { name: '/cdn-cgi/trace', scenario: 'locate' },
    timeout: TIMEOUT,
  })
  const colo = res.status === 200 && /^colo=([A-Z]{3})$/m.exec(String(res.body))
  return colo ? colo[1] : ''
}

// A request is sent only while its whole timeout still fits in the run
// budget, so the run ends within it.
const room = (run) => Date.now() - run.started + TIMEOUT_MS <= BUDGET_MS

// One GET. `close` asks for the connection to end after it, so the next
// request opens its own. `connection` is read from what was measured; a
// request left unsent has nothing measured and is filed under `expected`,
// the connection it would have used.
function send(run, path, tags, close, expected, pass) {
  const base = Object.assign({ table: TABLE_VERSION, script: SCRIPT, target: TARGET }, tags)
  if (!room(run)) {
    NOT_SENT.add(1, Object.assign({ connection: expected }, base))
    run.notSent++
    return null
  }
  const headers = { [KEY_HEADER]: API_KEY }
  if (close) headers.Connection = 'close'
  const res = http.get(BASE_URL + path, { headers, tags: base, timeout: TIMEOUT, responseType: 'none' })
  const t = res.timings
  // `new` when it measured connect or TLS time, or got no answer without
  // sending anything: it failed opening a connection (name, refused).
  const opened = t.connecting > 0 || t.tls_handshaking > 0 || (res.status === 0 && t.sending === 0 && t.waiting === 0)
  const connection = opened ? 'new' : 'warm'
  // From request start to last byte: waiting for a connection included.
  const ms = t.blocked + t.duration
  REQUEST_MS.add(ms, Object.assign({ connection, status: String(res.status) }, base))
  const label = [tags.scenario, pass, tags.step, tags.name].filter(Boolean).join(' ')
  const ok = check(res, { [label + ' is 200']: (r) => r.status === 200 }, base)
  // Status and error code only: an answer body is never read or logged.
  if (!ok) run.failed.push(label + ' status=' + res.status + ' error_code=' + res.error_code)
  return { ms, connection, ok }
}

function fill(pattern, entry, kind) {
  return pattern.replace(/\{(\w+)\}/g, (_, k) => String(k === kind ? entry.id : entry[k]))
}

function endpointPass(run, pass) {
  const patterns = REQUESTS.endpoints
  let ok = 0
  patterns.forEach((pattern, i) => {
    let path = pattern
    let weight = 'none'
    if (pattern.includes('{')) {
      const kind = kindOf(pattern)
      const entry = pass === 'new' ? first(run, 'endpoints', kind) : second(run, 'endpoints', kind)
      path = fill(pattern, entry, kind)
      weight = entry.weight
    }
    const close = pass === 'new' || i === patterns.length - 1
    const r = send(run, path, { scenario: 'endpoints', name: pattern, weight }, close, pass, pass)
    if (r && r.ok) ok++
  })
  return 'endpoints ' + pass + ' ' + ok + '/' + patterns.length
}

function endpoints(run) {
  const lines = [endpointPass(run, 'new')]
  if (WARM) {
    // Opens the warm connection; its own time is not a figure.
    if (room(run)) {
      http.get(BASE_URL + '/health', {
        headers: { [KEY_HEADER]: API_KEY },
        tags: { name: 'opener', scenario: 'endpoints', table: TABLE_VERSION, script: SCRIPT, target: TARGET },
        timeout: TIMEOUT,
        responseType: 'none',
        responseCallback: http.expectedStatuses({ min: 0, max: 599 }),
      })
    }
    lines.push(endpointPass(run, 'warm'))
  }
  return lines
}

function wallet(run) {
  const row = first(run, 'wallet', 'wallet')
  const assets = [first(run, 'wallet', 'asset'), second(run, 'wallet', 'asset')]
  const rowWeight = weightOf('address', row.address)
  const steps = REQUESTS.wallet
  let used = 0
  let total = 0
  let opened = 0
  let ok = 0
  let sent = 0
  steps.forEach((pattern, i) => {
    let weight = pattern.includes('{') ? rowWeight : 'none'
    const path = pattern.replace(/\{(\w+)\}/g, (_, k) => {
      if (k !== 'asset') return k === 'hash_or_number' ? row.block : row[k]
      const asset = assets[used++ % assets.length]
      weight = asset.weight
      return asset.id
    })
    const expected = WARM && i > 0 ? 'warm' : 'new'
    const r = send(run, path, { scenario: 'wallet', name: pattern, step: String(i + 1), weight }, i === steps.length - 1, expected)
    if (!r) return
    sent++
    total += r.ms
    if (r.connection === 'new') opened++
    if (r.ok) ok++
  })
  if (sent === steps.length) {
    // `warm`: the sequence ran on one connection, opened by its first call.
    const connection = opened <= 1 ? 'warm' : 'new'
    const status = ok === steps.length ? 'ok' : 'failed'
    SEQUENCE_MS.add(total, { scenario: 'wallet', connection, status, weight: rowWeight, table: TABLE_VERSION, script: SCRIPT, target: TARGET })
    return 'wallet ' + ok + '/' + steps.length + ' total=' + Math.round(total) + 'ms on ' + (connection === 'warm' ? 'one connection' : opened + ' connections')
  }
  return 'wallet ' + ok + '/' + steps.length + ' incomplete'
}

// One run of the check. `runner` names the runner when RUNNER is not set:
// it is added to the slot seed, so runners draw differently, but a run with
// the warm pass on asks every id whatever the seed (README, "Two runners").
export function measure(runner) {
  const started = Date.now()
  RUN_START.add(started, { table: TABLE_VERSION, script: SCRIPT, target: TARGET })
  const place = locate()
  const name = ENV.RUNNER || runner || ''
  const run = {
    started,
    seed: ENV.SEED || String(Math.floor(started / SLOT_MS)) + (name ? '/' + name : ''),
    offset: placeOffset(place),
    failed: [],
    notSent: 0,
  }
  console.log(SCRIPT + ' table=' + TABLE_VERSION + ' seed=' + run.seed + ' place=' + (place || 'unknown') + ' offset=' + run.offset + ' warm=' + (WARM ? 'on' : 'off'))
  const lines = []
  if (SCENARIOS.includes('endpoints')) lines.push(...endpoints(run))
  if (SCENARIOS.includes('wallet')) lines.push(wallet(run))
  if (run.notSent) lines.push(run.notSent + ' not sent (run budget)')
  console.log(lines.join('; ') + (run.failed.length ? '; failed: ' + run.failed.join('; ') : ''))
}

export default function () {
  measure('')
}
