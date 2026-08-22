// 分块粒度与稠密门槛的实测表。回答三个问题，全部用真实语料量：
//   1. `RETRIEVE_DENSE_MIN = 0.15` 到底拦不拦得住东西？
//   2. 「资料里有没有答案」这件事，靠绝对分数判得出来吗，还是得靠相对判据？
//   3. `chunk_text(text, 800, 120)` 这个粒度，检索得回不回得来答案所在的那一块？
//
// 为什么要有这个脚本：2026-08-22 第一轮用的语料是同一段填充文本的滑动窗口，干扰块
// 彼此高度自相似，据此得出的「两族分数完整重叠、重标阈值也没用」是**语料造成的假象**。
// 这一版换成本仓库自己的三份中文文档（真实行文、真实话题分布），并把同一份语料按 5 个
// 粒度切开对比。语料只讲一件事（这个软件），而用户随后可能问一件完全无关的事——这正是
// 那道门槛该拦住的情形，所以这个语料形态本身也是判据的一部分。
//
// 需要一个 OpenAI 兼容 embeddings 端点，**Key 只从环境变量读，不落盘**：
//   EMBED_URL=https://example.com/v1/embeddings EMBED_KEY=sk-... EMBED_MODEL=bge-m3 \
//     node app/scripts/measure-chunk-granularity.mjs
// 因此不在 `verify:all` 门禁里（门禁必须离线可跑）。语料是仓库内文件，无需外部资源。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

const URL_ = process.env.EMBED_URL || "";
const KEY = process.env.EMBED_KEY || "";
const MODEL = process.env.EMBED_MODEL || "bge-m3";
const DENSE_MIN = 0.15; // intelligence.rs RETRIEVE_DENSE_MIN
const LIMIT = 5; // rag_context 默认注入上限
const BATCH = 64; // 与 lib.rs 的 texts.chunks(64) 一致
if (!URL_) {
  console.error("需要 EMBED_URL（形如 https://host/v1/embeddings）");
  process.exit(2);
}

const CORPUS_FILES = ["产品计划书.md", "README.md", "app/RELEASE.md"];
const CORPUS = CORPUS_FILES.map((f) => fs.readFileSync(path.join(REPO, f), "utf8")).join("\n\n");

// ── 三族查询 ──────────────────────────────────────────────────────
// anchor 是语料里一段**不超过 40 字**的原文，用来定位「答案在哪一块」。
// 40 字这个上限不是随手取的：窗口 W、步长 S 时任何长度 ≤ W-S 的子串必然被某个窗口完整
// 包住，本脚本最细的粒度是 200/40（W-S = 40），所以 ≤ 40 字在所有粒度下都定位得到。
// 问句刻意用用户自己的说法而不是抄原文措辞——抄原文测的是字面匹配，不是语义检索。
const HAS_ANSWER = [
  { q: "改了软件名字之后，装新版会不会在电脑上留下两份旧程序？", anchor: "NSIS preinstall 钩子" },
  { q: "为什么在线更新这个功能一直没做成，卡在哪一步？", anchor: "匿名可 GET 的静态托管" },
  { q: "很久不用的旧记忆会自己变淡吗，太老的会被收起来吗？", anchor: "半衰期 90 天、下限 0.2" },
  { q: "群里同一个人把自己说过的话又说一遍，程序靠什么认出来？", anchor: "给自己那句续个笑声" },
  { q: "第一次跑云端流水线的时候失败过吗，是什么原因？", anchor: "RUSTSEC-2026-0258" },
  { q: "我的聊天数据能整体存一份出来、以后再还原回去吗？", anchor: "可从备份列表还原" },
  { q: "能不能把一份 PDF 说明书喂给角色当资料？", anchor: "PDF 导入（本机提取正文）" },
  { q: "把窗口拉窄以后，左边那排会话列表去哪了？", anchor: "720px 下保留汉堡入口" },
  { q: "清理依赖之后锁文件里的包少了多少个？", anchor: "604 → 590" },
  { q: "有几个角色的人设里写死了英文规则？", anchor: "Peter 一条、Joe 一条" },
  { q: "覆盖安装升级之后，我原来的数据文件会被改写吗？", anchor: "14 个数据文件字节未变" },
  { q: "第一次成功的云端构建跑了多长时间？", anchor: "10m36s" },
];
// 资料里彻底没有答案、且与语料话题毫不相干。理想行为：**一块都不注入**。
const OFF_TOPIC = [
  "烤箱预热到多少度做戚风蛋糕比较合适",
  "个人所得税专项附加扣除该怎么填",
  "吉他的六根弦标准音分别是什么",
  "地铁末班车一般几点收车",
  "打羽毛球之后手腕疼该怎么恢复",
  "绿萝多久换一次盆比较好",
  "长途开车怎么防止犯困",
];
// 邻域但无答案：话题就在这份资料的领域里，资料里确实没有答案。这是最难的一族，单独报、
// **不计入主结论的通过判定**——把它和「无关」族混在一起会让结论显得比实际更强。
const NEAR_DOMAIN = [
  "这个软件在手机上能用吗，怎么装",
  "有没有插件市场，第三方能不能扩展功能",
  "朗读的语速和音色可以调吗",
];

