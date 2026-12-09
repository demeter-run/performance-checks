# Latency

How long a Cardano API answers, measured so that anyone can read how the
figure was made and rerun it. This folder is the method: the script
(`check.js`), the ids it asks for (`lookup-table.mainnet.json`), the requests
(`requests.json`) and the job that publishes the figures (`snapshot/`).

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

- **New connections, every 15 minutes:** Grafana Synthetic Monitoring
  scripted checks, one per scenario, with the warm pass off. That runner
  never reuses a connection, so its wallet total is the sequence on 14 new
  connections: a pessimistic figure, labelled `new`.
- **Warm connections, every hour:** a Grafana Cloud k6 test, one virtual
  user in each of the five zones, warm pass on (`cloud.js`). It gives the
  warm figures and the wallet sequence on one connection, labelled `warm`.

The places sit next to the API's CDN entry points, so a new connection
costs them a few milliseconds. A home or office connection pays its own
distance to the CDN on top, once per new connection.

## Which figures

Over the measured runs, by place, scenario, endpoint and connection kind:

| Figure | Window | Why that window |
|---|---|---|
| p50 per endpoint | 24 hours | A day of 15-minute runs (96) holds a median to a few percent. |
| p95 per endpoint | 7 days | A day holds a per-endpoint p95 only to about ±20%; a week to about ±5%. |
| p95 pooled over the endpoints | 24 hours | Pooling the endpoints gives a day enough requests for a p95. |
| wallet sequence total, p50 and p95 | 24 hours, 7 days | As per endpoint. |

Warm figures have 24 runs a day: they hold a p50 over a day and a p95 over a
week. Percentiles interpolate linearly between the closest ranks.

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

### 2. On Grafana Cloud's free plan, from the same places

The free plan includes 100,000 API test executions a month (one per place
per minute of run) and 500 virtual-user hours of k6 tests.

- **New connections, Synthetic Monitoring.** A scripted check cannot read
  local files or an environment, so make one file with the settings inside:

  ```sh
  API_KEY=<your key> node embed.mjs BASE_URL=https://<your endpoint> WARM=0 SCENARIOS=endpoints > check.endpoints.js
  ```

  Paste it into a new scripted check, choose the five places and a
  15-minute frequency; make a second one with `SCENARIOS=wallet`. Two checks
  from five places every 15 minutes is about 29,000 executions a month.
  The file holds your key: keep it out of anything you share.
