// check.js as a Grafana Cloud k6 test: one run in each of the five load
// zones, with the warm pass on. It asks every id of the endpoints' kinds, so
// schedule it away from the 15-minute checks (README, "Two runners").
//   k6 cloud run -e BASE_URL=… -e API_KEY=… latency/cloud.js
import { measure, options as checkOptions } from './check.js'

const ZONES = ['amazon:us:columbus', 'amazon:us:ashburn', 'amazon:de:frankfurt', 'amazon:br:sao paulo', 'amazon:sg:singapore']

export const options = Object.assign({}, checkOptions, {
  scenarios: { check: { executor: 'per-vu-iterations', vus: ZONES.length, iterations: 1, maxDuration: '2m' } },
  cloud: {
    name: 'latency check',
    distribution: Object.fromEntries(ZONES.map((loadZone, i) => ['zone' + i, { loadZone, percent: 100 / ZONES.length }])),
  },
})

export default function () {
  measure('cloud-k6')
}
