#!/usr/bin/env python3
"""
check-profile-plugins.py — 插件加载预检 + 失败自动禁用 + 告警落盘。

背景：2026-08-14 多次因单个插件 import 失败导致 dsh-web 启动崩溃
（vision-toolkit link 依赖缺失、node-nav 缺 type:module 等）。本脚本在
每次启动前（systemd ExecStartPre）预检所有插件入口；失败时自动把坏插件
禁用（备份原配置）并写告警文件，页面由 dsh-plugin-safety 弹窗提示。

覆盖范围：
  1. profile cordis.patch.yml 里所有未禁用的插件行（含 insert 嵌套）
  2. package.json dsh.profile.bundles 中非官方 bundle 的 cordis.patch.yml 行

用法：
  check-profile-plugins.py [profile 目录]   预检并自动处置（默认 $DSH_HOME/profiles/web）
  check-profile-plugins.py --ensure-fix    仅检查 notice.json 并为未覆盖告警补启动修复会话
零第三方依赖（仅标准库 + node）。
"""
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

DSH_HOME = Path(os.environ.get('DSH_HOME') or Path.home() / '.dsh')
DEFAULT_PROFILE = DSH_HOME / 'profiles/web'
if len(sys.argv) > 1 and sys.argv[1] == '--ensure-fix':
    PROFILE = DEFAULT_PROFILE
else:
    PROFILE = Path(sys.argv[1] if len(sys.argv) > 1 else str(DEFAULT_PROFILE))
NOTICE_FILE = DSH_HOME / 'storages/plugin-safety/notice.json'
FIX_LOCK_FILE = NOTICE_FILE.parent / '.fix-session.lock'


def log(*args):
    print('[check-profile-plugins]', *args, flush=True)


# ---------- 配置解析 ----------
def parse_patch_entries(text):
    """按出现顺序返回 [{id, name, disabled}]（含 insert 嵌套的 id 行）。"""
    entries = []
    cur = None
    for raw in text.splitlines():
        m_id = re.match(r"^\s*-?\s*id:\s*['\"]?([^'\"]+?)['\"]?\s*(?:#.*)?$", raw)
        if m_id:
            if cur is not None and cur['name'] is not None:
                entries.append(cur)
            cur = {'id': m_id.group(1).strip(), 'name': None, 'disabled': False}
            continue
        if cur is None:
            continue
        m_name = re.match(r"^\s*name:\s*['\"]?([^'\"]+?)['\"]?\s*(?:#.*)?$", raw)
        if m_name and cur['name'] is None:
            cur['name'] = m_name.group(1).strip()
            continue
        if re.match(r"^\s*disabled:\s*true(?:\s+#.*)?\s*$", raw):
            cur['disabled'] = True
    if cur is not None and cur['name'] is not None:
        entries.append(cur)
    return entries


def spec_of(name, profile_dir):
    """相对/绝对/~/裸包名统一转 Node import spec；裸包名原样走 node_modules 解析。"""
    if name.startswith('~'):
        return Path(name).expanduser().resolve().as_uri()
    if name.startswith('/'):
        return Path(name).resolve().as_uri()
    if name.startswith('.'):
        return f"file://{profile_dir}/{name}"
    return name


