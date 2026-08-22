// CDP 驱动层的进程内测试。**这层此前一个字都没被验过**：它只存在于六个「必须有真身
// 才能跑」的脚本里，而那些脚本进不了 CI（要 release exe + CDP 端口），于是 `send` 的 id
// 配对、`evaluate` 的异常取值、`waitFor` 的轮询与超时，全靠人在发布当天肉眼看。
//
// 这里用一个假 socket 把整层跑起来——真 socket 的契约只有三件事（`send` /
// `addEventListener("message")` / `close`），假的照做即可，不需要起 WebSocket 服务器。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSession, makeReporter, parseFlags } from "./cdp.mjs";

/**
 * 假 socket：把发出去的帧记下来，按 `reply` 规则回复。
 * reply(frame) 返回要回给这一帧的对象（不含 id），返回 null 表示这一帧不回复（用来测超时）。
 */
function fakeSocket(reply) {
  const listeners = [];
  const sent = [];
  let closed = false;
  const socket = {
    sent,
    get closed() {
      return closed;
    },
    close: () => {
      closed = true;
    },
    addEventListener: (type, fn) => {
      if (type === "message") listeners.push(fn);
    },
    send: (json) => {
      const frame = JSON.parse(json);
      sent.push(frame);
      const answer = reply(frame, sent.length);
      if (answer === null || answer === undefined) return;
      const deliver = (payload) => listeners.forEach((fn) => fn({ data: JSON.stringify(payload) }));
      // 异步回复，跟真 socket 一样（同步回复会掩盖 pending 表的时序问题）
      Promise.resolve().then(() => deliver({ id: frame.id, ...answer }));
    },
    // 测试直接注入一条服务端消息（用来测「没有 id 的事件通知不许被当成回复」）
    push: (payload) => listeners.forEach((fn) => fn({ data: JSON.stringify(payload) })),
  };
  return socket;
}

const valueReply = (value) => ({ result: { result: { value } } });

describe("CDP 会话：send 的 id 配对", () => {
  it("按 id 把回复交回给对应的那次 send，乱序回复也不会串", async () => {
    const answers = new Map();
    const socket = fakeSocket((frame) => {
      answers.set(frame.id, frame.params.tag);
      return null; // 先都不回，攒齐了手动乱序回
    });
    const s = createSession();
    s.attach(socket);
    const a = s.send("A", { tag: "a" });
    const b = s.send("B", { tag: "b" });
    const c = s.send("C", { tag: "c" });
    const ids = [...answers.keys()];
    expect(new Set(ids).size).toBe(3); // id 必须互不相同
    for (const id of [ids[2], ids[0], ids[1]]) socket.push({ id, result: { got: answers.get(id) } });
    expect(await a).toEqual({ got: "a" });
    expect(await b).toEqual({ got: "b" });
    expect(await c).toEqual({ got: "c" });
  });

  it("CDP 返回 error 时这次 send 被 reject，错误里带上原文", async () => {
    const socket = fakeSocket(() => ({ error: { code: -32000, message: "Cannot find context" } }));
    const s = createSession();
    s.attach(socket);
    await expect(s.send("Runtime.evaluate")).rejects.toThrow("Cannot find context");
  });

  it("没连上就 send 会立刻报错，而不是静默挂住", () => {
    const s = createSession();
    expect(() => s.send("Runtime.evaluate")).toThrow("还没连上");
  });

  it("没有 id 的事件通知不会被当成某次 send 的回复", async () => {
    const socket = fakeSocket(() => null);
    const s = createSession();
    s.attach(socket);
    const p = s.send("Runtime.evaluate");
    socket.push({ method: "Runtime.consoleAPICalled", params: {} }); // 事件，无 id
    let settled = false;
    p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    socket.push({ id: socket.sent[0].id, result: { ok: 1 } });
    expect(await p).toEqual({ ok: 1 });
  });
});

