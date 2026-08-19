// 3.3.1 四处修复的真身验证：连到已在运行的 release exe（CDP），逐条量真实 DOM 与真实系统提示。
// 用法：node scripts/verify-331-fixes.cjs [--port 9241] [--mock-port 40311]
const fs = require("fs");
const path = require("path");
const http = require("http");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const port = Number(arg("port", "9241"));
const mockPort = Number(arg("mock-port", "40311"));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
};

// mock 模型：同进程即可（下面全程用异步 CDP，不阻塞事件循环），但要记下每次请求的 system 提示。
const seenSystems = [];
function startMock() {
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {}
    const system = (body.messages ?? []).find((m) => m.role === "system");
    if (system) seenSystems.push(String(system.content ?? ""));
    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    // 故意慢：留出窗口让 CDP 在流式进行中量打字点。
    for (const part of ["第", "一", "段", "回", "复"]) {
      await delay(700);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  return new Promise((resolve) => server.listen(mockPort, "127.0.0.1", () => resolve(server)));
}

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
  const server = await startMock();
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

  // ---- bug 4a：图标按钮整块可点 ----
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
  check("bug4a 置顶/编辑按钮三点命中（中心 + 两角）", allHit, hit);

  // ---- bug 2 + 4b：弹窗横排字段 + 跟随窗口 ----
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
  check("bug2 字段行横排（flex-direction: row）", dialog.rowDirections.length > 0 && dialog.rowDirections.every((d) => d === "row"), dialog.rowDirections);
  check("bug2 弹窗完整落在窗口内且保存键可见", dialog.insideViewport && dialog.saveVisible, {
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
  check("bug2 同一行的字段并排（同 top、left 互不相同）", sideBySide, dialog.fields);
  check("bug4b 弹窗有 min-width:0 + max-height + 内部滚动", dialog.modalStyle.minWidth === "0px" && dialog.modalStyle.maxHeight !== "none" && dialog.modalStyle.overflowY !== "visible", dialog.modalStyle);

  // 缩小视口模拟拖小窗口，弹窗必须跟着收缩、保存键仍在窗口内。
  await send("Emulation.setDeviceMetricsOverride", { width: 900, height: 460, deviceScaleFactor: 1, mobile: false });
  await delay(300);
  const small = await evaluate(`(() => {
    const modal = document.querySelector('#group-overlay .modal').getBoundingClientRect();
    const save = document.querySelector('#group-save').getBoundingClientRect();
    return {modalBottom: Math.round(modal.bottom), saveBottom: Math.round(save.bottom), viewportH: innerHeight};
  })()`);
  check("bug4b 视口缩到 900x460 后弹窗仍不越界", small.modalBottom <= small.viewportH + 1 && small.saveBottom <= small.viewportH + 1, small);
  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate("document.querySelector('#group-cancel').click()");

  // ---- bug 1：流式时打字点只在占位气泡内 ----
  await evaluate("document.querySelector('#char-list [data-char]').click()");
  await waitFor("!document.querySelector('#send').disabled || true", "character selected");
  await delay(600);
  await evaluate(`(() => {
    const input = document.querySelector('#input');
    input.value = 'SLOW 3.3.1 打字点验证';
    input.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#send').click();
  })()`);
  await waitFor("document.querySelectorAll('#messages .typing-dots').length > 0 || document.querySelectorAll('#messages .typing-row').length > 0", "streaming started");
  const streaming = await evaluate(`(() => {
    const dots = [...document.querySelectorAll('#messages .typing-dots')];
    return {
      typingRows: document.querySelectorAll('#messages .typing-row').length,
      dotsTotal: dots.length,
      dotsInsideBubble: dots.filter((d) => d.closest('[data-bubble-id] .bubble-text')).length,
      assistantRows: document.querySelectorAll('#messages .message-row').length,
    };
  })()`);
  check("bug1 流式中没有独立 typing-row", streaming.typingRows === 0, streaming);
  check("bug1 打字点恰好一处且在占位气泡的 bubble-text 内", streaming.dotsTotal === 1 && streaming.dotsInsideBubble === 1, streaming);
  await waitFor("document.querySelectorAll('#messages .typing-dots').length === 0", "stream finished", 30000);

  // ---- bug 3：语言规则钉在系统提示末尾 ----
  const full = seenSystems.length ? seenSystems[seenSystems.length - 1] : "";
  const tail = full.slice(-160);
  check("bug3 系统提示末尾是语言最终规则", /【语言 · 最终规则】|【Language · final rule】/.test(tail) && /简体中文|English|相同的语言/.test(tail), tail.replace(/\n/g, "\\n"));
  // 开头那条用的是【重要】/【Important】，末尾那条才是【语言 · 最终规则】：
  // 两处措辞不同，所以只能分别断言首尾，不能数同一个标记出现几次。
  const head = full.trimStart().slice(0, 40);
  const headOk = /^【重要】|^【Important】/.test(head);
  const tailOk = /(【语言 · 最终规则】|【Language · final rule】)[^【]*$/.test(full.trimEnd());
  check("bug3 语言规则首尾各钉一次（开头【重要】+ 结尾最终规则）", headOk && tailOk, { head: head.replace(/\n/g, "\\n"), headOk, tailOk });

  fs.writeFileSync(path.join(__dirname, "..", "src-tauri", "target", "verify-331-fixes.json"), JSON.stringify({ results, systemTail: tail }, null, 2));
  server.close();
  socket.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} 项失败` : `\nVERIFY_331_FIXES_OK ${results.length} 项全过`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error("FAILED:", error.message);
  process.exit(1);
});
