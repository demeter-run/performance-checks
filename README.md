# performance-checks

Open, reproducible performance checks for Demeter's APIs. Each check is a
folder: the script that measures, the data it measures with, the method in
its README, and the code that takes its figures. Anyone can read how a
published figure was made and rerun it.

| Check | Measures | Figures |
|---|---|---|
| [`latency/`](latency/README.md) | How long the Blockfrost-compatible Cardano API answers, per endpoint and for a wallet's refresh, on new and warm connections, from five places | [demeter.run/performance](https://demeter.run/performance) |

Demeter takes the figures with this repository's code, in the image built
from it (`ghcr.io/demeter-run/performance-checks`), and publishes them on
[demeter.run/performance](https://demeter.run/performance), which is the
record. This repository holds only reviewed changes to the methods.

## Working on it

Node 22 and [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/):

```sh
npm ci
npm test    # every check's tests; set K6 to the k6 binary if it is not on PATH
```

The image's own test runs when `LATENCY_IMAGE` names a built image:

```sh
docker build -t performance-checks .
LATENCY_IMAGE=performance-checks node --test latency/tests/image.test.mjs
```

Licensed under the Apache License 2.0 ([LICENSE](LICENSE)).