# ---------- import 预检 ----------
def import_ok(name, profile_dir):
    spec = spec_of(name, profile_dir)
    code = ("import(" + json.dumps(spec) + ").then(()=>process.exit(0))"
            ".catch(e=>{console.error(e.message);process.exit(1)})")
    try:
        r = subprocess.run(['node', '--input-type=module', '-e', code],
                           cwd=str(profile_dir), capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        return False, 'import 预检超时(120s)'
    if r.returncode == 0:
        return True, ''
    detail = (r.stderr or r.stdout or '').strip().splitlines()
    return False, detail[-1][:120] if detail else 'import 失败'


# ---------- 自动禁用 ----------
def disable_patch_entry(profile_dir, entry_id, reason):
    patch = profile_dir / 'cordis.patch.yml'
    if not patch.exists():
        return False
    lines = patch.read_text().splitlines()
    out, i, inserted, found = [], 0, False, False
    while i < len(lines):
        line = lines[i]
        out.append(line)
        m = re.match(r"^\s*-?\s*id:\s*['\"]?" + re.escape(entry_id) + r"['\"]?\s*(?:#.*)?$", line)
        if m and not inserted:
            found = True
            j = i + 1
            has_disabled = False
            while j < len(lines) and not re.match(r"^\s*-?\s*id:", lines[j]):
                if re.match(r"^\s*disabled:\s*true", lines[j]):
                    has_disabled = True
                    break
                j += 1
            if has_disabled:
                # 已经是禁用状态（含之前 plugin-safety 写入的带注释行），不重复备份/改写
                return True
            indent = len(line) - len(line.lstrip())
            out.append(' ' * (indent + 2) + f'disabled: true  # 自动禁用(plugin-safety): {reason[:60]}')
            inserted = True
        i += 1
    if not found:
        return False
    shutil.copy2(patch, str(patch) + f'.bak-{int(time.time())}')
    patch.write_text('\n'.join(out) + '\n')
    return True


def disable_bundle(profile_dir, bundle, reason):
    pkg_file = profile_dir / 'package.json'
    if not pkg_file.exists():
        return False
    shutil.copy2(pkg_file, str(pkg_file) + f'.bak-{int(time.time())}')
    data = json.loads(pkg_file.read_text())
    data['dsh']['profile']['bundles'] = [b for b in data['dsh']['profile']['bundles'] if b != bundle]
    data.get('dependencies', {}).pop(bundle, None)
    pkg_file.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    return True


# ---------- 告警落盘 ----------
def notice_actions(data):
    """容错读取 actions：损坏/缺失/类型错误一律按空列表处理。"""
    actions = data.get('actions') or []
    return actions if isinstance(actions, list) else []


def write_notice(actions):
    NOTICE_FILE.parent.mkdir(parents=True, exist_ok=True)
    cur = {'at': 0, 'actions': []}
    if NOTICE_FILE.exists():
        try:
            cur = json.loads(NOTICE_FILE.read_text())
        except Exception:
            pass
    existing = notice_actions(cur)
    cur['actions'] = existing
    for act in actions:
        if not any(x.get('id') == act['id'] for x in existing):
            existing.append(act)
    cur['at'] = int(time.time() * 1000)
    NOTICE_FILE.write_text(json.dumps(cur, ensure_ascii=False, indent=2))


def load_notice_ids():
    try:
        data = json.loads(NOTICE_FILE.read_text()) if NOTICE_FILE.exists() else {}
    except Exception:
        data = {}
    return {x['id'] for x in notice_actions(data) if isinstance(x, dict) and x.get('id')}


# ---------- 自动修复会话 ----------
FIX_WORKSPACE = DSH_HOME / 'plugin-maintenance'


def _launch_fix_session(profile, actions):
    """为同一 profile 的一组未覆盖告警启动一个 headless 修复会话。"""
    FIX_WORKSPACE.mkdir(parents=True, exist_ok=True)
    detail = '\n'.join(
        f"- {a.get('name') or a.get('id')}（{a.get('reason') or '未知原因'}，"
        f"已{'自动禁用' if a.get('autoDisabled') else '需人工处理'}）"
        for a in actions)
    task = (
        'DSH 插件预检失败自动处置（由 plugin-safety 启动；全程不要重启 dsh-web 服务，'
        '不要改动与本插件无关的配置）：\n'
        f'profile: {profile}\n失败插件：\n{detail}\n'
        '任务：诊断根因并修复——先读 profile 的 cordis.patch.yml（坏插件已被加 disabled: true）'
        f'与该插件的安装位置（相对路径在 {DSH_HOME / "plugins"}/，裸包名/bundle 在 profile 的 '
        'node_modules），常见根因：依赖缺失、安装形态错误（link: 不解析依赖）、版本不匹配。'
        '修复后删除该插件的 disabled 行恢复启用（bundle 则恢复 package.json 的 bundles 条目），'
        '并在此会话中报告修复结论与验证结果。若无法修复，报告阻塞原因。'
    )
    log_file = FIX_WORKSPACE / 'plugin-safety-fix.log'
    try:
        with open(log_file, 'ab') as stream:
            subprocess.Popen(
                ['dsh', '--profile', 'headless', task],
                cwd=str(FIX_WORKSPACE),
                stdout=stream,
                stderr=subprocess.STDOUT,
                start_new_session=True)
    except OSError as exc:
        log(f'修复会话启动失败（profile={profile}）：{exc}')
        return False
    return True


def ensure_fix_sessions():
    """保证 notice.json 中每个告警 action 都有修复会话；没有则补启动。

    这是“出现不可用插件告警 ⇒ 自动创建修复会话”的唯一强制入口：
    - 预检脚本检出失败后会调用；
    - dsh-plugin-safety host 在返回告警给页面之前也会调用（覆盖直接写
      notice.json 的测试/手动场景）。
    用文件锁防并发重复启动；按 profile 分组，同一 profile 的未覆盖告警
    合并到同一个 headless 会话。
    """
    if not NOTICE_FILE.exists():
        log('无告警文件，跳过修复会话检查')
        return
    NOTICE_FILE.parent.mkdir(parents=True, exist_ok=True)
    try:
        lock = open(FIX_LOCK_FILE, 'a+')
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
    except OSError as exc:
        log(f'无法获取修复会话锁（{exc}），跳过')
        return
    try:
        try:
            data = json.loads(NOTICE_FILE.read_text())
        except Exception:
            log('告警文件解析失败，无法启动修复会话')
            return
        actions = [a for a in notice_actions(data)
                   if isinstance(a, dict) and a.get('id')]
        if not actions:
            return
        raw_covered = data.get('fixActionIds') or []
        covered = set(raw_covered if isinstance(raw_covered, list) else [])
        pending = [a for a in actions if a['id'] not in covered]
        if not pending:
            if data.get('fixStartedAt') is None and covered:
                # fixActionIds 是成功启动会话后才写入的；补回展示标记即可。
                data['fixStartedAt'] = data.get('at') or int(time.time() * 1000)
                data.setdefault('fixWorkspace', str(FIX_WORKSPACE))
                data.setdefault('fixLogFile', str(FIX_WORKSPACE / 'plugin-safety-fix.log'))
                NOTICE_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2))
                log('所有告警均已有修复会话，已补回 fixStartedAt 标记')
            else:
                log('所有告警均已有修复会话（fixActionIds 覆盖），跳过')
            return

        groups = {}
        for a in pending:
            profile = a.get('profile') or str(PROFILE)
            groups.setdefault(profile, []).append(a)

        started = False
        for profile, group in groups.items():
            if _launch_fix_session(profile, group):
                covered.update(a['id'] for a in group)
                started = True
                log(f'已在工作区 {FIX_WORKSPACE} 启动修复会话（profile={profile}，{len(group)} 项新告警）')
        if not started:
            return

        data['fixStartedAt'] = int(time.time() * 1000)
        data['fixActionIds'] = sorted(covered)
        data['fixWorkspace'] = str(FIX_WORKSPACE)
        data['fixLogFile'] = str(FIX_WORKSPACE / 'plugin-safety-fix.log')
        NOTICE_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    finally:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        finally:
            lock.close()


