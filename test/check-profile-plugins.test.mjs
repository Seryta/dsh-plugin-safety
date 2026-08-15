import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'check-profile-plugins.py')

function setup(tmpPrefix) {
  const tmp = mkdtempSync(join(tmpdir(), tmpPrefix))
  const dshHome = join(tmp, 'dsh-home')
  const profile = join(dshHome, 'profiles', 'web')
  const bin = join(tmp, 'bin')
  const callsFile = join(tmp, 'calls.log')
  mkdirSync(profile, { recursive: true })
  mkdirSync(bin)
  writeFileSync(callsFile, '')
  const dsh = join(bin, 'dsh')
  writeFileSync(dsh, `#!/bin/sh\nprintf 'call\\n' >> "$CALLS"\nexit 0\n`)
  chmodSync(dsh, 0o755)
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'profile', dsh: { profile: { bundles: [] } } }))
  return { tmp, dshHome, profile, bin, callsFile }
}

function run(profile, env, args = [profile]) {
  return spawnSync('python3', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function waitForCalls(file, count) {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const calls = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    if (calls.length === count) return calls
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
  const calls = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
  return calls
}

function readNotice(dshHome) {
  return JSON.parse(readFileSync(join(dshHome, 'storages', 'plugin-safety', 'notice.json'), 'utf8'))
}

function readPatch(profile) {
  return readFileSync(join(profile, 'cordis.patch.yml'), 'utf8')
}

test('坏插件自动禁用并启动一次修复会话；新增坏插件只补一次', () => {
  const c = setup('dsh-safety-check-')
  const plugins = join(c.dshHome, 'plugins')
  mkdirSync(join(plugins, 'good'), { recursive: true })
  writeFileSync(join(plugins, 'good', 'index.js'), 'export const name="good"; export const inject=[]; export function apply(){}\n')
  const patch = `- insert:
    - id: good-plugin
      name: '../../plugins/good/index.js'
    - id: bad-plugin
      name: '../../plugins/bad/index.js'
`
  writeFileSync(join(c.profile, 'cordis.patch.yml'), patch)
  const env = { DSH_HOME: c.dshHome, HOME: c.dshHome, CALLS: c.callsFile, PATH: `${c.bin}:${process.env.PATH}` }
  try {
    const first = run(c.profile, env)
    assert.equal(first.status, 0, first.stderr || first.stdout)
    assert.equal(waitForCalls(c.callsFile, 1).length, 1, '首个坏插件应启动一次修复会话')
    const patch1 = readPatch(c.profile)
    assert.match(patch1, /id: bad-plugin\n\s+disabled: true  # 自动禁用\(plugin-safety\):/)
    assert.doesNotMatch(patch1, /id: good-plugin\n\s+disabled: true/)
    assert.ok(readdirSync(c.profile).some((f) => f.startsWith('cordis.patch.yml.bak-')), '自动禁用前应备份 patch')
    const notice1 = readNotice(c.dshHome)
    assert.equal(notice1.actions.length, 1)
    assert.equal(notice1.actions[0].id, 'bad-plugin')
    assert.equal(notice1.actions[0].autoDisabled, true)
    assert.deepEqual(notice1.fixActionIds, ['bad-plugin'])
    assert.equal(typeof notice1.fixStartedAt, 'number')

    const second = run(c.profile, env)
    assert.equal(second.status, 0, second.stderr || second.stdout)
    assert.equal(waitForCalls(c.callsFile, 1).length, 1, '重复预检不得重复启动修复会话')

    writeFileSync(join(c.profile, 'cordis.patch.yml'), patch.replace(
      '- id: bad-plugin',
      `- id: bad-plugin-2\n      name: '../../plugins/bad-2/index.js'\n    - id: bad-plugin`,
    ))
    const third = run(c.profile, env)
    assert.equal(third.status, 0, third.stderr || third.stdout)
    assert.equal(waitForCalls(c.callsFile, 2).length, 2, '新增坏插件应只补启动一次')
    const notice2 = readNotice(c.dshHome)
    assert.deepEqual(notice2.actions.map((a) => a.id), ['bad-plugin', 'bad-plugin-2'])
    assert.deepEqual(notice2.fixActionIds, ['bad-plugin', 'bad-plugin-2'])
    const patch2 = readPatch(c.profile)
    assert.match(patch2, /id: bad-plugin-2\n\s+disabled: true/)
  } finally {
    rmSync(c.tmp, { recursive: true, force: true })
  }
})

test('非官方 bundle 缺 cordis.patch.yml 时移除 bundle 并告警', () => {
  const c = setup('dsh-safety-bundle-')
  const pkgFile = join(c.profile, 'package.json')
  writeFileSync(pkgFile, JSON.stringify({
    name: 'profile',
    dependencies: { 'bad-bundle': '1.0.0' },
    dsh: { profile: { bundles: ['bad-bundle'] } },
  }))
  writeFileSync(join(c.profile, 'cordis.patch.yml'), '- insert: []\n')
  const env = { DSH_HOME: c.dshHome, HOME: c.dshHome, CALLS: c.callsFile, PATH: `${c.bin}:${process.env.PATH}` }
  try {
    const result = run(c.profile, env)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    assert.deepEqual(pkg.dsh.profile.bundles, [])
    assert.equal(pkg.dependencies['bad-bundle'], undefined)
    const notice = readNotice(c.dshHome)
    assert.equal(notice.actions[0].id, 'bad-bundle')
    assert.equal(notice.actions[0].kind, 'bundle')
    assert.equal(notice.actions[0].autoDisabled, true)
    assert.equal(waitForCalls(c.callsFile, 1).length, 1)
  } finally {
    rmSync(c.tmp, { recursive: true, force: true })
  }
})

test('notice.json 的 actions 损坏时预检仍能落盘新告警', () => {
  const c = setup('dsh-safety-corrupt-')
  const noticeDir = join(c.dshHome, 'storages', 'plugin-safety')
  mkdirSync(noticeDir, { recursive: true })
  writeFileSync(join(noticeDir, 'notice.json'), JSON.stringify({ actions: 'corrupt' }))
  writeFileSync(join(c.profile, 'cordis.patch.yml'), `- insert:
    - id: bad-plugin
      name: '../../plugins/bad/index.js'
`)
  const env = { DSH_HOME: c.dshHome, HOME: c.dshHome, CALLS: c.callsFile, PATH: `${c.bin}:${process.env.PATH}` }
  try {
    const result = run(c.profile, env)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const notice = readNotice(c.dshHome)
    assert.ok(Array.isArray(notice.actions))
    assert.equal(notice.actions[0].id, 'bad-plugin')
    assert.equal(waitForCalls(c.callsFile, 1).length, 1)
  } finally {
    rmSync(c.tmp, { recursive: true, force: true })
  }
})

test('id 行尾注释与绝对路径插件名可正确解析', () => {
  const c = setup('dsh-safety-parse-')
  const absPlugin = join(c.tmp, 'abs-plugin.js')
  writeFileSync(absPlugin, 'export const name="abs"; export const inject=[]; export function apply(){}\n')
  writeFileSync(join(c.profile, 'cordis.patch.yml'), `- insert:
    - id: abs-plugin # 行尾注释
      name: '${absPlugin}' # 也是注释
`)
  const env = { DSH_HOME: c.dshHome, HOME: c.dshHome, CALLS: c.callsFile, PATH: `${c.bin}:${process.env.PATH}` }
  try {
    const result = run(c.profile, env)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /✔ .*abs-plugin/)
    assert.equal(waitForCalls(c.callsFile, 0).length, 0, '全部通过时不得启动修复会话')
    assert.equal(existsSync(join(c.dshHome, 'storages', 'plugin-safety', 'notice.json')), false)
  } finally {
    rmSync(c.tmp, { recursive: true, force: true })
  }
})
