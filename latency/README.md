# Latency

How long a Cardano API answers, measured so that anyone can read how the
figure was made and rerun it. This folder is the method: the script
(`check.js`), the ids it asks for (`lookup-table.mainnet.json`), the requests
(`requests.json`) and the code that takes the published figures (`snapshot/`).

## What is measured

**One HTTP GET, from request start to the last byte of the answer.** That
includes waiting for a connection: name resolution, TCP and TLS when the
request opens its own. In k6 terms it is `blocked + duration`. The answer's
body is read and thrown away; it is never stored or logged.

The API is Blockfrost-compatible, on Cardano mainnet, called with a project
key in a header, as a customer calls it.

**Two scenarios:**

- **`endpoints`**: one GET to each of 14 endpoints (`requests.json`,
  `endpoints`), each on a new connection. Then, where the runner keeps
  connections, the same 14 again on one warm connection, opened first by a
  request that is not measured.
- **`wallet`**: the 14 calls a light wallet makes when it opens and
  refreshes, in order, on one connection, as the wallet would
  (`requests.json`, `wallet`): the tip, protocol parameters, the address's
  newest transactions, its UTxOs and balance, the stake account, its pool's
  name, its rewards, two tokens' metadata, then the newest transaction, its
  UTxOs, its metadata and its block. The order and the calls come from the
  public code of Nami, Lace's SDK (cardano-js-sdk) and Lucid Evolution. The
  calls go one after another, so each call's time is its own, and the sum of
  the 14 is recorded as the sequence's own figure.

**New and warm connections.** A request is `new` when it opened its own
connection: it measured connect or TLS time. It is `warm` when it rode a
connection already open. The script reads this from what each request
measured, never from what it meant to do. A request that got no answer and
sent nothing (the name did not resolve, the connection was refused) failed
opening a connection, so it is `new`. A sequence is `warm` when every call
rode the connection its first call opened.

## From where, and how often

Five places, all in cloud data centres: Ohio, North Virginia, Frankfurt,
São Paulo and Singapore.

Every published figure comes from one runner: **a Grafana Cloud k6 test,
every 2 hours** (`cloud.js`), one virtual user in each of the five zones
running `check.js` once with the warm pass on. Each run measures the 14
endpoints on new connections, then again on one warm connection, and the
wallet sequence on one connection. A place has 12 runs a day, 84 runs in
7 days and 360 runs in 30 days. `snapshot/config.json` names the test, its
schedule and the window of each figure.

No run measures the wallet sequence on new connections, each call opening
its own: the published sequence is the one on one connection, labelled
`warm`, and its first call, which opens that connection, is a `new` row of
its own. The sequence's `new` rows are published empty.

The places sit next to the API's CDN entry points, so a new connection
costs them a few milliseconds. A home or office connection pays its own
distance to the CDN on top, once per new connection.

## Which figures

Over the measured runs, by place, scenario, endpoint and connection kind:

| Figure | Window | Runs a place has | What the sample holds |
|---|---|---|---|
| p50 per endpoint | 7 days | 84 runs | A median to a few percent; it wants about 90 runs. |
| p95 per endpoint | 30 days | 360 runs | A p95 to about ±8%. About 600 runs would hold it to ±5%: 50 days at this schedule. |
| p95 pooled over a scenario's endpoints | 7 days | 84 runs, about 1,100 requests | Pooling the endpoints holds a p95 to about ±5% within the week. |
| p95 pooled, wallet on new connections | 7 days | 84 runs, 84 requests | Only the wallet's first call opens a connection, so this pool holds one request a run: a rough p95, to about ±20%. |
| wallet sequence total, p50 and p95 | 7 days, 30 days | 84 runs, 360 runs | As per endpoint. |

A shorter window would hold fewer runs than these figures need: a day has
12. Percentiles interpolate linearly between the closest ranks.

**Every figure carries its run count and its failure count.** A request that
fails or answers other than 200 is a failure: it is counted, the run goes
on, and it is left out of the percentile. Each run has a budget of about
50 seconds and each request a timeout of 10 seconds. A request is sent only
while its whole timeout still fits in the budget, so a run ends within it;
the ones left out are recorded as not sent, and every figure carries their
count beside its runs. A place with no run in the window is shown as
empty, never as zero.