- **Warm connections, Grafana Cloud k6.**

  ```sh
  k6 cloud login
  k6 cloud run -e BASE_URL=https://<your endpoint> -e API_KEY=<your key> cloud.js
  ```

  It runs once in each of the five zones. Schedule the test hourly in
  Grafana Cloud; each run costs the 1 virtual-user hour minimum, so hourly
  is about 730 a month and every two hours fits in the free 500.

  **Two runners.** The test asks every id of the endpoints' kinds: with 8
  to 10 ids a kind and five places, its two draws of a kind cover the whole
  kind, whatever the seed. Its wallet scenario asks for 5 of the 8 wallet
  rows, as every wallet check run does, so the two always share at least
  2 rows. `RUNNER` changes which ids a run draws, not that overlap. The two
  checks share no id (see "The ids it asks for"), so they need no spacing
  between them. The API caches some answers for up to 5 minutes, so a
  check run that asks an id within 5 minutes after the test asked it reads
  the test's cached answer and comes out low, and the other way round. The
  same goes for any other run against the same API, one from your machine
  included. Keep them apart:

  - *Where the checks run.* Synthetic Monitoring gives each check its own
    phase on each probe: a probe runs a check for the first time within 2
    minutes of taking it up, then every 15 minutes. That phase moves, on
    that probe alone, whenever its agent restarts or the check is edited.
    Read the phases from the checks' `latency_run_start_ms` (stored as
    `probe_latency_run_start_ms` in Synthetic Monitoring's series), one
    value per probe and run; with two checks and five probes there are ten.
  - *The spacing.* A run of either kind sends for at most 50 s, and the
    cache keeps an answer for 5 minutes after that, so about 6 minutes
    must separate the start of the test's run (its own
    `latency_run_start_ms`) from every check run before it, and every check
    run after it from the start of the test's run. Grafana Cloud starts the
    test's run some time after its scheduled minute, once its load
    generators are up: read that delay from a few runs and schedule the test
    that much earlier. With all ten check runs inside the minute at :03,
    :18, :33 and :48, the test's run must start between about :10 and :12.
  - *When it fits.* The two 6-minute gaps leave about 3 minutes of each
    15-minute period, less the variation of the test's start-up delay, for
    every check run on every probe. To bring the runs back together, edit
    both checks at once (any saved change will do): each probe starts both
    again within 2 minutes of the edit, so make it 8 to 9 minutes before
    the test's run starts, or move the test into the middle of the new gap.
    Check the spacing after every edit and every time a probe's run times
    shift.
  - *When it does not fit.* Until the checks are realigned, the check runs
    inside the test's window, and the test's runs inside theirs, read low.
    Pause the hourly test until the spacing holds again (the warm figures
    miss those hours), or keep it and leave those runs out when you read
    the figures, finding them by `latency_run_start_ms`. The snapshot in
    this repository counts every run it reads and does not leave them out.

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
| `RUNNER` | empty; `cloud-k6` in `cloud.js` | Added to the slot seed, so two runners draw differently. It does not keep runs apart: two runs close in time can still ask the same ids, and the hourly test asks every id of the endpoints' kinds. Schedule runners apart instead (section 2, "Two runners") |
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

Every hour, the `latency snapshot` workflow runs `snapshot/publish.sh`: it
reads the last 7 days of our Synthetic Monitoring runs (`TARGET=demeter`)
from the hosted Prometheus with a read-only token, and the k6 test's
completed runs of the same 7 days from the Grafana Cloud k6 API (`k6` in
`snapshot/config.json`: the stack, the load test, and the place each load
zone stands for). It computes the figures above and commits them to the
`data` branch as `data/latency/latest.json` and
`data/latency/YYYY/MM/DD/HH.json`. `snapshot/schema.v1.json` describes the
file.

From the k6 test the snapshot takes the warm requests and the warm wallet
sequence only: new connections are the checks' to measure, so a request
the test sent on a new connection is counted in neither. k6 keeps a run's
aggregates, not its samples, so the snapshot asks each run for the mean
(k6's `histogram_avg`), grouped by every tag. Each group then holds one request, because each zone
runs one pass, and the row's percentiles are taken over those, as over the
checks' runs. A run counts at its creation time. Runs that k6 refused or
that have not finished are left out. Without the `K6_READ_TOKEN` secret,
or when reading the k6 test fails (an error answer, a timeout, a refused
query), the warm rows stay empty and the file's `not_read` says why; the
Synthetic Monitoring figures still publish.

Synthetic Monitoring stamps every series of a run with the run's time, and
writes them again every 2 minutes, restamped, until the next run. Each run
records its start time in `latency_run_start_ms`, a value no other run
has: the snapshot counts a run at each time where that value changes, and
takes the samples stamped then as the run's. Failures that repeat the same
value each count, however the check's schedule shifts. It also reads the
two check periods before the week (`frequency_s` in
`snapshot/config.json`), so a run that began before the week is not counted
from a later rewrite.

## Versions

`check.js` states its `VERSION`. When a change to the script, the requests
or the table reaches `main`, the `latency tag` workflow tags it
`latency-v<VERSION>` unless that tag exists, so bump `VERSION` with any
change that changes a figure. Every request carries its script tag and
table version. In the snapshot, each row's figures come from the runs of
one script and one table, those of its newest run, and the row names both:
runs of an earlier version drop out of the figure rather than mix in.
