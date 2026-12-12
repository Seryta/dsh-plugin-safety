import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const supervisor = fileURLToPath(new URL('../scripts/run-fix-session.sh', import.meta.url))

test('repair uses the same DSH executable as the service and respects its home', t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-supervisor-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pinned = join(home, 'release cli.js')
  const task = join(home, 'task.txt')
  writeFileSync(pinned, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
  writeFileSync(task, 'plain text $HOME')
  writeFileSync(join(home, 'dsh'), '#!/bin/sh\necho wrong-cli\n', { mode: 0o755 })
  const env = { HOME: home, DSH_HOME: join(home, 'state'), DSH_BIN: pinned, PATH: `${home}:${process.env.PATH}` }
  const result = spawnSync('bash', [supervisor, task, 'repair'], { env, timeout: 3000 })
  assert.equal(result.status, 0, String(result.stderr))
  const log = readFileSync(join(env.DSH_HOME, 'plugin-maintenance/plugin-safety-fix.log'), 'utf8')
  assert.match(log, /--profile\nrepair\nplain text \$HOME\n/)
  assert.equal(existsSync(task), false)
})