## The ids it asks for

`lookup-table.mainnet.json` holds 8 to 10 public mainnet ids for each kind
of value a path needs (stake address, address, asset, pool, epoch and pool,
transaction) for the `endpoints` scenario, and 8 wallet rows for the
`wallet` scenario. A row keeps one wallet's ids together: its address, stake
address, delegated pool, two tokens it holds, its latest transaction and
that transaction's block. No id of a row is in another kind or another row,
so the two scenarios never ask for the same id, in one run or in two checks
run close together. Each entry says its `weight`
(`light`, `medium`, `heavy`) and `why`. About a quarter of each kind is
heavy on purpose: with random ids the p95 reads the heavy ids, and with a
quarter of them it does so steadily rather than jumping from one day to the
next. The wallet rows are not a kind: 4 rows are light and 4 medium, none
heavy, and the wallet's figures read those rows only. The table is part of
the figure: it has a `version`, every request
is tagged with it, and a changed table is a changed figure. Replace it with
your own, or point the script at another file with `TABLE`.

**The draw.** Each run takes a seed: `SEED` when set, otherwise the
15-minute slot it starts in (plus `RUNNER`, when set). From the seed it
shuffles each kind's ids, and each place takes the id at its own position,
so the five places never ask for the same id in the same pass. An API
may cache answers for a few minutes, and a place asking for an id another
place just asked for would read that cache. A second draw of a kind in the
same run (the warm pass) takes the ids no place drew first; with 8 ids for
5 places only 3 are left, so 2 places take another place's first id, never
their own. Which 2 changes with the seed, so over a day every place shares
about as often. The wallet's row comes from a shuffle of its own, so each
place asks for a different wallet's ids. The run logs its seed, table
version and place, so its requests can be replayed (`draws(seed, place)` in
`check.js` lists them). Each request is tagged with its id's weight, never
with the id.

**The place.** From `LOCATION`; on Grafana Cloud k6, from the load zone;
otherwise from the CDN's own trace (`/cdn-cgi/trace`), which names the entry
point the request reached. A place the script does not know still gets a
fixed position of its own.

## What the method does not say

- **One account's worst case.** The ids are public, the requests are light
  and few, and the key is a probe's. An account with heavy queries or near
  its rate limit sees other figures.
- **A browser.** No page, no parallel calls over one HTTP/2 connection, no
  browser connection pool.
- **Another API.** Only the Blockfrost-compatible API, and only these
  endpoints.
- **Which region answered.** The answer does not say which origin served it
  yet; the figures are by measuring place.

## Rerun it

You need a project key for a Blockfrost-compatible Cardano mainnet API, and
its URL including any path prefix (for Demeter, the endpoint the Console
shows for your port).

### 1. From your machine, with k6

Install [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/), then:

```sh
git clone https://github.com/demeter-run/performance-checks
cd performance-checks/latency
BASE_URL=https://<your endpoint> API_KEY=<your key> k6 run check.js
```

The last lines say what ran: the seed, the place, how many endpoints
answered 200 on each pass, the wallet total and anything that failed. Each
request's figure is the `latency_request_ms` metric, tagged as below; add
`--out json=run.json` to keep them all. From home your new connections pay
your own distance to the CDN (see above).

### 2. On Grafana Cloud, from the same places

This is how the published figures are made:

```sh
k6 cloud login
k6 cloud run -e BASE_URL=https://<your endpoint> -e API_KEY=<your key> cloud.js
```

It runs once in each of the five zones. We schedule the test every 2 hours
in Grafana Cloud; each run costs the 1 virtual-user hour minimum, so every
2 hours is about 365 a month, within the free plan's 500 virtual-user hours.

**Optionally, Synthetic Monitoring.** A scripted check can measure new
connections from the same places more often, as a cross-check of your own;
it is not a source of the published figures. A scripted check cannot read
local files or an environment, so make one file with the settings inside:

```sh
API_KEY=<your key> node embed.mjs BASE_URL=https://<your endpoint> WARM=0 SCENARIOS=endpoints > check.endpoints.js
```

