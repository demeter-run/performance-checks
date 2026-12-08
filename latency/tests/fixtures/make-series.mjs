// Writes series.json: series shaped as the hosted Prometheus returns the
// check's metrics from Synthetic Monitoring, each run's value repeated every
// 2 minutes until the next run, and each probe's run-start gauge. Ends at
// NOW. Rerun after changing it:
//   node latency/tests/fixtures/make-series.mjs
import { writeFileSync } from 'node:fs'

export const NOW = Date.parse('2026-12-08T13:00:00Z') / 1000
const common = { job: 'Latency endpoints', instance: 'https://api.example', config_version: '1', table: 'cardano-mainnet/1', script: 'latency-v1.0.0', target: 'demeter' }
const series = []
const starts = new Map()

function run(metric, labels, t, value, repeats = 3) {
  const values = Array.from({ length: repeats }, (_, i) => [t + 120 * i, String(value)])
  series.push({ metric: { __name__: metric, ...common, ...labels }, values })
  const probe = starts.get(labels.probe) || starts.set(labels.probe, new Map()).get(labels.probe)
  // The run's start in ms, a little after the time it is stamped with.
  probe.set(t, values.map(([at]) => [at, String(t * 1000 + 1500)]))
}

// Ohio, /txs/{hash} on new connections: one run an hour for 8 days, run k
// at NOW - k hours - 10 minutes, worth 100 + k % 50 ms; run 5 answered 500.
for (let k = 0; k < 192; k++) {
  const status = k === 5 ? '500' : '200'
  const weight = ['light', 'medium', 'heavy'][k % 3]
  run('probe_latency_request_ms', { probe: 'Ohio', scenario: 'endpoints', name: '/txs/{hash}', connection: 'new', status, weight }, NOW - k * 3600 - 600, status === '200' ? 100 + (k % 50) : 10000.5)
}
// Frankfurt, /epochs/latest: two runs, 30 and 40 hours ago, none in 24 hours.
run('probe_latency_request_ms', { probe: 'Frankfurt', scenario: 'endpoints', name: '/epochs/latest', connection: 'new', status: '200', weight: 'none' }, NOW - 30 * 3600, 80)
run('probe_latency_request_ms', { probe: 'Frankfurt', scenario: 'endpoints', name: '/epochs/latest', connection: 'new', status: '200', weight: 'none' }, NOW - 40 * 3600, 90)
// Ohio, wallet step 9 and its sequence total: three runs in the last hours.
for (const [k, v] of [[1, 40], [2, 50], [3, 60]]) {
  run('probe_latency_request_ms', { probe: 'Ohio', scenario: 'wallet', step: '9', name: '/assets/{asset}', connection: 'new', status: '200', weight: 'light' }, NOW - k * 3600, v)
  run('probe_latency_wallet_total_ms', { probe: 'Ohio', scenario: 'wallet', connection: 'new', status: k === 3 ? 'failed' : 'ok', weight: 'light' }, NOW - k * 3600, v * 14)
}
// A location the configuration does not list.
run('probe_latency_request_ms', { probe: 'Tokyo', scenario: 'endpoints', name: '/txs/{hash}', connection: 'new', status: '200', weight: 'light' }, NOW - 3600, 150)

for (const [probe, byRun] of starts) {
  const values = [...byRun.values()].flat().sort((a, b) => a[0] - b[0])
  series.push({ metric: { __name__: 'probe_latency_run_start_ms', ...common, probe }, values })
}

if (process.argv[1] && process.argv[1].endsWith('make-series.mjs')) {
  writeFileSync(new URL('./series.json', import.meta.url), JSON.stringify(series) + '\n')
}
