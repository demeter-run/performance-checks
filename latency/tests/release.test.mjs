// latency/snapshot/publish.sh and latency/tag.sh against a throwaway clone
// and a local bare remote.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
// A recorded k6 read: one run's request, at 2026-12-08T12:10:00Z.
const RECORDED = {
  runs: 1,
  samples: [{ labels: { __name__: 'latency_request_ms', location: 'Ohio', scenario: 'endpoints', name: '/txs/{hash}', connection: 'new', status: '200', script: 'latency-v1.0.0', table: 'cardano-mainnet/1', target: 'demeter' }, t: 1796731800, v: 70.2 }],
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'latency-release-'))
  const remote = join(dir, 'remote.git')
  const clone = join(dir, 'clone')
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote])
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', clone])
  cpSync(join(ROOT, 'latency'), join(clone, 'latency'), { recursive: true })
  symlinkSync(join(ROOT, 'node_modules'), join(clone, 'node_modules'))
  git(clone, 'add', 'latency')
  git(clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'init')
  git(clone, 'remote', 'add', 'origin', remote)
  git(clone, 'push', '--quiet', 'origin', 'main')
  const run = (script, ...args) => spawnSync(join(clone, script), args, { cwd: clone, encoding: 'utf8', env: { ...process.env, TMPDIR: dir } })
  const recorded = join(dir, 'k6.json')
  writeFileSync(recorded, JSON.stringify(RECORDED))
  return { dir, remote, clone, git, run, recorded, done: () => rmSync(dir, { recursive: true, force: true }) }
}

test('publish commits the snapshot to the data branch only, once per change', () => {
  const s = sandbox()
  try {
    const first = s.run('latency/snapshot/publish.sh', '--recorded', s.recorded, '--now', '2026-12-08T13:00:00Z')
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /committed the snapshot of 2026-12-08T13:00:00Z to data/)
    const files = s.git(s.remote, 'ls-tree', '-r', '--name-only', 'data').split('\n')
    assert.deepEqual(files.sort(), ['data/latency/2026/12/08/13.json', 'data/latency/latest.json'])
    assert.equal(s.git(s.remote, 'rev-list', '--count', 'main'), '1')

    // In the same hour, under 40 minutes after the last snapshot, the second run takes none.
    const again = s.run('latency/snapshot/publish.sh', '--recorded', s.recorded, '--now', '2026-12-08T13:39:00Z')
    assert.equal(again.status, 0, again.stderr)
    assert.match(again.stdout, /from this hour and under 40 minutes old: no snapshot taken/)
    assert.match(again.stdout, /nothing changed/)
    assert.equal(s.git(s.remote, 'rev-list', '--count', 'data'), '1')

    const next = s.run('latency/snapshot/publish.sh', '--recorded', s.recorded, '--now', '2026-12-08T14:00:00Z')
    assert.equal(next.status, 0, next.stderr)
    assert.equal(s.git(s.remote, 'rev-list', '--count', 'data'), '2')
    assert.match(s.git(s.remote, 'ls-tree', '-r', '--name-only', 'data'), /2026\/12\/08\/14\.json/)
    assert.equal(s.git(s.clone, 'worktree', 'list').split('\n').length, 1, 'a worktree was left behind')
  } finally {
    s.done()
  }
})

test('publish fails without writing when the snapshot cannot be taken', () => {
  const s = sandbox()
  try {
    const r = spawnSync(join(s.clone, 'latency/snapshot/publish.sh'), [], { cwd: s.clone, encoding: 'utf8', env: { ...process.env, TMPDIR: s.dir, K6_READ_TOKEN: '' } })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /K6_READ_TOKEN is not set: .* no snapshot was written/)
    assert.equal(spawnSync('git', ['-C', s.remote, 'rev-parse', '--verify', 'data']).status, 128)
  } finally {
    s.done()
  }
})

test('tag pushes latency-v<VERSION> once', () => {
  const s = sandbox()
  try {
    const first = s.run('latency/tag.sh')
    assert.equal(first.status, 0, first.stderr)
    const [tag] = first.stdout.match(/latency-v\d+\.\d+\.\d+/)
    assert.equal(s.git(s.remote, 'rev-parse', `${tag}^{commit}`), s.git(s.clone, 'rev-parse', 'HEAD'))
    const again = s.run('latency/tag.sh')
    assert.equal(again.status, 0, again.stderr)
    assert.match(again.stdout, new RegExp(`${tag} exists`))
  } finally {
    s.done()
  }
})
