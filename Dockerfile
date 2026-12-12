# The latency snapshot: node latency/snapshot/snapshot.mjs with its arguments,
# which also copies the lookup table into --out. See latency/README.md.
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY latency/ latency/

USER node
ENTRYPOINT ["node", "latency/snapshot/snapshot.mjs"]
