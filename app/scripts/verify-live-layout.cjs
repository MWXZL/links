// 真身布局几何验收：连到已在运行的 release exe（CDP），量真实的 computed style、
// 真实的 `getBoundingClientRect`、真实的 `elementFromPoint` 命中。
//
// **为什么必须是真身而不是 happy-dom**：这里每一条判据都要浏览器真的排过版——
// `flex-direction` 的 computed 值、同一行字段的 top/left、按钮 26×26 三点命中谁、
// 窗口拖到 900×460 之后弹窗有没有溢出。happy-dom 不做布局，`getBoundingClientRect`
// 全返回 0，这些断言在进程内测试台里会变成恒真式。所以它跑不进 `verify:all`
// （CI 里没有真身），只由 `verify:scripts` 保证语法不烂。
//
// 用法（先用 acceptance-harness.cjs --keep 把真身拉起来）：
//   node scripts/verify-live-layout.cjs [--port 9241]
//
// 它原名 `verify-331-fixes.cjs`，装着 3.3.1 那四处修复的 11 项验证。拆掉了两半：
//   - bug1「流式中打字点只在占位气泡内」→ 已由 `src/ui/chat-dom.test.ts` 押住
//     （`draws the typing dots inside the placeholder bubble and only there`，
//     数点数与祖先节点，不需要布局）。
//   - bug3「语言规则首尾各钉一次」→ 已由 `intelligence.rs` 的
//     `language_tail_repeats_the_rule_for_every_mode` 与装配顺序那条测试押住
//     （`starts_with(language_directive)` + `ends_with(language_tail)`）。
// 这两半原本需要一个慢速 mock 模型来撑出流式窗口、并录下真实 system 提示；搬走之后
// 那台 mock 服务器整个不再需要，脚本也不再依赖 `http`。留下的是**没有更便宜的家**的
// 那一半：布局几何与命中测试。
const fs = require("fs");
const path = require("path");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const port = Number(arg("port", "9241"));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
};

let socket;
let nextId = 1;
const pending = new Map();
function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(`eval failed: ${JSON.stringify(result.exceptionDetails)}`);
  return result.result.value;
}
async function waitFor(expression, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(`!!(${expression})`)) return;
    await delay(200);
  }
  throw new Error(`timeout waiting for ${label}`);
}