Paste it into a new scripted check, choose the five places and a
frequency; make a second one with `SCENARIOS=wallet`. The free plan
includes 100,000 API test executions a month (one per place per minute of
run): two checks from five places every 15 minutes is about 29,000. The
file holds your key: keep it out of anything you share.

**Two runners.** The test asks every id of the endpoints' kinds: with 8 to
10 ids a kind and five places, its two draws of a kind cover the whole kind,
whatever the seed. Its wallet scenario asks for 5 of the 8 wallet rows, as
every wallet check run does, so the two always share at least 2 rows.
`RUNNER` changes which ids a run draws, not that overlap. The API caches
some answers for up to 5 minutes, so a run that asks an id within 5 minutes
after another run asked it reads the cached answer and comes out low. The
same goes for any other run against the same API, one from your machine
included. A run sends for at most 50 s, so keep about 6 minutes between the
start of each test run and every check run on either side of it.
Synthetic Monitoring gives each check its own phase on each probe, which
moves whenever the probe's agent restarts or the check is edited: read the
phases from the checks' `latency_run_start_ms`, and the test's start-up
delay from a few of its runs. Where the runs cannot be kept apart, leave
the overlapping ones out when you read the figures, finding them by
`latency_run_start_ms`.

### 3. A single-request cross-check with another service

