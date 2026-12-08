// The latency method's check (README.md is the method). One GET to each
// endpoint on a new connection, the same endpoints again on one warm
// connection, and a wallet's refresh sequence on one connection. Runs
// unchanged under `k6 run` and Grafana Cloud k6; embed.mjs makes the
// one-file form a runner without local files needs.
import http from 'k6/http'
import { check } from 'k6'
import { Counter, Trend } from 'k6/metrics'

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
const TIMEOUT = Number(ENV.TIMEOUT_S || 10) + 's'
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

// A place takes the entry at its own position in the run's permutation of a
// kind; `shift` moves a second draw of the same run past every place's first.
function draw(run, pass, kind, shift) {
  const list = permutation(TABLE[kind], run.seed + '/' + pass + '/' + kind)
  return list[(run.offset + (shift || 0)) % list.length]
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

function placeOffset(place) {
  const name = String(place).toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!name) return 0
  const index = PLACES.findIndex((names) => names.includes(name))
  return index >= 0 ? index : hash(name) % 1024
}

// One GET. `close` asks for the connection to end after it, so the next
// request opens its own. `connection` is read from what was measured.
function send(run, path, tags, close, pass) {
  const base = Object.assign({ table: TABLE_VERSION, script: SCRIPT, target: TARGET }, tags)
  if (Date.now() - run.started > BUDGET_MS) {
    NOT_SENT.add(1, base)
    run.notSent++
    return null
  }
  const headers = { [KEY_HEADER]: API_KEY }
  if (close) headers.Connection = 'close'
  const res = http.get(BASE_URL + path, { headers, tags: base, timeout: TIMEOUT, responseType: 'none' })
  const t = res.timings
  const connection = t.connecting > 0 || t.tls_handshaking > 0 ? 'new' : 'warm'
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

function endpointPass(run, pass, shift, connectionWanted) {
  const patterns = REQUESTS.endpoints
  let ok = 0
  patterns.forEach((pattern, i) => {
    let path = pattern
    let weight = 'none'
    if (pattern.includes('{')) {
      const kind = pattern.includes('{number}') ? 'epoch_blocks' : /\{(\w+)\}/.exec(pattern)[1]
      const entry = draw(run, 'endpoints', kind, shift)
      path = fill(pattern, entry, kind)
      weight = entry.weight
    }
    const close = connectionWanted === 'new' || i === patterns.length - 1
    const r = send(run, path, { scenario: 'endpoints', name: pattern, weight }, close, pass)
    if (r && r.ok) ok++
  })
  return 'endpoints ' + pass + ' ' + ok + '/' + patterns.length
}

function endpoints(run) {
  const lines = [endpointPass(run, 'new', 0, 'new')]
  if (WARM) {
    // Opens the warm connection; its own time is not a figure.
    http.get(BASE_URL + '/health', {
      headers: { [KEY_HEADER]: API_KEY },
      tags: { name: 'opener', scenario: 'endpoints', table: TABLE_VERSION, script: SCRIPT, target: TARGET },
      timeout: TIMEOUT,
      responseType: 'none',
      responseCallback: http.expectedStatuses({ min: 0, max: 599 }),
    })
    lines.push(endpointPass(run, 'warm', PLACES.length, 'warm'))
  }
  return lines
}

function wallet(run) {
  const row = draw(run, 'wallet', 'wallet')
  const assets = [draw(run, 'wallet', 'asset'), draw(run, 'wallet', 'asset', PLACES.length)]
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
    const r = send(run, path, { scenario: 'wallet', name: pattern, step: String(i + 1), weight }, i === steps.length - 1)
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

export default function () {
  const place = locate()
  const run = {
    started: Date.now(),
    seed: ENV.SEED || String(Math.floor(Date.now() / SLOT_MS)) + (ENV.RUNNER ? '/' + ENV.RUNNER : ''),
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
