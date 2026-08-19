// v2.0 条件项「外部 embedding 接口成功重建索引」的真身验证。
// 连到已在运行的 release exe（CDP），在真实二进制上跑通整条外部 embedding 路径：
// 配接口 → 导入资料 → 在设置页「资料向量」里选接口并重建索引 → 检索 → 切回本地。
//
// 用法（Key 只从环境变量读，不落盘、不入库、不打印）：
//   node scripts/acceptance-harness.cjs --dir <隔离目录> --phase full --keep   # 先拉起真身
//   FLOW_EMBED_KEY=... node scripts/verify-embedding-reindex.cjs --port 9241 [--model BAAI/bge-m3]
//
// 为什么用跨语言查询：本地回退向量是字符 n-gram，中文资料 + 英文查询的字符交集为空，
// 余弦恒为 0（低于 `retrieve_hybrid` 里本地路径的 0.03 阈值，一条都不返回）。同一个查询
// 在外部 embedding 下能命中，才证明稠密向量真的被算出来、写进去、并且用在了检索上——
// 只看「重建了 N 块」是不够的：向量算错位了也会报同一个 N。
//
// 针位置刻意跨过 `texts.chunks(64)` 的批次边界（第 5/63/64/65/100 块）：如果分批取回的
// 向量与块的对应关系错位，跨批的针就检索不到自己，而总数 N 依然正确。
const fs = require("fs");
const path = require("path");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const port = Number(arg("port", "9241"));
const MODEL = arg("model", "BAAI/bge-m3");
const CHAT_URL = arg("url", "https://api.siliconflow.cn/v1/chat/completions");
const KEY = process.env.FLOW_EMBED_KEY || "";
const PROVIDER_ID = "verify-embed-sf";

if (!KEY) throw new Error("需要环境变量 FLOW_EMBED_KEY");

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  const d = detail === undefined ? "" : `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${d}`);
};

// ---- 语料 ----
// chunk_text(text, 800, 120)：窗口 800 字、步长 800-120=680，所以第 i 块覆盖
// [680i, 680i+800)。针放在每块内偏移 130 处（> 120 的重叠长度），这样它只落在第 i 块里，
// 不会同时出现在第 i-1 块的重叠尾部——否则「命中第几块」就无从判断。
const STRIDE = 680;
const NEEDLE_OFFSET = 130;
const FILLER = [
  "上午先把昨天没回的邮件清一遍，抄送名单按部门重排，附件统一改成规范文件名。",
  "打印机在走廊尽头那间，卡纸的时候要把后盖打开，从里往外顺着纸路慢慢抽出来。",
  "会议室的投影线只有一根，用之前要去前台登记，散会记得把线插回原来的插座里。",
  "洗碗池下面的滤网每周清一次，油渣攒多了水就下得慢，洗洁精放在柜门左边格子。",
  "阳台那几盆花两天浇一次，土面按下去发干才浇透，别让托盘里长期积着水不管。",
  "垃圾分类的桶在楼道拐角，纸箱要拆平捆好，玻璃瓶单独放在最外侧那个桶里面。",
  "空调滤网换季前拆下来冲干净，晾透再装回去，遥控器电池放在抽屉第二层里面。",
  "快递到了先看单号后两位，签收之后把面单撕掉再丢，纸箱留几个装冬天的衣服。",
];
const NEEDLES = [
  {
    at: 5,
    text: "深海热液喷口周围的管状蠕虫靠体内共生的硫氧化细菌获取能量，完全不依赖阳光。",
    query: "How do tube worms near hydrothermal vents obtain energy without any sunlight?",
    label: "热液喷口管状蠕虫",
  },
  {
    at: 63,
    text: "蜂鸟在夜间会进入蛰伏状态，把体温降到接近环境温度，以此大幅节省能量消耗。",
    query: "Why do hummingbirds drop their body temperature at night to save energy?",
    label: "蜂鸟夜间蛰伏",
  },
  {
    at: 64,
    text: "玄武岩风化的过程会吸收大气里的二氧化碳，在地质尺度上是一个长期的碳汇。",
    query: "How does weathering of basalt rock remove carbon dioxide from the atmosphere?",
    label: "玄武岩风化碳汇",
  },
  {
    at: 65,
    text: "灯塔水母能把已经成熟的个体逆转回水螅体阶段，理论上因此没有固定的寿命上限。",
    query: "Which jellyfish can revert to its polyp stage and has no fixed lifespan?",
    label: "灯塔水母逆生长",
  },
  {
    at: 100,
    text: "巴洛克时期的键盘平均律调音让每个调都能演奏，代价是每个调都带一点固定偏差。",
    query: "What keyboard tuning let Baroque players use every key at the cost of slight detuning?",
    label: "巴洛克平均律调音",
  },
];
const TOTAL_BLOCKS = 110;

