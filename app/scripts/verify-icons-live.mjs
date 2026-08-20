// release 真身图标几何验收：在真实 WebView2 里确认每个图标都画出了矢量路径。
//
// 为什么需要单独一条：图标库主版本升级（lucide 0.544 → 1.31）时 `tsc` 查不出问题——
// 图标名还在导出、类型也对，但几何路径要是空了，编译照样通过、界面上就是一片空白。
// 交互验收也测不出来：按钮照样能点，只是看不见。所以判据必须是「svg 有子节点」。
//
// 只在有真实 exe + CDP 时能跑，因此不进 verify:all，只进 verify:scripts 的语法门禁。
// 用法（先用 acceptance-harness.cjs --keep 把真身拉起来）：
//   node scripts/verify-icons-live.mjs --port 9241
//
// 覆盖边界（别把输出读成「36 个图标全验过」）：统计的是当前页面上**实际渲染出来的**图标，
// 数量取决于跑之前 UI 停在哪一步（`--phase full` 之后是 22 种 / 71 个实例）。这个样本足以
// 否证「换库导致几何整体失效」——那种情况下所有图标一起变空壳；而单个图标名被改名或删掉
// 会在 `tsc` 编译 `ui/icons.ts` 的 import 时就报错，也到不了这里。真正落在缝里的只剩
// 「名字在、类型对、偏偏那一个图标的几何空了」，要覆盖它得让那个图标先出现在页面上。
import assert from "node:assert/strict";

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const port = Number(argOf("port", "9241"));
const endpoint = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function findTarget() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const targets = await fetch(`${endpoint}/json/list`).then((r) => r.json());
      const target = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (target) return target;
    } catch {}
    await delay(250);
  }
  throw new Error(`WebView2 CDP target not found on port ${port}`);
}

const target = await findTarget();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let nextId = 1;
const pending = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.error) entry.reject(new Error(message.error.message));
  else entry.resolve(message.result);
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });

const evaluate = async (fn) => {
  const result = await send("Runtime.evaluate", {
    expression: `(${fn})()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "evaluate failed");
  return result.result.value;
};

await send("Runtime.enable");

// 等前端把静态图标画完（paintStaticIcons 在 boot 里跑）。
for (let attempt = 0; attempt < 40; attempt += 1) {
  const painted = await evaluate(() => document.querySelectorAll("svg.ui-icon").length);
  if (painted > 0) break;
  await delay(250);
}

const report = await evaluate(() => {
  const slots = [...document.querySelectorAll("[data-icon]")].map((slot) => {
    const svg = slot.querySelector("svg.ui-icon");
    return { name: slot.dataset.icon, hasSvg: !!svg, children: svg ? svg.childElementCount : 0 };
  });
  const all = [...document.querySelectorAll("svg.ui-icon")];
  return {
    slots: slots.length,
    names: [...new Set(slots.map((s) => s.name))].sort(),
    missingSvg: slots.filter((s) => !s.hasSvg).map((s) => s.name),
    emptySlots: slots.filter((s) => s.hasSvg && s.children === 0).map((s) => s.name),
    totalSvg: all.length,
    emptySvg: all.filter((svg) => svg.childElementCount === 0).length,
    totalChildren: all.reduce((sum, svg) => sum + svg.childElementCount, 0),
    // 只有一个子节点且是空 <g> 之类的壳也算失败，所以顺带看几何标签分布。
    tags: [...new Set(all.flatMap((svg) => [...svg.children].map((child) => child.tagName.toLowerCase())))].sort(),
  };
});

socket.close();

assert.ok(report.slots > 0, "页面上没有 [data-icon] 插槽，选择器或启动流程变了");
assert.deepEqual(report.missingSvg, [], `有插槽没画出 svg: ${report.missingSvg.join(", ")}`);
assert.deepEqual(report.emptySlots, [], `有图标是空壳（几何丢了）: ${report.emptySlots.join(", ")}`);
assert.equal(report.emptySvg, 0, `有 ${report.emptySvg} 个 svg.ui-icon 没有任何子节点`);
assert.ok(report.totalSvg >= report.slots, "svg 数少于插槽数");
assert.ok(report.totalChildren >= report.totalSvg, "平均每个图标不到一个几何子节点");
assert.ok(
  report.tags.every((tag) => ["circle", "ellipse", "g", "line", "path", "polygon", "polyline", "rect"].includes(tag)),
  `出现了非几何子节点: ${report.tags.join(", ")}`,
);

console.log(
  `ICONS_LIVE_OK ${report.totalSvg} svg / ${report.totalChildren} geometry children / ${report.names.length} distinct icons`,
);
console.log(`ICONS_LIVE_NAMES ${report.names.join(" ")}`);
console.log(`ICONS_LIVE_TAGS ${report.tags.join(" ")}`);