def start_fix_session(actions=None):
    """兼容入口：确保当前 notice 的每个 action 都有修复会话（见 ensure_fix_sessions）。"""
    ensure_fix_sessions()


# ---------- 主流程 ----------
def main():
    if len(sys.argv) > 1 and sys.argv[1] == '--ensure-fix':
        ensure_fix_sessions()
        return
    log(f'{time.strftime("%F_%T")} profile={PROFILE}')
    patch_file = PROFILE / 'cordis.patch.yml'
    entries = parse_patch_entries(patch_file.read_text()) if patch_file.exists() else []

    # bundles 插件
    bundles = []
    pkg_file = PROFILE / 'package.json'
    if pkg_file.exists():
        data = json.loads(pkg_file.read_text())
        for b in data.get('dsh', {}).get('profile', {}).get('bundles', []):
            if b.startswith('@deepseek-ai/'):
                continue
            bpatch = PROFILE / 'node_modules' / b / 'cordis.patch.yml'
            if not bpatch.exists():
                entries.append({'id': b, 'name': None, 'disabled': False, 'bundle': b, 'no_patch': True})
                continue
            for e in parse_patch_entries(bpatch.read_text()):
                e['bundle'] = b
                entries.append(e)
            bundles.append(b)

    failed = []
    ok = 0
    for e in entries:
        if e.get('no_patch'):
            log(f'  ✗ {e["id"]}: 缺少 cordis.patch.yml (bundle patch)')
            failed.append(e)
            continue
        if e['disabled']:
            log(f'  ⊘ {e["name"]} (已禁用，跳过)')
            continue
        good, detail = import_ok(e['name'], PROFILE)
        tag = ' (bundle)' if e.get('bundle') else ''
        if good:
            log(f'  ✔ {e["name"]}{tag}')
            ok += 1
        else:
            log(f'  ✗ {e["name"]}: {detail}')
            e['reason'] = detail
            failed.append(e)

    actions = []
    already = load_notice_ids()
    for e in failed:
        if e['id'] in already:
            log(f'  ⚠ {e["id"]} 已在告警中（已禁用），跳过')
            continue
        disabled_ok = False
        if e.get('bundle'):
            disabled_ok = disable_bundle(PROFILE, e['bundle'], e.get('reason', 'bundle import 失败'))
            label = f'bundle {e["bundle"]}'
        elif e['name'] is not None:
            disabled_ok = disable_patch_entry(PROFILE, e['id'], e.get('reason', 'import 失败'))
            label = e['id']
        else:
            label = e['id']
        if disabled_ok:
            log(f'  🛑 {label} 加载失败，已自动禁用（备份于 .bak-*）')
        else:
            log(f'  🛑 {label} 加载失败且无法自动禁用，需人工处理')
        actions.append({
            'id': e['id'],
            'name': e['name'] or e['id'],
            'kind': 'bundle' if e.get('bundle') else 'patch',
            'reason': e.get('reason', 'import 失败'),
            'disabledAt': int(time.time() * 1000),
            'autoDisabled': disabled_ok,
            'profile': str(PROFILE),
        })

    if actions:
        write_notice(actions)
        log(f'告警已写入 {NOTICE_FILE}（{len(actions)} 项）')
        # 规则：只要出现不可用插件告警，就必须自动创建修复会话。
        start_fix_session(actions)

    if failed:
        log('结论：有插件无法加载（已尝试自动禁用，页面将弹窗提示）')
        sys.exit(0 if all(a['autoDisabled'] for a in actions) else 1)
    log(f'结论：全部通过（{ok} 个入口）')
    sys.exit(0)


if __name__ == '__main__':
    main()
