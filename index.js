/**
 * dsh-plugin-safety host 半部：插件健康告警的读写端点。
 *
 * - GET  /plugins/dsh-plugin-safety/notice  返回当前告警前，先确保每个
 *   告警 action 都已有修复会话（没有则调用 check-profile-plugins.py
 *   --ensure-fix 补启动）。因此“出现不可用插件 ⇒ 自动创建修复会话”
 *   不依赖告警的生产方式，直接写 notice.json 的测试/手动场景同样生效。
 * - POST /plugins/dsh-plugin-safety/notice 用户叉掉弹窗后清除告警
 *
 * 告警文件：~/.dsh/storages/plugin-safety/notice.json
 * 生产方：check-profile-plugins.py（插件预检失败自动禁用后写入）
 * 消费方：本插件的浏览器半部（持久弹窗，叉掉前刷新/重开页面都还在）
 * 仅依赖 Node 内置模块。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-plugin-safety'
export const inject = ['webServer']

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const NOTICE_FILE = join(DSH_HOME, 'storages', 'plugin-safety', 'notice.json')
const BUNDLED_CHECK_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'scripts', 'check-profile-plugins.py')
// 优先使用随包发布的脚本（保证“告警 ⇒ 修复会话”在全新安装下也成立），
// 兼容此前把脚本放在 ~/.dsh/scripts 的部署形态。
const CHECK_SCRIPT = existsSync(BUNDLED_CHECK_SCRIPT)
  ? BUNDLED_CHECK_SCRIPT
  : join(DSH_HOME, 'scripts', 'check-profile-plugins.py')

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

function readNotice() {
  try {
    if (!existsSync(NOTICE_FILE)) return null
    return JSON.parse(readFileSync(NOTICE_FILE, 'utf8'))
  } catch {
    return null
  }
}

function hasFixCoverage(notice) {
  if (!notice || !Array.isArray(notice.actions) || notice.actions.length === 0) return true
  if (!notice.fixStartedAt) return false
  const covered = new Set(Array.isArray(notice.fixActionIds) ? notice.fixActionIds : [])
  return notice.actions.every((act) => act && covered.has(act.id))
}

function ensureFixSessions() {
  if (!existsSync(CHECK_SCRIPT)) return false
  try {
    const result = spawnSync('python3', [CHECK_SCRIPT, '--ensure-fix'], {
      encoding: 'utf8',
      timeout: 30000,
    })
    if (result.status !== 0) {
      console.error('[dsh-plugin-safety] ensure-fix failed:', result.status, (result.stderr || result.stdout || '').trim())
      return false
    }
    return true
  } catch (err) {
    console.error('[dsh-plugin-safety] ensure-fix spawn failed:', err?.message || err)
    return false
  }
}

export function apply(ctx) {
  const handler = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/plugins/dsh-plugin-safety/notice') {
      res.writeHead(404, JSON_HEADERS)
      res.end(JSON.stringify({ error: 'not-found' }))
      return
    }
    if (req.method === 'POST') {
      // 用户已叉掉：清除告警（fixStartedAt/fixActionIds 一并清除，下次告警会重新生成）
      try {
        mkdirSync(dirname(NOTICE_FILE), { recursive: true })
        writeFileSync(NOTICE_FILE, JSON.stringify({ at: 0, actions: [] }))
      } catch {
        res.writeHead(500, JSON_HEADERS)
        res.end(JSON.stringify({ error: 'internal' }))
        return
      }
      res.writeHead(200, JSON_HEADERS)
      res.end(JSON.stringify({ ok: true }))
      return
    }
    let notice = readNotice()
    if (notice !== null && Array.isArray(notice.actions) && notice.actions.length > 0 && !hasFixCoverage(notice)) {
      ensureFixSessions()
      notice = readNotice() ?? notice
    }
    res.writeHead(200, JSON_HEADERS)
    res.end(JSON.stringify({
      notice: notice !== null && Array.isArray(notice.actions) && notice.actions.length > 0 ? notice : null,
    }))
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: '/plugins/dsh-plugin-safety/notice', handler }),
    'dsh-plugin-safety: notice route',
  )
}
