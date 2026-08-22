// 真身脚本共用的 CDP 驱动层。
//
// 六个脚本（`live-release-acceptance` / `desktop-smoke` / `verify-live-layout` /
// `verify-vision-image` / `verify-embedding-reindex` / `verify-icons-live`）此前各抄了一份
// `send` / `evaluate` / `waitFor` / `delay`。抄本之间的差别量过：`send` 4 份 3 种、
// `evaluate` 6 份 5 种、`waitFor` 5 份 4 种、`delay` 6 份 2 种——**差别全在措辞、超时数字和
// 错误信息取哪个字段上，没有一处是真需要不同语义的**。这个模块把它们合成一份，语义取各版
// 的并集（谁更稳就用谁的）：
//   - 找目标带重试（`desktop-smoke` 那份有 40 次重试，其余是一发不中就报错；真身刚起来时
//     CDP 端口会有几百毫秒不可达，所以重试是对的）。
//   - `evaluate` 的异常信息取 `exception.description ?? text ?? 整个 JSON`（三份各取其一，
//     description 最可读、JSON 最不丢信息，按这个顺序退化）。
//   - `waitFor` 默认把表达式包成 `!!(...)`（避免 DOM 节点撞上 `returnByValue` 直接报错），
//     需要拿返回值的调用点传 `{ value: true }`。
//   - `tolerateErrors` 是重建索引/重载那两个脚本要的：页面重载期间执行上下文会短暂消失，
//     这时 `Runtime.evaluate` 会抛，但那不是失败，是还没到。
//
// **为什么是 `createSession()` 而不是导出裸函数**：这些脚本里有两个会在应用重启后重连
// （`verify-embedding-reindex` / `verify-vision-image`），它们原来靠模块级 `let socket` 被
// 重新赋值来让所有闭包透明地跟着换。会话对象把这件事保留下来——`connect()` 换掉里面的
// socket，`evaluate` / `send` / `waitFor` 这几个引用不用重新取。
//
// `attach(socket)` 是给测试留的缝：socket 只要有 `send()` / `addEventListener()` /
// `close()`，就能塞一个假的进来。**这也是这层第一次有测试**（`cdp.test.mjs`，跑在 CI 里）
// ——它以前只存在于「必须有真身才能跑」的脚本里，一个字都没被验过。
import fs from "node:fs";

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** `--name value` 形式的命令行取值器（三个脚本此前逐字抄了同一份）。 */
export const parseFlags = (argv = process.argv.slice(2)) => (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

/** PASS/FAIL 记账 + 收尾。三个脚本此前各抄一份，连输出格式都一样。 */
export function makeReporter({ log = console.log } = {}) {
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok: !!ok, detail });
    const d = detail === undefined ? "" : `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
    log(`${ok ? "PASS" : "FAIL"}  ${name}${d}`);
  };
  /**
   * `extra` 是给判据之外的实测数据留的位置（`verify-embedding-reindex` 要把维度、针位置、
   * 三轮检索结果一起落盘）。`results` 放在最后，任何 `extra` 键都盖不掉它。
   */
  const finishAndExit = ({ marker, jsonPath, extra } = {}) => {
    if (jsonPath) fs.writeFileSync(jsonPath, JSON.stringify({ ...extra, results }, null, 2));
    const failed = results.filter((r) => !r.ok).length;
    log(failed ? `\n${failed} 项失败` : `\n${marker ?? "OK"} ${results.length} 项全过`);
    process.exit(failed ? 1 : 0);
  };
  return { check, results, finishAndExit };
}

export function createSession({ timeoutMs: defaultTimeoutMs = 20000, pollMs: defaultPollMs = 200 } = {}) {
  let socket = null;
  let nextId = 1;
  let pending = new Map();

  /** 绑定一个已经打开的 socket-like（`send` / `addEventListener` / `close`）。 */
  function attach(next) {
    socket = next;
    pending = new Map();
    socket.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      const waiter = pending.get(msg.id);
      if (!waiter) return; // 事件通知没有 id，不该当成回复
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
    });
    return session;
  }

  async function connect({ port, retries = 40, retryMs = 250, hint = "请先用 acceptance-harness --keep 拉起真身" } = {}) {
    let target = null;
    for (let attempt = 0; attempt < Math.max(1, retries); attempt++) {
      try {
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
        target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (target) break;
      } catch {
        // 真身刚起来时端口还不通，重试即可
      }
      await delay(retryMs);
    }
    if (!target) throw new Error(`CDP ${port} 上没有页面目标；${hint}`);
    const next = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      next.addEventListener("open", resolve, { once: true });
      next.addEventListener("error", reject, { once: true });
    });
    return attach(next);
  }

  function send(method, params = {}) {
    if (!socket) throw new Error("CDP 会话还没连上：先 await connect() 或 attach()");
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** 表达式可以是字符串，也可以是函数（函数会被包成 `(fn)()` 在页面里跑）。 */
  async function evaluate(expressionOrFn) {
    const expression = typeof expressionOrFn === "function" ? `(${expressionOrFn})()` : expressionOrFn;
    const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    const ex = result.exceptionDetails;
    if (ex) throw new Error(`eval failed: ${ex.exception?.description ?? ex.text ?? JSON.stringify(ex)}`);
    return result.result.value;
  }

  async function waitFor(expression, label, opts = {}) {
    const { timeoutMs = defaultTimeoutMs, pollMs = defaultPollMs, value = false, tolerateErrors = false } = opts;
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      try {
        const got = await evaluate(value ? expression : `!!(${expression})`);
        if (got) return got;
      } catch (e) {
        if (!tolerateErrors) throw e;
        lastError = e.message; // 重载期间执行上下文会短暂消失
      }
      await delay(pollMs);
    }
    throw new Error(`timeout waiting for ${label}${lastError ? ` ${lastError}` : ""}`);
  }

  const session = {
    attach,
    connect,
    send,
    evaluate,
    waitFor,
    close: () => socket?.close(),
    get socket() {
      return socket;
    },
  };
  return session;
}