function buildCorpus() {
  const needleAt = new Map(NEEDLES.map((n) => [n.at, n.text]));
  const blocks = [];
  for (let i = 0; i < TOTAL_BLOCKS; i += 1) {
    // 填充全用不含拉丁字符与数字的中文：语料里只要出现英文，"英文查询在本地路径恒 0 命中"
    // 这个对照就失效了（本地 n-gram 立刻有东西可匹配）。
    let block = "";
    let k = 0;
    while (block.length < NEEDLE_OFFSET) block += FILLER[(i + k++) % FILLER.length];
    block = block.slice(0, NEEDLE_OFFSET) + (needleAt.get(i) ?? "");
    while (block.length < STRIDE) block += FILLER[(i + k++) % FILLER.length];
    blocks.push(block.slice(0, STRIDE));
  }
  return blocks.join("");
}

// ---- CDP ----
let socket;
let nextId = 1;
let pending = new Map();
function raw(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function connect() {
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!target) throw new Error(`CDP ${port} 上没有页面目标；请先用 acceptance-harness --keep 拉起真身`);
  pending = new Map();
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  socket.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    const w = pending.get(msg.id);
    if (!w) return;
    pending.delete(msg.id);
    if (msg.error) w.reject(new Error(JSON.stringify(msg.error)));
    else w.resolve(msg.result);
  });
}
async function evaluate(expression) {
  const r = await raw("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`eval failed: ${JSON.stringify(r.exceptionDetails)}`);
  return r.result.value;
}
const inv = (cmd, args) =>
  evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args ?? {})})`);
async function waitFor(expr, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      if (await evaluate(`!!(${expr})`)) return;
    } catch (e) {
      lastError = e.message; // 重载期间执行上下文会短暂消失
    }
    await delay(250);
  }
  throw new Error(`timeout waiting for ${label} ${lastError}`);
}

let dataDir = "";
const readChunks = () => JSON.parse(fs.readFileSync(path.join(dataDir, "knowledge_chunks.json"), "utf8"));
// 每次重建索引都要重新装一次记录器：applyRagConfig 的 toast 3.2 秒后自动移除，
// 事后再去 DOM 里捞很可能已经空了。
const armToastRecorder = () =>
  evaluate(`(() => {
    window.__toasts = [];
    if (!window.__toastObs) {
      window.__toastObs = new MutationObserver((muts) => {
        for (const m of muts) for (const n of m.addedNodes) if (n.textContent) window.__toasts.push(n.textContent);
      });
      window.__toastObs.observe(document.querySelector('#toast-root'), { childList: true });
    }
    return true;
  })()`);
const toasts = () => evaluate(`window.__toasts || []`);

async function retrieve(charId, query) {
  return inv("debug_retrieval", { characterId: charId, query, limit: 5 });
}

(async () => {
  await connect();
  await waitFor("document.querySelectorAll('[data-char]').length >= 1", "sidebar", 60000);

  const loc = await inv("data_location");
  dataDir = loc.dir;
  check("真身已连上，数据目录是便携隔离副本（不碰已安装的那份）", loc.portable === true, loc.dir);

  const startCfg = await inv("get_rag_config");
  check(
    "起点是内置本地向量（未配置外部 embedding）",
    !startCfg.embedding_provider_id && !startCfg.embedding_model,
    startCfg,
  );

  // ---- 1. 配一个真实的 SiliconFlow 接口 ----
  // api_key 留空 + clear_api_key=false 表示「保留原 Key」，所以已有接口的 Key 不受影响。
  const existing = await inv("list_providers");
  const payload = existing
    .map((p) => ({
      id: p.id,
      name: p.name,
      api_url: p.api_url,
      default_model: p.default_model,
      enabled: p.enabled,
      api_key: "",
      clear_api_key: false,
    }))
    .filter((p) => p.id !== PROVIDER_ID);
  payload.push({
    id: PROVIDER_ID,
    name: "验收-SiliconFlow",
    api_url: CHAT_URL,
    default_model: MODEL,
    enabled: true,
    api_key: KEY,
    clear_api_key: false,
  });
  await inv("save_providers", { providers: payload });
  const afterSave = await inv("list_providers");
  const mine = afterSave.find((p) => p.id === PROVIDER_ID);
  check("接口已保存，视图层不回显 Key", !!mine && !JSON.stringify(mine).includes(KEY), {
    id: mine?.id,
    has_api_key: mine?.has_api_key,
    api_url: mine?.api_url,
  });
  // 比「只看 ai_providers.json」更强的判据：整个数据目录里都不该出现明文 Key
  // （Key 只以混淆形式落在 secrets.dat）。
  const leaked = fs
    .readdirSync(dataDir)
    .filter((f) => fs.statSync(path.join(dataDir, f)).isFile())
    .filter((f) => fs.readFileSync(path.join(dataDir, f), "latin1").includes(KEY));
  check("数据目录里任何文件都没有明文 Key（Key 只走 secrets 层）", leaked.length === 0, leaked);

  // 前端的接口列表是启动时读进内存的，重载一次让「资料向量」下拉框真的从盘上重新长出这一项，
  // 而不是我手塞一个 <option> 进去。
  await evaluate(`location.reload()`);
  await delay(1500);
  await connect();
  await waitFor("document.querySelectorAll('[data-char]').length >= 1", "reload", 60000);
  await armToastRecorder();

  // ---- 2. 打开真实设置页的「通用」标签 ----
  await evaluate(`document.querySelector('#open-settings').click()`);
  await waitFor(`!document.querySelector('#settings-overlay').classList.contains('hidden')`, "settings open");
  await evaluate(`document.querySelector('#settings-general-tab').click()`);
  const options = await evaluate(
    `[...document.querySelectorAll('#rag-provider option')].map(o => o.value + '|' + o.textContent)`,
  );
  check(
    "「资料向量」下拉框里真的出现了这个接口",
    options.some((o) => o.startsWith(`${PROVIDER_ID}|`)),
    options,
  );

  // ---- 3. 导入语料 ----
  const chars = await inv("list_characters");
  const charId = chars[0].id;
  const before = new Set((await inv("list_knowledge_documents", { characterId: charId })).map((d) => d.id));
  const corpus = buildCorpus();
  const docs = await inv("import_knowledge_document", {
    characterId: charId,
    name: "embedding-verify.txt",
    sourceType: "txt",
    content: corpus,
  });
  const doc = docs.find((d) => !before.has(d.id));
  check("导入返回了一个新资料文档", !!doc, { name: doc?.name, chunk_count: doc?.chunk_count });
  const mineChunks = readChunks().filter((c) => c.document_id === doc.id);
  check(
    `导入 ${corpus.length} 字的纯中文资料 → ${mineChunks.length} 个资料块（需 > 64 才能跨批次）`,
    mineChunks.length > 64 && mineChunks.length === doc.chunk_count,
    { chunks: mineChunks.length, chunk_count: doc.chunk_count },
  );
  const placement = NEEDLES.map((n) => {
    const hits = mineChunks.filter((c) => c.text.includes(n.text));
    return { label: n.label, expected: n.at, ordinals: hits.map((c) => c.ordinal) };
  });
  check(
    "每根针都唯一落在预期块号上（第 63/64/65 块跨 chunks(64) 边界）",
    placement.every((p) => p.ordinals.length === 1 && p.ordinals[0] === p.expected),
    placement,
  );
  check(
    "导入时还是本地 n-gram：dense 为空、vector_source 为空、稀疏向量已建",
    mineChunks.every(
      (c) => (c.dense ?? []).length === 0 && !c.vector_source && Object.keys(c.vector ?? {}).length > 0,
    ),
  );

  // ---- 4. 对照组：本地向量下跨语言查询一条都命中不了 ----
  const baseline = [];
  for (const n of NEEDLES) baseline.push({ label: n.label, hits: (await retrieve(charId, n.query)).length });
  check(
    "对照组：本地 n-gram 下 5 个英文查询全部 0 命中（与中文语料无字符交集）",
    baseline.every((b) => b.hits === 0),
    baseline,
  );

  // ---- 5. 在真实设置页里选接口 + 填模型 + 点「应用并重建索引」----
  await evaluate(`(() => {
    const sel = document.querySelector('#rag-provider');
    sel.value = ${JSON.stringify(PROVIDER_ID)};
    sel.dispatchEvent(new Event('change', {bubbles: true}));
    const m = document.querySelector('#rag-model');
    m.value = ${JSON.stringify(MODEL)};
    m.dispatchEvent(new Event('input', {bubbles: true}));
  })()`);
  const picked = await evaluate(
    `({p: document.querySelector('#rag-provider').value, m: document.querySelector('#rag-model').value})`,
  );
  check("下拉框与模型输入框已按真实控件填好", picked.p === PROVIDER_ID && picked.m === MODEL, picked);

  await armToastRecorder();
  await evaluate(`document.querySelector('#rag-apply').click()`);
  const busy = await evaluate(
    `(() => {const b = document.querySelector('#rag-apply'); return {disabled: b.disabled, text: b.textContent}})()`,
  );
  check("按钮立刻进入重建中状态（禁用 + 文案变更）", busy.disabled === true && busy.text.includes("正在重建索引"), busy);
  await waitFor(`!document.querySelector('#rag-apply').disabled`, "reindex finished", 300000);
  const applyToasts = await toasts();
  const applyToast = applyToasts.join(" | ");
  const reported = /已启用外部 embedding，重建 (\d+) 个资料块的索引/.exec(applyToast);
  check("Toast 报告已启用外部 embedding 并给出重建块数", !!reported, applyToast);

  // ---- 6. 落盘检查 ----
  const all = readChunks();
  const rebuilt = all.filter((c) => c.document_id === doc.id);
  const dims = [...new Set(rebuilt.map((c) => (c.dense ?? []).length))];
  const sources = [...new Set(rebuilt.map((c) => c.vector_source))];
  check(
    `重建块数与全库块数一致（toast ${reported ? reported[1] : "?"} / 全库 ${all.length}）`,
    !!reported && Number(reported[1]) === all.length,
    { toast: reported?.[1], onDisk: all.length, thisDoc: rebuilt.length },
  );
  check(
    `全部 ${rebuilt.length} 块都写入了稠密向量且维度一致`,
    dims.length === 1 && dims[0] > 0,
    { dims, count: rebuilt.length },
  );
  check("vector_source 标成「接口 id:模型」", sources.length === 1 && sources[0] === `${PROVIDER_ID}:${MODEL}`, sources);
  check(
    "本地 n-gram 稀疏向量仍然保留（外部接口失败时可回退）",
    rebuilt.every((c) => Object.keys(c.vector ?? {}).length > 0),
  );

  // ---- 7. 真检索：英文查询必须命中自己那根针 ----
  const semantic = [];
  for (const n of NEEDLES) {
    const hits = await retrieve(charId, n.query);
    const top = hits[0];
    semantic.push({
      label: n.label,
      block: n.at,
      hits: hits.length,
      topOrdinal: top ? rebuilt.find((c) => c.id === top.chunk_id)?.ordinal ?? null : null,
      topHitsNeedle: !!top && top.text.includes(n.text),
      topScore: top ? +top.score.toFixed(4) : null,
    });
  }
  check(
    "5 个英文查询各自命中自己那根针（含跨 chunks(64) 边界的三根，错位会立刻暴露）",
    semantic.every((s) => s.topHitsNeedle),
    semantic,
  );
  check(
    "命中分数都高于稠密路径阈值 0.15",
    semantic.every((s) => (s.topScore ?? 0) > 0.15),
    semantic.map((s) => `${s.label} ${s.topScore}`),
  );

  // ---- 8. 切回内置本地 ----
  await armToastRecorder();
  await evaluate(`(() => {
    const sel = document.querySelector('#rag-provider');
    sel.value = '';
    sel.dispatchEvent(new Event('change', {bubbles: true}));
    const m = document.querySelector('#rag-model');
    m.value = '';
    m.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#rag-apply').click();
  })()`);
  await waitFor(`!document.querySelector('#rag-apply').disabled`, "switch back", 120000);
  const backToast = (await toasts()).join(" | ");
  check("Toast 报告已切回本地向量", /已切回本地向量/.test(backToast), backToast);
  const cleared = readChunks().filter((c) => c.document_id === doc.id);
  check(
    "切回本地后 dense 与 vector_source 都被清空，稀疏向量仍在",
    cleared.every(
      (c) => (c.dense ?? []).length === 0 && !c.vector_source && Object.keys(c.vector ?? {}).length > 0,
    ),
  );
  const after = [];
  for (const n of NEEDLES) after.push({ label: n.label, hits: (await retrieve(charId, n.query)).length });
  check(
    "切回本地后英文查询又回到 0 命中——第 7 步靠的确实是外部向量",
    after.every((a) => a.hits === 0),
    after,
  );

  fs.writeFileSync(
    path.join(__dirname, "..", "src-tauri", "target", "verify-embedding-reindex.json"),
    JSON.stringify(
      { model: MODEL, chunks: rebuilt.length, dims, sources, placement, baseline, semantic, after, results },
      null,
      2,
    ),
  );
  socket.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} 项失败` : `\nEMBEDDING_REINDEX_OK ${results.length} 项全过`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error("FAILED:", error.message);
  process.exit(1);
});
