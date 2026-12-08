# performance-checks

Open, reproducible performance checks for Demeter's APIs. Each check is a
folder: the script that measures, the data it measures with, the method in
its README, and the job that publishes its figures. Anyone can read how a
published figure was made and rerun it.

| Check | Measures | Figures |
|---|---|---|
| [`latency/`](latency/README.md) | How long the Blockfrost-compatible Cardano API answers, per endpoint and for a wallet's refresh, on new and warm connections, from five places | `data/latency/` on the `data` branch |

Published figures live on the `data` branch, under `data/<check>/`, so that
`main` holds only reviewed changes to the methods.

## Working on it

Node 22 and [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/):

```sh
npm ci
npm test    # every check's tests; set K6 to the k6 binary if it is not on PATH
```

Licensed under the Apache License 2.0 ([LICENSE](LICENSE)).
