// A stub of the Grafana Cloud k6 API answering the recorded answers of
// fixtures/k6-answers.json, for the snapshot's tests and the image's.
import http from 'node:http'
import { readFileSync } from 'node:fs'

export const K6 = JSON.parse(readFileSync(new URL('./fixtures/k6-answers.json', import.meta.url), 'utf8'))
export const AGGREGATE = /^\/cloud\/v5\/test_runs\((\d+)\)\/query_aggregate_k6\(metric='([a-z_]+)',query='([^']*)',start=([0-9T:Z-]+),end=([0-9T:Z-]+)\)$/

// A stub of the k6 API answering from the fixture; `answer` may override a
// path with a body, with a number for an HTTP error, with [status, body]
// for an error with a body, or with 'drop' to close the connection unanswered.
// `listen` is the address it listens on, `host` the one its links name: a
// container reaches it through the host's gateway, not 127.0.0.1.
export async function k6Stub(run, answer = () => null, { listen = '127.0.0.1', host = listen } = {}) {
  const asked = []
  // Taken once after listen: a request still in flight when a failed read
  // closes the stub must not ask the closed server for its address.
  let base
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stub')
    asked.push({ url: req.url, auth: req.headers.authorization, stack: req.headers['x-stack-id'] })
    let body = answer(url, base)
    const agg = AGGREGATE.exec(url.pathname)
    if (body === 'drop') return req.socket.destroy()
    // Reusing a socket after an error answer stalls fetch here for about half a second.
    if (typeof body === 'number' || Array.isArray(body)) res.setHeader('connection', 'close')
    if (typeof body === 'number') {
      res.statusCode = body
      return res.end()
    }
    if (Array.isArray(body)) {
      res.statusCode = body[0]
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify(body[1]))
    }
    if (body) {
      // as given
    } else if (url.pathname === '/cloud/v6/load_tests/1483514/test_runs') {
      const page = K6.pages[Number(url.searchParams.get('$skip') || 0) / 2]
      body = page && { ...page, '@nextLink': base + page['@nextLink'] }
    } else if (agg) {
      body = { status: 'success', data: { resultType: 'vector', result: K6.aggregates[agg[1]]?.[agg[2]] ?? [] } }
    }
    res.statusCode = body ? 200 : 404
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(body || { error: 'not found' }))
  })
  await new Promise((ok) => server.listen(0, listen, ok))
  base = `http://${host}:${server.address().port}`
  try {
    return await run(base, asked)
  } finally {
    await new Promise((ok) => server.close(ok))
  }
}
