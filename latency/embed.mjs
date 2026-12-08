#!/usr/bin/env node
// Prints check.js as one self-contained file, for a runner that cannot read
// local files or take an environment (a Synthetic Monitoring scripted
// check): the table, the request lists and the given settings are inlined.
//
//   node latency/embed.mjs [--table FILE] [NAME=VALUE ...] > check.embedded.js
//
// The key is read from the API_KEY environment variable, never from the
// arguments. Settings given in the runner's environment still win.
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SETTINGS = ['BASE_URL', 'KEY_HEADER', 'WARM', 'SCENARIOS', 'TARGET', 'RUNNER', 'LOCATION', 'TIMEOUT_S', 'RUN_BUDGET_S']
const MARK = 'const EMBEDDED = null'

export function embed({ table, env }) {
  const script = readFileSync(join(HERE, 'check.js'), 'utf8')
  if (script.split(MARK).length !== 2) throw new Error('check.js must hold exactly one line: ' + MARK)
  const requests = JSON.parse(readFileSync(join(HERE, 'requests.json'), 'utf8'))
  return script.replace(MARK, () => 'const EMBEDDED = ' + JSON.stringify({ table, requests, env }))
}

function main(args) {
  let tableFile = join(HERE, 'lookup-table.mainnet.json')
  const env = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--table') {
      tableFile = args[++i]
      continue
    }
    const m = /^([A-Z_]+)=(.*)$/s.exec(args[i])
    if (!m || !SETTINGS.includes(m[1])) throw new Error(`unknown argument ${JSON.stringify(args[i].split('=')[0])}; settings: ${SETTINGS.join(', ')}`)
    env[m[1]] = m[2]
  }
  if (process.env.API_KEY) env.API_KEY = process.env.API_KEY
  const table = JSON.parse(readFileSync(tableFile, 'utf8'))
  process.stdout.write(embed({ table, env }))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`embed: ${e.message}\n`)
    process.exit(2)
  }
}