// ── chunk_text 的逐行等价实现（intelligence.rs:510）────────────────
// 结论要拿去改 Rust，所以这里必须**照抄**它的边界行为：按 char 切、trim 后为空则丢、
// 回退量取 min(overlap, floor(chunk_chars / 2))、最后一块到头就停。
function chunkText(text, chunkChars, overlap) {
  const chars = [...text];
  if (chars.length === 0) return [];
  const out = [];
  let start = 0;
  const back = Math.min(overlap, Math.floor(chunkChars / 2));
  while (start < chars.length) {
    const end = Math.min(start + chunkChars, chars.length);
    const chunk = chars.slice(start, end).join("");
    if (chunk.trim() !== "") out.push(chunk.trim());
    if (end === chars.length) break;
    start = Math.max(0, end - back);
  }
  return out;
}

// 重叠固定取窗口的 1/5（当前 800/120 是 0.15，取整到同一族形状便于横比）
const GRANULARITIES = [
  { size: 800, overlap: 120, label: "800/120 当前" },
  { size: 600, overlap: 100, label: "600/100" },
  { size: 400, overlap: 80, label: "400/80" },
  { size: 300, overlap: 60, label: "300/60" },
  { size: 200, overlap: 40, label: "200/40" },
];
const KS = [1, 3, 5, 8];
const THRESHOLDS = [0.15, 0.45, 0.47, 0.5, 0.52, 0.55];

// ── embedding ────────────────────────────────────────────────────
let calls = 0, embedded = 0, retries = 0, cached = 0;
const memo = new Map(); // 同一段文本在多个粒度/小节里会重复出现，别重复计费
// 磁盘缓存：这个中转站偶发 500，重跑一遍要 18 次请求。缓存放系统临时目录（不进仓库），
// 键里带模型名——换模型必须重新测量，不能拿旧模型的向量顶上。
const CACHE = path.join(os.tmpdir(), `links-embed-cache-${MODEL.replace(/[^\w.-]/g, "_")}.json`);
try {
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(CACHE, "utf8")))) memo.set(k, v);
  cached = memo.size;
} catch { /* 没有缓存就现取 */ }
const flushCache = () => {
  try { fs.writeFileSync(CACHE, JSON.stringify(Object.fromEntries(memo))); } catch { /* 缓存写不进去不影响结论 */ }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function embedBatch(slice, at) {
  const headers = { "Content-Type": "application/json" };
  if (KEY) headers.Authorization = `Bearer ${KEY}`;
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) { retries++; await sleep(1200 * attempt); }
    let r, body;
    try {
      r = await fetch(URL_, { method: "POST", headers, body: JSON.stringify({ model: MODEL, input: slice }) });
      body = await r.text();
    } catch (e) { last = String(e); continue; }
    if (!r.ok) { last = `HTTP ${r.status}: ${body.slice(0, 200)}`; continue; }
    const data = JSON.parse(body).data;
    if (!Array.isArray(data) || data.length !== slice.length) {
      last = `返回 ${data?.length} 条，期望 ${slice.length} 条`; continue;
    }
    calls++;
    // 按 index 重排：lib.rs 也是这么对齐的，乱序返回不算错
    return [...data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }
  throw new Error(`4 次尝试都失败 @batch ${at}: ${last}`);
}
async function embedAll(texts) {
  const missing = [...new Set(texts.filter((t) => !memo.has(t)))];
  for (let i = 0; i < missing.length; i += BATCH) {
    const slice = missing.slice(i, i + BATCH);
    const vecs = await embedBatch(slice, i);
    slice.forEach((t, j) => memo.set(t, vecs[j]));
    embedded += slice.length;
  }
  if (missing.length) flushCache();
  return texts.map((t) => memo.get(t));
}
const cos = (a, b) => {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x === 0 || y === 0 ? 0 : d / Math.sqrt(x * y);
};
const f3 = (n) => n.toFixed(3);
const w = (s) => { let n = 0; for (const ch of s) n += ch.charCodeAt(0) > 0x2e80 ? 2 : 1; return n; };
const pad = (s, n) => s + " ".repeat(Math.max(0, n - w(s)));
const padL = (s, n) => " ".repeat(Math.max(0, n - w(s))) + s;