(async () => {
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!target) throw new Error(`CDP ${port} 上没有页面目标；请先用 acceptance-harness 拉起真身`);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  socket.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
    else waiter.resolve(msg.result);
  });

  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "sidebar");
  const version = await evaluate("document.title");
  check("真身已连上（窗口标题）", typeof version === "string" && version.length > 0, version);

  // ---- 图标按钮整块可点（26x26 全域，不只中心一点）----
  const hit = await evaluate(`(() => {
    // 按钮挂在 .char-item 上，不在 [data-char] 里：[data-char] 就是那颗 .char-pick 按钮，
    // 置顶/编辑是它的兄弟节点（在 .char-acts 中）。
    const row = document.querySelector('#char-list .char-item');
    row.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
    const probe = (sel) => {
      const b = row.querySelector(sel);
      if (!b) return {missing: sel};
      const r = b.getBoundingClientRect();
      const pts = [[r.left + r.width/2, r.top + r.height/2], [r.left + 2, r.top + 2], [r.right - 2, r.bottom - 2]];
      return {
        size: [Math.round(r.width), Math.round(r.height)],
        resolved: pts.map(([x, y]) => {
          const el = document.elementFromPoint(x, y);
          const btn = el && el.closest ? el.closest('button') : null;
          return {tag: el ? el.tagName : null, isTheButton: btn === b};
        }),
      };
    };
    return {pin: probe('[data-pin-char]'), edit: probe('[data-edit-char]')};
  })()`);
  const allHit = ["pin", "edit"].every((k) => hit[k].resolved?.every((p) => p.isTheButton));
  check("图标按钮整块可点：置顶/编辑三点（中心 + 两角）都命中按钮本身", allHit, hit);

  // ---- 弹窗：字段横排 + 跟随窗口收缩 ----
  await evaluate("document.querySelector('#new-group').click()");
  await waitFor("!document.querySelector('#group-overlay').classList.contains('hidden')", "group dialog");
  const dialog = await evaluate(`(() => {
    const modal = document.querySelector('#group-overlay .modal');
    const mr = modal.getBoundingClientRect();
    const rows = [...document.querySelectorAll('#group-overlay .field-row')].map((r) => getComputedStyle(r).flexDirection);
    const save = document.querySelector('#group-save').getBoundingClientRect();
    // 同一行的字段是 .field-grow / .field-narrow 这样的裸 div，不是嵌套 .field。
    // 逐行量：同一行内 top 相同（横排）、left 互不相同（并排而不是叠在一起）。
    const fields = [...document.querySelectorAll('#group-overlay .field-row')].map((r) =>
      [...r.children].map((f) => {
        const b = f.getBoundingClientRect();
        return [Math.round(b.left), Math.round(b.top), Math.round(b.width)];
      }),
    );
    return {
      rowDirections: rows,
      modalStyle: {minWidth: getComputedStyle(modal).minWidth, maxHeight: getComputedStyle(modal).maxHeight, overflowY: getComputedStyle(modal).overflowY},
      insideViewport: mr.left >= -1 && mr.top >= -1 && mr.right <= innerWidth + 1 && mr.bottom <= innerHeight + 1,
      saveVisible: save.bottom <= innerHeight + 1 && save.width > 0,
      fields,
      viewport: [innerWidth, innerHeight],
    };
  })()`);
  check("字段行横排：computed flex-direction 是 row", dialog.rowDirections.length > 0 && dialog.rowDirections.every((d) => d === "row"), dialog.rowDirections);
  check("弹窗完整落在窗口内且保存键可见", dialog.insideViewport && dialog.saveVisible, {
    insideViewport: dialog.insideViewport,
    saveVisible: dialog.saveVisible,
    viewport: dialog.viewport,
  });
  const sideBySide =
    dialog.fields.length >= 2 &&
    dialog.fields.every(
      (row) =>
        row.length >= 2 &&
        new Set(row.map((f) => f[0])).size === row.length &&
        new Set(row.map((f) => f[1])).size === 1 &&
        row.every((f) => f[2] > 0),
    );
  check("同一行的字段真的并排：同 top、left 互不相同", sideBySide, dialog.fields);
  check("弹窗有 min-width:0 + max-height + 内部滚动", dialog.modalStyle.minWidth === "0px" && dialog.modalStyle.maxHeight !== "none" && dialog.modalStyle.overflowY !== "visible", dialog.modalStyle);

  // 缩小视口模拟拖小窗口，弹窗必须跟着收缩、保存键仍在窗口内。
  await send("Emulation.setDeviceMetricsOverride", { width: 900, height: 460, deviceScaleFactor: 1, mobile: false });
  await delay(300);
  const small = await evaluate(`(() => {
    const modal = document.querySelector('#group-overlay .modal').getBoundingClientRect();
    const save = document.querySelector('#group-save').getBoundingClientRect();
    return {modalBottom: Math.round(modal.bottom), saveBottom: Math.round(save.bottom), viewportH: innerHeight};
  })()`);
  check("视口缩到 900x460 后弹窗与保存键仍不越界", small.modalBottom <= small.viewportH + 1 && small.saveBottom <= small.viewportH + 1, small);
  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate("document.querySelector('#group-cancel').click()");

  fs.writeFileSync(path.join(__dirname, "..", "src-tauri", "target", "verify-live-layout.json"), JSON.stringify({ results }, null, 2));
  socket.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} 项失败` : `\nVERIFY_LIVE_LAYOUT_OK ${results.length} 项全过`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error("FAILED:", error.message);
  process.exit(1);
});