describe("CDP 会话：evaluate", () => {
  it("交出 result.result.value，并且带上 returnByValue / awaitPromise", async () => {
    const socket = fakeSocket(() => valueReply(42));
    const s = createSession();
    s.attach(socket);
    expect(await s.evaluate("1+41")).toBe(42);
    expect(socket.sent[0].method).toBe("Runtime.evaluate");
    expect(socket.sent[0].params).toMatchObject({ expression: "1+41", returnByValue: true, awaitPromise: true });
  });

  it("函数参数被包成 (fn)() 送进页面（verify-icons-live 用的是这种写法）", async () => {
    const socket = fakeSocket(() => valueReply("ok"));
    const s = createSession();
    s.attach(socket);
    await s.evaluate(() => "hi");
    expect(socket.sent[0].params.expression).toMatch(/^\(\(\) => "hi"\)\(\)$/);
  });

  it("页面里抛异常时优先报 exception.description", async () => {
    const socket = fakeSocket(() => ({
      result: { exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: x is not a function" } } },
    }));
    const s = createSession();
    s.attach(socket);
    await expect(s.evaluate("x()")).rejects.toThrow("TypeError: x is not a function");
  });

  it("没有 description 时退到 text，两者都没有时退到整个 JSON（不许丢信息）", async () => {
    const onlyText = createSession();
    onlyText.attach(fakeSocket(() => ({ result: { exceptionDetails: { text: "Uncaught SyntaxError" } } })));
    await expect(onlyText.evaluate("(")).rejects.toThrow("Uncaught SyntaxError");

    const neither = createSession();
    neither.attach(fakeSocket(() => ({ result: { exceptionDetails: { lineNumber: 7 } } })));
    await expect(neither.evaluate("boom")).rejects.toThrow('{"lineNumber":7}');
  });
});

describe("CDP 会话：waitFor", () => {
  it("默认把表达式包成 !!(...)——DOM 节点不会撞上 returnByValue", async () => {
    const socket = fakeSocket(() => valueReply(true));
    const s = createSession();
    s.attach(socket);
    await s.waitFor("document.querySelector('#x')", "元素");
    expect(socket.sent[0].params.expression).toBe("!!(document.querySelector('#x'))");
  });

  it("轮询到真值才返回，前面的假值不算", async () => {
    let n = 0;
    const socket = fakeSocket(() => valueReply(++n >= 3));
    const s = createSession({ pollMs: 1 });
    s.attach(socket);
    await s.waitFor("ready", "就绪");
    expect(socket.sent.length).toBe(3);
  });

  it("{ value: true } 时不包 !!，并且把值交出来（notification 那个调用点要的）", async () => {
    const socket = fakeSocket(() => valueReply(["call-a"]));
    const s = createSession({ pollMs: 1 });
    s.attach(socket);
    const got = await s.waitFor("window.__calls", "调用记录", { value: true });
    expect(got).toEqual(["call-a"]);
    expect(socket.sent[0].params.expression).toBe("window.__calls");
  });

  it("超时会抛，并且错误里带 label", async () => {
    const socket = fakeSocket(() => valueReply(false));
    const s = createSession();
    s.attach(socket);
    await expect(s.waitFor("never", "永不为真", { timeoutMs: 20, pollMs: 3 })).rejects.toThrow("timeout waiting for 永不为真");
  });

  it("默认不吞 evaluate 的异常（页面报错要立刻现形，不该被拖到超时）", async () => {
    const socket = fakeSocket(() => ({ result: { exceptionDetails: { text: "boom" } } }));
    const s = createSession();
    s.attach(socket);
    await expect(s.waitFor("x", "x", { timeoutMs: 500, pollMs: 3 })).rejects.toThrow("boom");
    expect(socket.sent.length).toBe(1); // 第一次就抛，不再轮询
  });

  it("tolerateErrors 时吞掉异常继续等，超时信息里带上最后一次异常", async () => {
    let n = 0;
    const socket = fakeSocket(() => {
      n += 1;
      if (n < 3) return { result: { exceptionDetails: { text: "Cannot find context with specified id" } } };
      return valueReply(true);
    });
    const s = createSession({ pollMs: 1 });
    s.attach(socket);
    await s.waitFor("ready", "重载后就绪", { tolerateErrors: true });
    expect(n).toBe(3);

    const always = createSession({ pollMs: 1 });
    always.attach(fakeSocket(() => ({ result: { exceptionDetails: { text: "context gone" } } })));
    await expect(always.waitFor("ready", "永远重载中", { timeoutMs: 20, tolerateErrors: true })).rejects.toThrow(
      /timeout waiting for 永远重载中.*context gone/,
    );
  });
});

describe("CDP 会话：重连", () => {
  it("attach 换掉底下的 socket 之后，同一个 evaluate 引用走的是新 socket（重建索引脚本要重启应用）", async () => {
    const first = fakeSocket(() => valueReply("old"));
    const second = fakeSocket(() => valueReply("new"));
    const s = createSession();
    s.attach(first);
    const { evaluate } = s; // 故意先把引用取出来，模拟脚本顶部的解构
    expect(await evaluate("who")).toBe("old");
    s.attach(second);
    expect(await evaluate("who")).toBe("new");
    expect(first.sent.length).toBe(1);
    expect(second.sent.length).toBe(1);
  });

  it("重连后 id 从新的 pending 表走，旧 socket 的迟到回复不会误伤新请求", async () => {
    const first = fakeSocket(() => null);
    const second = fakeSocket(() => null);
    const s = createSession();
    s.attach(first);
    const stale = s.send("A");
    const staleId = first.sent[0].id;
    s.attach(second);
    const fresh = s.send("B");
    first.push({ id: staleId, result: { from: "旧连接" } }); // 迟到的回复
    let staleSettled = false;
    stale.then(() => (staleSettled = true), () => (staleSettled = true));
    await Promise.resolve();
    expect(staleSettled).toBe(false); // 旧请求永远悬着，但不许污染新表
    second.push({ id: second.sent[0].id, result: { from: "新连接" } });
    expect(await fresh).toEqual({ from: "新连接" });
  });

  it("close 关的是当前那个 socket", () => {
    const socket = fakeSocket(() => null);
    const s = createSession();
    s.attach(socket);
    s.close();
    expect(socket.closed).toBe(true);
  });
});

describe("脚本脚手架", () => {
  it("parseFlags 认 --name value，缺省值兜底", () => {
    const arg = parseFlags(["--port", "9241", "--model", "BAAI/bge-m3", "--keep"]);
    expect(arg("port", "9229")).toBe("9241");
    expect(arg("model", "x")).toBe("BAAI/bge-m3");
    expect(arg("missing", "兜底")).toBe("兜底");
    expect(arg("keep", "兜底")).toBe("兜底"); // 末尾的裸开关没有值，退回缺省
  });

  it("makeReporter 记账并按 PASS/FAIL 打印，detail 是对象时序列化", () => {
    const lines = [];
    const { check, results } = makeReporter({ log: (l) => lines.push(l) });
    check("甲", true);
    check("乙", false, { size: [26, 26] });
    check("丙", 1, "文字");
    expect(results).toEqual([
      { name: "甲", ok: true, detail: undefined },
      { name: "乙", ok: false, detail: { size: [26, 26] } },
      { name: "丙", ok: true, detail: "文字" },
    ]);
    expect(lines).toEqual(["PASS  甲", 'FAIL  乙  {"size":[26,26]}', "PASS  丙  文字"]);
  });

  it("finishAndExit：全过打 marker 并退 0，有失败打条数并退 1", () => {
    for (const [ok, code, tail] of [
      [true, 0, "MARKER_OK 1 项全过"],
      [false, 1, "1 项失败"],
    ]) {
      const lines = [];
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
      const { check, finishAndExit } = makeReporter({ log: (l) => lines.push(l) });
      check("某项", ok);
      finishAndExit({ marker: "MARKER_OK" });
      expect(exit).toHaveBeenCalledWith(code);
      expect(lines.at(-1)).toBe(`\n${tail}`);
      exit.mockRestore();
    }
  });

  it("finishAndExit 落盘时把 extra 并进 JSON，且 results 盖不掉", () => {
    const jsonPath = path.join(os.tmpdir(), `cdp-test-${process.pid}.json`);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
    const { check, finishAndExit } = makeReporter({ log: () => {} });
    check("某项", true, "细节");
    finishAndExit({ marker: "M", jsonPath, extra: { dims: [1024], results: "想覆盖 results" } });
    exit.mockRestore();
    const written = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    fs.rmSync(jsonPath);
    expect(written.dims).toEqual([1024]);
    expect(written.results).toEqual([{ name: "某项", ok: true, detail: "细节" }]);
  });
});