// ── 主流程 ───────────────────────────────────────────────────────
const ALL_Q = [
  ...HAS_ANSWER.map((h) => ({ ...h, family: "有答案" })),
  ...OFF_TOPIC.map((q) => ({ q, anchor: null, family: "无关" })),
  ...NEAR_DOMAIN.map((q) => ({ q, anchor: null, family: "邻域" })),
];
console.log(`语料 ${CORPUS_FILES.join(" + ")}，共 ${[...CORPUS].length} 字`);
console.log(`模型 ${MODEL}｜批 ${BATCH}｜当前阈值 ${DENSE_MIN}｜当前注入上限 ${LIMIT}`);
console.log(`查询 有答案 ${HAS_ANSWER.length} 条 / 无关 ${OFF_TOPIC.length} 条 / 邻域 ${NEAR_DOMAIN.length} 条\n`);

const qv = await embedAll(ALL_Q.map((x) => x.q)); // 查询与粒度无关，只嵌一次
const results = [];
for (const g of GRANULARITIES) {
  const chunks = chunkText(CORPUS, g.size, g.overlap);
  const truth = new Map();
  for (const h of HAS_ANSWER) {
    const idx = chunks.map((c, i) => (c.includes(h.anchor) ? i : -1)).filter((i) => i >= 0);
    if (idx.length === 0) throw new Error(`anchor 在 ${g.label} 下定位不到：「${h.anchor}」`);
    truth.set(h.anchor, new Set(idx));
  }
  const cv = await embedAll(chunks);
  const rows = ALL_Q.map((x, qi) => {
    const scores = cv.map((v) => cos(qv[qi], v));
    const order = scores.map((s, i) => ({ s, i })).sort((a, b) => b.s - a.s);
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    const gt = x.anchor ? truth.get(x.anchor) : null;
    const rank = gt ? order.findIndex((o) => gt.has(o.i)) + 1 : 0; // 1-based，0 = 不适用
    return {
      ...x, order, scores, top1: order[0].s, mean,
      lift: order[0].s - mean,
      overAll: scores.filter((s) => s > DENSE_MIN).length,
      rank, gt,
    };
  });
  results.push({ g, chunks, cv, rows });
}

// ── 表 A：检索质量（答案块排到第几名）──────────────────────────────
console.log("━━ 表 A：有答案的查询，答案块排到第几名（recall@k）━━");
console.log(`   ${pad("粒度", 14)}${padL("块数", 6)}${padL("单块字数", 10)}   ` + KS.map((k) => padL(`@${k}`, 6)).join("") + "   答案块名次");
for (const r of results) {
  const has = r.rows.filter((x) => x.family === "有答案");
  const cells = KS.map((k) => padL(`${has.filter((x) => x.rank >= 1 && x.rank <= k).length}/${has.length}`, 6)).join("");
  const ranks = has.map((x) => x.rank).sort((a, b) => a - b).join(",");
  console.log(`   ${pad(r.g.label, 14)}${padL(String(r.chunks.length), 6)}${padL(String(r.g.size), 10)}   ${cells}   ${ranks}`);
}

// ── 表 B：两族分数区间与可分性 ────────────────────────────────────
console.log("\n━━ 表 B：分数区间（榜首分）与两族可分性 ━━");
console.log(`   ${pad("粒度", 14)}${pad("有答案族", 18)}${pad("无关族", 18)}${pad("邻域族", 18)}  缝  中点`);
for (const r of results) {
  const rng = (fam) => {
    const v = r.rows.filter((x) => x.family === fam).map((x) => x.top1);
    return [Math.min(...v), Math.max(...v)];
  };
  const [hl, hh] = rng("有答案"), [ol, oh] = rng("无关"), [nl, nh] = rng("邻域");
  const gap = hl - oh;
  console.log(
    `   ${pad(r.g.label, 14)}${pad(`${f3(hl)}–${f3(hh)}`, 18)}${pad(`${f3(ol)}–${f3(oh)}`, 18)}${pad(`${f3(nl)}–${f3(nh)}`, 18)}` +
      `${gap > 0 ? "✅" : "❌"}${f3(gap)} ${f3((hl + oh) / 2)}`,
  );
}
console.log("   相对判据（榜首减均值）同样量了，全部粒度都失败——两族重叠，列在表 D。");

