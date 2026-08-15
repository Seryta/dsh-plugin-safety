import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = readFileSync(join(ROOT, 'client.js'), 'utf8')

function makeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    className: '',
    attrs: {},
    listeners: {},
    children: [],
    textContent: '',
    removed: false,
    appendChild(child) { this.children.push(child); child.parent = this },
    setAttribute(key, value) { this.attrs[key] = String(value) },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) },
    click() { for (const fn of this.listeners.click ?? []) fn({}) },
    remove() { this.removed = true },
  }
}

function textOf(node) {
  if (node.textContent !== '') return node.textContent
  return (node.children ?? []).map(textOf).join('')
}

function findClass(node, className) {
  if (node.className === className) return node
  for (const child of node.children ?? []) {
    const hit = findClass(child, className)
    if (hit) return hit
  }
  return undefined
}

function runClient(notice) {
  const head = makeElement('head')
  const body = makeElement('body')
  const document = {
    head,
    body,
    createElement: (tag) => makeElement(tag),
  }
  const posted = []
  const requests = []
  const sandbox = {
    console,
    document,
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), method: init.method ?? 'GET' })
      if (init.method === 'POST') posted.push(String(url))
      return { json: async () => ({ notice }) }
    },
  }
  const window = { document, __ModuleLoader__: { load(spec) { spec.factory(() => {}).apply({}) } } }
  sandbox.window = window
  vm.createContext(sandbox)
  vm.runInContext(CLIENT, sandbox, { filename: 'client.js' })
  return { document, body, posted, requests }
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

test('有 fixStartedAt 时渲染持久告警，× 关闭发送 POST', async () => {
  const notice = {
    at: 1,
    actions: [{ id: 'bad', name: 'bad', reason: 'r', autoDisabled: true, profile: '/tmp/p' }],
    fixStartedAt: 2,
    fixActionIds: ['bad'],
  }
  const { body, posted, requests } = runClient(notice)
  await settle()
  const pop = findClass(body, 'dsh-safety-pop')
  assert.ok(pop, '应渲染告警卡片')
  assert.match(textOf(pop), /bad（已自动禁用）/)
  assert.match(textOf(pop), /修复会话已自动创建/)
  assert.doesNotMatch(textOf(pop), /自动创建失败/)
  assert.deepEqual(requests, [{ url: '/plugins/dsh-plugin-safety/notice', method: 'GET' }])
  const x = findClass(pop, 'dsh-safety-x')
  x.click()
  assert.equal(pop.removed, true, '× 后弹窗应移除')
  assert.deepEqual(posted, ['/plugins/dsh-plugin-safety/notice'])
})

test('无 fixStartedAt 时如实显示修复会话创建失败', async () => {
  const notice = {
    at: 1,
    actions: [{ id: 'bad', name: 'bad', reason: 'r', autoDisabled: true, profile: '/tmp/p' }],
  }
  const { body } = runClient(notice)
  await settle()
  const pop = findClass(body, 'dsh-safety-pop')
  assert.ok(pop)
  assert.match(textOf(pop), /修复会话自动创建失败/)
  assert.doesNotMatch(textOf(pop), /修复会话已自动创建（工作区/)
})

test('需人工处理的 action 显示对应标注，同一份告警每次加载都渲染', async () => {
  const notice = {
    at: 1,
    actions: [{ id: 'manual', name: 'manual', reason: 'r', autoDisabled: false, profile: '/tmp/p' }],
    fixStartedAt: 2,
    fixActionIds: ['manual'],
  }
  const first = runClient(notice)
  const second = runClient(notice)
  await settle()
  const pop1 = findClass(first.body, 'dsh-safety-pop')
  const pop2 = findClass(second.body, 'dsh-safety-pop')
  assert.ok(pop1 && pop2, '未叉掉的同一告警在每次页面加载都应重现')
  assert.match(textOf(pop1), /manual（需人工处理）/)
})

test('无告警时不渲染弹窗', async () => {
  const { body } = runClient(null)
  await settle()
  assert.equal(findClass(body, 'dsh-safety-pop'), undefined)
  assert.deepEqual(body.children, [])
})
