import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { inject, name } from '../index.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INDEX = join(ROOT, 'index.js')

test('host 导出形状', () => {
  assert.equal(name, 'dsh-plugin-safety')
  assert.deepEqual(inject, ['webServer'])
})

function setupCase({ notice, withDsh = true }) {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-safety-host-'))
  const dshHome = join(tmp, 'dsh-home')
  const home = join(tmp, 'home')
  const noticeDir = join(dshHome, 'storages', 'plugin-safety')
  const callsFile = join(tmp, 'calls.log')
  mkdirSync(noticeDir, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(noticeDir, 'notice.json'), JSON.stringify(notice))
  writeFileSync(callsFile, '')
  let bin = ''
  if (withDsh) {
    bin = join(tmp, 'bin')
    mkdirSync(bin)
    const dsh = join(bin, 'dsh')
    writeFileSync(dsh, `#!/bin/sh\nprintf 'call\\n' >> "$CALLS"\nexit 0\n`)
    chmodSync(dsh, 0o755)
  }
  return { tmp, dshHome, home, callsFile, bin }
}

function runDriver({ tmp, dshHome, home, callsFile, bin, methods }) {
  const driver = join(tmp, 'driver.mjs')
  writeFileSync(driver, `
import { apply } from ${JSON.stringify(INDEX)}
const route = {}
let label
const ctx = {
  webServer: { register(r) { Object.assign(route, r); return () => {} } },
  effect(fn, name) { label = name; return fn() },
}
apply(ctx)
function call(method, path = '/plugins/dsh-plugin-safety/notice') {
  let status = 0
  let body = ''
  const req = { method, url: path }
  const res = {
    writeHead(s) { status = s },
    end(chunk) { body = typeof chunk === 'string' ? chunk : JSON.stringify(chunk) },
  }
  route.handler(req, res)
  return { status, body: JSON.parse(body) }
}
const out = { label, kind: route.kind, path: route.path, results: [] }
for (const [method, path] of ${JSON.stringify(methods)}) {
  out.results.push(call(method, path))
}
console.log(JSON.stringify(out))
`)
  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    HOME: home,
    CALLS: callsFile,
    PATH: bin ? `${bin}:${process.env.PATH}` : '/usr/bin:/bin',
  }
  const result = spawnSync(process.execPath, [driver], { encoding: 'utf8', env })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const calls = readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean)
  return { out: JSON.parse(result.stdout), calls }
}

test('GET 返回告警前，直接写入的 notice 也会补建修复会话且不重复', () => {
  const c = setupCase({
    notice: {
      at: 1786799999000,
      actions: [{
        id: 'test-bad-plugin',
        name: 'test-bad-plugin',
        reason: 'e2e 测试告警',
        autoDisabled: true,
        profile: '/tmp/profile',
      }],
    },
  })
  try {
    const { out, calls } = runDriver({
      ...c,
      methods: [
        ['GET', '/plugins/dsh-plugin-safety/notice'],
        ['GET', '/plugins/dsh-plugin-safety/notice'],
        ['POST', '/plugins/dsh-plugin-safety/notice'],
        ['GET', '/plugins/dsh-plugin-safety/notice'],
      ],
    })
    assert.equal(out.kind, 'exact')
    assert.equal(out.path, '/plugins/dsh-plugin-safety/notice')
    assert.equal(out.label, 'dsh-plugin-safety: notice route')
    const [first, second, post, after] = out.results
    assert.equal(first.status, 200)
    assert.equal(typeof first.body.notice.fixStartedAt, 'number')
    assert.deepEqual(first.body.notice.fixActionIds, ['test-bad-plugin'])
    assert.equal(first.body.notice.fixWorkspace, join(c.dshHome, 'plugin-maintenance'))
    assert.equal(second.status, 200)
    assert.deepEqual(calls, ['call'], '第一次 GET 应只启动一个修复会话，第二次不应重复')
    assert.equal(post.status, 200)
    assert.deepEqual(post.body, { ok: true })
    assert.equal(after.status, 200)
    assert.equal(after.body.notice, null)
    const cleared = JSON.parse(readFileSync(join(c.dshHome, 'storages', 'plugin-safety', 'notice.json'), 'utf8'))
    assert.deepEqual(cleared, { at: 0, actions: [] })
  } finally {
    rmSync(c.tmp, { recursive: true, force: true })
  }
})

test('已有修复覆盖时不重复启动，未知路径返回 404', () => {
  const c = setupCase({
    notice: {
      at: 1786799999000,
      actions: [{ id: 'covered', name: 'covered', reason: 'r', autoDisabled: true, profile: '/tmp/p' }],
      fixStartedAt: 1786799999001,
      fixActionIds: ['covered'],
    },
  })
  try {
    const { out, calls } = runDriver({
      ...c,
      methods: [
        ['GET', '/plugins/dsh-plugin-safety/notice'],
        ['GET', '/plugins/dsh-plugin-safety/other'],
      ],
    })
    const [notice, other] = out.results
    assert.equal(notice.status, 200)
    assert.equal(notice.body.notice.fixActionIds[0], 'covered')
    assert.deepEqual(calls, [], '已覆盖时不得再启动修复会话')
    assert.equal(other.status, 404)
    assert.deepEqual(other.body, { error: 'not-found' })
  } finally {
    rmSync(c.tmp, { recursive: true, force: true })
  }
})

test('修复会话启动失败时如实返回无 fixStartedAt 的告警', () => {
  const c = setupCase({
    notice: {
      at: 1786799999000,
      actions: [{ id: 'unfixable', name: 'unfixable', reason: 'r', autoDisabled: true, profile: '/tmp/p' }],
    },
    withDsh: false,
  })
  try {
    const { out, calls } = runDriver({
      ...c,
      methods: [['GET', '/plugins/dsh-plugin-safety/notice']],
    })
    const [notice] = out.results
    assert.equal(notice.status, 200)
    assert.equal(notice.body.notice.fixStartedAt, undefined)
    assert.equal(notice.body.notice.fixActionIds, undefined)
    assert.deepEqual(calls, [])
  } finally {
    rmSync(c.tmp, { recursive: true, force: true })
  }
})