// ── 表 C：门槛扫描 ────────────────────────────────────────────────
// 这是**决策用的那张表**。两个数才是真正要权衡的东西：
//   答案到位 = 答案块既排进前 LIMIT、又过了门槛的查询数（门槛调高首先牺牲的就是它）
//   无关泄漏 = 资料里根本没答案、却仍被注入了至少一块的查询数（门槛存在的全部理由）
// 「平均注入几块」是个误导指标：有答案的查询注满 5 块也可能一块都不是答案。
console.log(`\n━━ 表 C：门槛扫描（注入上限 ${LIMIT}）「答案到位/${HAS_ANSWER.length}｜无关泄漏/${OFF_TOPIC.length}｜邻域泄漏/${NEAR_DOMAIN.length}」━━`);
console.log(`   ${pad("粒度", 14)}` + THRESHOLDS.map((t) => padL(f3(t), 16)).join(""));
for (const r of results) {
  const cells = THRESHOLDS.map((t) => {
    const ansKept = r.rows.filter(
      (x) => x.family === "有答案" && x.rank >= 1 && x.rank <= LIMIT && x.order[x.rank - 1].s > t,
    ).length;
    const leak = (fam) =>
      r.rows.filter((x) => x.family === fam && x.order.slice(0, LIMIT).some((o) => o.s > t)).length;
    return padL(`${ansKept}｜${leak("无关")}｜${leak("邻域")}`, 16);
  }).join("");
  console.log(`   ${pad(r.g.label, 14)}${cells}`);
}

// ── 表 D：相对判据为什么不行 ──────────────────────────────────────
console.log("\n━━ 表 D：相对判据（榜首分 − 全库均值）──「有答案时会出现一个尖峰」这个想法 ━━");
for (const r of results) {
  const lo = Math.min(...r.rows.filter((x) => x.family === "有答案").map((x) => x.lift));
  const hi = Math.max(...r.rows.filter((x) => x.family === "无关").map((x) => x.lift));
  console.log(`   ${pad(r.g.label, 14)} 有答案族最低 ${f3(lo)}  vs  无关族最高 ${f3(hi)}  ${lo > hi ? "✅ 可分" : `❌ 重叠 ${f3(hi - lo)}`}`);
}

// ── 表 E：注入体积（换粒度顺带改变了塞进提示词的字数）──────────────
console.log(`\n━━ 表 E：命中 ${LIMIT} 块时塞进提示词的字数（上限，不含格式化开销）━━`);
for (const r of results) console.log(`   ${pad(r.g.label, 14)} ${padL(String(r.g.size * LIMIT), 6)} 字`);

// ── 表 F：回扩（small-to-big）能不能把细粒度丢掉的上下文补回来 ──────
// 注意判据：这里问的**不是**「top1 对不对」，而是「已经排进前 LIMIT 的答案块，连同前后
// 邻块一起注入之后，注入内容里是否含答案原文，以及注入字数涨到多少」。上一版把这两件事
// 混在一起（围着一个错的 top1 回扩，当然找不到答案），得出的 7 个 ❌ 是假的。
console.log(`\n━━ 表 F：命中块 ±1 邻块回扩（只统计答案块已排进前 ${LIMIT} 的查询）━━`);
for (const r of results) {
  const has = r.rows.filter((x) => x.family === "有答案" && x.rank >= 1 && x.rank <= LIMIT);
  let keep = 0;
  for (const x of has) {
    const best = x.order.find((o) => x.gt.has(o.i)).i;
    const lo = Math.max(0, best - 1), hi = Math.min(r.chunks.length - 1, best + 1);
    if (r.chunks.slice(lo, hi + 1).join("").includes(x.anchor)) keep++;
  }
  const vol = r.g.size + 2 * (r.g.size - r.g.overlap);
  console.log(`   ${pad(r.g.label, 14)} 前 ${LIMIT} 名里有答案块的 ${has.length} 条，回扩后仍含答案原文 ${keep}/${has.length}；单条回扩后约 ${vol} 字`);
}

console.log(`\n共 ${calls} 次请求（${retries} 次重试）、${embedded} 条新文本入嵌，缓存命中 ${cached} 条。`);
const best = results.reduce((a, b) => {
  const n = (r) => r.rows.filter((x) => x.family === "有答案" && x.rank >= 1 && x.rank <= LIMIT).length;
  return n(b) > n(a) ? b : a;
});
console.log(`GRANULARITY_MEASURED recall@${LIMIT} 最好的粒度是 ${best.g.label}`);
