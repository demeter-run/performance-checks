// The snapshot command as the image runs it, against the stub of the k6 API:
// latest.json, the hour file and the lookup table land in --out. With
// LATENCY_IMAGE naming a built image, the image itself is run too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { k6Stub } from './k6-stub.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const IMAGE = process.env.LATENCY_IMAGE
const NOW = '2026-12-08T13:00:00Z'
const env = { ...process.env, K6_READ_TOKEN: 'k6-token' }

// Runs a command to its end without blocking the stub it reads.
function run(cmd, args) {
  return new Promise((ok, fail) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', fail)
    child.on('close', (status) => ok({ status, stdout, stderr }))
  })
}

function assertOut(out, r) {
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /3 k6 runs read/)
  const latest = JSON.parse(readFileSync(join(out, 'latest.json'), 'utf8'))
  assert.equal(latest.generated, NOW)
  assert.deepEqual(latest.not_read, [])
  assert.ok(latest.rows.some((row) => !row.empty))
  assert.ok(existsSync(join(out, '2026', '12', '08', '13.json')))
  const table = readFileSync(join(out, 'lookup-table.mainnet.json'), 'utf8')
  assert.equal(table, readFileSync(join(ROOT, 'latency', 'lookup-table.mainnet.json'), 'utf8'))
}

test('the snapshot command writes latest.json, the hour file and the lookup table into --out', async () => {
  const out = mkdtempSync(join(tmpdir(), 'latency-image-'))
  try {
    const script = join(ROOT, 'latency', 'snapshot', 'snapshot.mjs')
    const r = await k6Stub((api) => run(process.execPath, [script, '--out', out, '--now', NOW, '--api', api]))
    assertOut(out, r)
    // Within 40 minutes the next run takes no snapshot, and still leaves the table.
    rmSync(join(out, 'lookup-table.mainnet.json'))
    const again = await run(process.execPath, [script, '--out', out, '--now', '2026-12-08T13:30:00Z'])
    assert.equal(again.status, 0, again.stderr)
    assert.match(again.stdout, /no snapshot taken/)
    assert.ok(existsSync(join(out, 'lookup-table.mainnet.json')))
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('the snapshot command refuses an --api that is not a URL', async () => {
  const r = await run(process.execPath, [join(ROOT, 'latency', 'snapshot', 'snapshot.mjs'), '--out', tmpdir(), '--api', 'not a url'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /--api not a url is not a URL/)
})

test('the image runs as a non-root user and writes the snapshot and the table into --out', { skip: !IMAGE && 'LATENCY_IMAGE names no image' }, async () => {
  const user = spawnSync('docker', ['image', 'inspect', '--format', '{{.Config.User}}', IMAGE], { encoding: 'utf8' })
  assert.equal(user.status, 0, user.stderr)
  assert.ok(!['', 'root', '0'].includes(user.stdout.trim()), `the image runs as "${user.stdout.trim()}"`)

  const out = mkdtempSync(join(tmpdir(), 'latency-image-'))
  chmodSync(out, 0o777)
  try {
    // The container reaches the stub through the host's gateway; it writes as
    // this user so the files it leaves can be removed.
    const r = await k6Stub(
      (api) =>
        run('docker', [
          'run', '--rm', '--add-host=host.docker.internal:host-gateway',
          '--user', `${process.getuid()}:${process.getgid()}`,
          '-e', 'K6_READ_TOKEN', '-v', `${out}:/out`, IMAGE,
          '--out', '/out', '--now', NOW, '--api', api,
        ]),
      undefined,
      { listen: '0.0.0.0', host: 'host.docker.internal' },
    )
    assertOut(out, r)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})
