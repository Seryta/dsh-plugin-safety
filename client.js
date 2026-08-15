/**
 * dsh-plugin-safety 浏览器半部：插件健康告警持久弹窗（零依赖 DOM）。
 *
 * 行为：页面加载后 fetch host 端点；有告警时右上角渲染红色边框卡片，
 * 列出被自动禁用的插件与原因；× 关闭时 POST dismiss 清除告警。未叉掉
 * 时刷新/重开页面弹窗都会重现（状态持久在 host 端文件）。
 */
window.__ModuleLoader__.load({
  id: "dsh-plugin-safety",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    function apply(ctx) {
      var CSS = `
.dsh-safety-pop { position: fixed; top: 16px; right: 16px; z-index: 2000; width: 360px; max-width: calc(100vw - 32px); background: #fff; border: 1px solid #fca5a5; border-left: 4px solid #dc2626; border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,0.18); padding: 12px 14px; font-size: 13px; line-height: 1.6; color: #1f2937; }
.dsh-safety-title { display: flex; align-items: center; justify-content: space-between; font-weight: 600; margin-bottom: 6px; }
.dsh-safety-x { border: none; background: transparent; cursor: pointer; font-size: 16px; color: #9ca3af; padding: 0 4px; line-height: 1; }
.dsh-safety-x:hover { color: #dc2626; }
.dsh-safety-item { padding: 4px 0; border-top: 1px solid #f3f4f6; }
.dsh-safety-item:first-of-type { border-top: none; }
.dsh-safety-name { font-weight: 600; }
.dsh-safety-reason { color: #6b7280; word-break: break-all; }
.dsh-safety-foot { color: #6b7280; margin-top: 6px; }
body[data-ds-dark-theme] .dsh-safety-pop { background: #1f242d; border-color: #7f1d1d; color: #e6e9f0; }
body[data-ds-dark-theme] .dsh-safety-reason, body[data-ds-dark-theme] .dsh-safety-foot { color: #8b93a3; }
body[data-ds-dark-theme] .dsh-safety-item { border-color: #2a2f3a; }
`
      var style = document.createElement("style")
      style.textContent = CSS
      document.head.appendChild(style)

      function dismiss(el) {
        fetch("/plugins/dsh-plugin-safety/notice", { method: "POST" }).catch(function () {})
        el.remove()
      }

      function render(notice) {
        var el = document.createElement("div")
        el.className = "dsh-safety-pop"
        el.setAttribute("role", "alert")
        var title = document.createElement("div")
        title.className = "dsh-safety-title"
        var label = document.createElement("span")
        label.textContent = "⚠ 插件健康告警"
        var x = document.createElement("button")
        x.className = "dsh-safety-x"
        x.type = "button"
        x.textContent = "×"
        x.setAttribute("aria-label", "关闭告警")
        x.addEventListener("click", function () { dismiss(el) })
        title.appendChild(label)
        title.appendChild(x)
        el.appendChild(title)
        for (const act of notice.actions || []) {
          var item = document.createElement("div")
          item.className = "dsh-safety-item"
          var n = document.createElement("div")
          n.className = "dsh-safety-name"
          n.textContent = act.name + (act.autoDisabled ? "（已自动禁用）" : "（需人工处理）")
          var r = document.createElement("div")
          r.className = "dsh-safety-reason"
          r.textContent = act.reason
          item.appendChild(n)
          item.appendChild(r)
          el.appendChild(item)
        }
        var foot = document.createElement("div")
        foot.className = "dsh-safety-foot"
        if (notice.fixStartedAt) {
          foot.textContent = "修复会话已自动创建（工作区 plugin-maintenance）；修复后可重新启用。× 关闭后不再提示。"
        } else {
          foot.textContent = "修复会话自动创建失败，请查看 ~/.dsh/plugin-maintenance/plugin-safety-fix.log；修复后可重新启用。× 关闭后不再提示。"
        }
        el.appendChild(foot)
        document.body.appendChild(el)
      }

      function poll() {
        fetch("/plugins/dsh-plugin-safety/notice")
          .then(function (r) { return r.json() })
          .then(function (data) {
            if (data && data.notice && Array.isArray(data.notice.actions) && data.notice.actions.length > 0) {
              render(data.notice)
            }
          })
          .catch(function () {})
      }

      poll()
    }

    exports.apply = apply;
    exports.inject = [];
    return module.exports;
  }
});