[Globalping](https://globalping.io) sends one GET from community probes in
many more places and returns DNS, TCP, TLS, first-byte and download times:

```sh
curl -s https://api.globalping.io/v1/measurements -H 'content-type: application/json' -d '{
  "type": "http", "target": "<your endpoint host>", "locations": [{ "magic": "Frankfurt" }],
  "measurementOptions": { "protocol": "HTTPS",
    "request": { "method": "GET", "path": "<path prefix>/epochs/latest", "headers": { "project_id": "<throwaway key>" } } }
}'
curl -s https://api.globalping.io/v1/measurements/<id from the answer>
```

Compare its `timings.total` with the `new` figure of the same endpoint.
One request per probe: no warm connection and no wallet sequence.

**Use a throwaway key.** Globalping publishes every measurement's options,
request headers included, to anyone with its id for about six months, and
the probe that sends it is a stranger's machine. Make a project for the
check, use its key, and delete the project afterwards.

## Settings

| Variable | Default | What it sets |
|---|---|---|
| `BASE_URL` | none | The API's URL, path prefix included |
| `API_KEY` | empty | The project key |
| `KEY_HEADER` | `project_id` | The header that carries the key |
| `WARM` | `1` | `0` skips the warm pass (for a runner that never keeps a connection) |
| `SCENARIOS` | `endpoints,wallet` | Which scenarios run |
| `LOCATION` | from the runner | The place's name, for the draw |
| `SEED` | the 15-minute slot | The draw's seed, to replay a run |
| `RUNNER` | empty; `cloud-k6` in `cloud.js` | Added to the slot seed, so two runners draw differently. It does not keep runs apart: two runs close in time can still ask the same ids, and the test asks every id of the endpoints' kinds. Schedule runners apart instead (section 2, "Two runners") |
| `TARGET` | `custom` | A name for the API measured, tagged on every figure |
| `TIMEOUT_S` | `10` | Each request's timeout |
| `RUN_BUDGET_S` | `50` | When the run stops sending |
| `TABLE` | `./lookup-table.mainnet.json` | The lookup table |

## What a run records

- `latency_request_ms`: each request's time, tagged `scenario`, `name` (the
  endpoint's pattern, never the filled path), `step` (wallet calls),
  `weight` (the id's; on a wallet call, its row's), `table`, `script`,
  `target`, `connection` and `status`.
- `latency_wallet_total_ms`: the sequence's total, tagged `connection`,
  `status` (`ok` when all 14 answered 200) and the row's `weight`, when all
  14 calls were sent.
- `latency_not_sent`: requests the run budget left out, tagged as the
  request would have been, with the `connection` it would have used: on a
  runner with the warm pass off, `new`.
- `latency_run_start_ms`: the run's start, in milliseconds since 1970,
  tagged `table`, `script` and `target`. It tells one run from the next.

k6's own `http_req_*` metrics carry the same tags but `connection` and
`status`, which are only known after the request; no metric carries the
URL.

## The published snapshot

Every 2 hours, after the k6 test's runs have ended, Demeter takes a snapshot
with `snapshot/snapshot.mjs`, run from this repository's image, and
publishes it on [demeter.run/performance](https://demeter.run/performance),
which is the record. The snapshot reads the k6 test's completed runs of the
longest window from the Grafana Cloud k6 API with a read-only token (`k6` in
`snapshot/config.json`: the stack, the load test, its schedule and the place
each load zone stands for). It computes the figures above over the windows
`windows_d` names and writes them to `--out` as `latest.json` and
`YYYY/MM/DD/HH.json`, beside `lookup-table.mainnet.json`, the table the
figures were measured with, as the image's commit holds it.
`snapshot/schema.v1.json` describes the file; its figure names (`p50_24h`,
`p95_7d`, `p95_24h`) are kept from its first version and no longer give
their window.

k6 keeps a run's aggregates, not its samples, so the snapshot asks each run
for the mean (k6's `histogram_avg`), grouped by every tag. Each group then
holds one request, because each zone runs each pass once, and the row's
percentiles are taken over those. A run counts at its creation time. Runs
that k6 refused or that have not finished are left out, and so is a
sequence the test had to run on more than one connection: it is not the
sequence on new connections. Without `K6_READ_TOKEN` the snapshot reads
nothing, writes nothing and says why. A request the API refuses for load
(429), fails on its side (5xx), drops or lets time out is asked again,
twice, after 2 and then 8 seconds. When reading the k6 test still fails
(those errors persisting, or a refused query), every row of that snapshot
is empty and its `not_read` says why, naming both connection kinds.

A run takes no snapshot when the `latest.json` already in `--out` is from
the same UTC hour, under 40 minutes old, and read the k6 test, so a run
repeated soon after a good one adds nothing.

### Take your own

Anyone can take the same snapshot of their own Grafana Cloud k6 test: point
`k6` in `snapshot/config.json` at it, then, with a read-only token,

```sh
npm ci
K6_READ_TOKEN=<token> node latency/snapshot/snapshot.mjs --out snapshot
```

`--now TIME` takes the snapshot as of an earlier time, and `--recorded FILE`
computes it from a saved k6 read instead of the API.

The image takes the same arguments. Each `sha-<commit>` tag is built from
that commit of `main` and holds its `snapshot/config.json`, so it reads the
test that commit names; to read your own, build the image from your
checkout (`docker build -t performance-checks .`) and run that:

```sh
mkdir -p snapshot
docker run --rm --user "$(id -u):$(id -g)" -e K6_READ_TOKEN -v "$PWD/snapshot:/out" \
  performance-checks --out /out
```

### When the windows start later

With windows this long, a change in the service measured takes a week to
show in a p50 and a month in a p95: the runs from before it dominate. When
a change makes the earlier runs of some places describe a different
service, `window_starts` in `snapshot/config.json` starts their windows at
the change:

```json
"window_starts": [
  { "since": "2026-01-31T12:00:00Z", "locations": ["Frankfurt"], "reason": "origin added" }
]
```

`locations` is a list of the places the k6 zone map names, or `"all"`.
While `since` falls inside the longest window, every figure of those places
counts only the runs after it, and their rows carry it as `window_start`.
The run counts say how many runs are left: a figure with fewer runs than it
wants still publishes, with its count, and a place with none yet is empty.
A later entry for the same place replaces an earlier one, and an entry older
than the longest window no longer changes anything.

It is for a change in what is measured, never to leave out a bad day. Each
entry gives a short, generic reason and arrives as a reviewed change, so the
repository's history keeps every one, removed ones included.

## Versions

`check.js` states its `VERSION`. When a change to the script, the requests
or the table reaches `main`, the `latency tag` workflow tags it
`latency-v<VERSION>` unless that tag exists, so bump `VERSION` with any
change that changes a figure. Every request carries its script tag and
table version. In the snapshot, each row's figures come from the runs of
one script and one table, those of its newest run, and the row names both:
runs of an earlier version drop out of the figure rather than mix in.
