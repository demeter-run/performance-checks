// latency/tag.sh against a throwaway clone and a local bare remote.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'latency-release-'))
  const remote = join(dir, 'remote.git')
  const clone = join(dir, 'clone')
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote])
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', clone])
  cpSync(join(ROOT, 'latency'), join(clone, 'latency'), { recursive: true })
  git(clone, 'add', 'latency')
  git(clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'init')
  git(clone, 'remote', 'add', 'origin', remote)
  git(clone, 'push', '--quiet', 'origin', 'main')
  const run = (script, ...args) => spawnSync(join(clone, script), args, { cwd: clone, encoding: 'utf8', env: { ...process.env, TMPDIR: dir } })
  return { dir, remote, clone, git, run, done: () => rmSync(dir, { recursive: true, force: true }) }
}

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
