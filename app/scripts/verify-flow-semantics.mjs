// 用真实 embedding 接口复验「智能编排」的语义沉默裁剪参数（README「勿忘」里挂了很久的那条）。
//
// 为什么要单独一个脚本：`plan_natural_flow_ids` 的沉默裁剪只在话题分来自
// 语义 embedding 时启用，而门禁里没有真实 embedding 接口。2026-08-13 那次
// 校准只证明了「词面 n-gram 无区分度」，语义路径的阈值是照着一般 embedding
// 分布拍的，从未在真实模型上量过。
//
// 用法（Key 只从环境变量读，不落盘、不入库）：
//   FLOW_EMBED_KEY=... [FLOW_EMBED_URL=https://api.siliconflow.cn/v1/chat/completions] \
//   [FLOW_EMBED_MODEL=BAAI/bge-m3] node scripts/verify-flow-semantics.mjs
//
// 请求形状与 `ai.rs::fetch_embeddings` 逐字一致（单次 `input` 数组、按 `index` 对齐），
// 余弦与裁剪逻辑与 `intelligence.rs::dense_cosine` / `plan_natural_flow_ids` 同构，
// 语料构造方式与 `lib.rs` 里 `member_texts`（该成员最近 3 条用空格连接）一致。

import fs from "node:fs";
import path from "node:path";

const KEY = process.env.FLOW_EMBED_KEY || "";
const CHAT_URL = process.env.FLOW_EMBED_URL || "https://api.siliconflow.cn/v1/chat/completions";
const MODEL = process.env.FLOW_EMBED_MODEL || "BAAI/bge-m3";

// 两个常量直接从 Rust 源码里读，不在这里抄第二份——否则改了 Rust 忘了改脚本，
// 这个门禁就会拿旧数字给出「通过」。
function rustConst(name) {
  const src = fs.readFileSync(path.join(process.cwd(), "src-tauri/src/intelligence.rs"), "utf8");
  const m = src.match(new RegExp(`const\\s+${name}\\s*:\\s*f32\\s*=\\s*([0-9.]+)\\s*;`));
  if (!m) throw new Error(`intelligence.rs 里找不到 ${name}`);
  return Number(m[1]);
}
const FLOW_SEMANTIC_FLOOR = rustConst("FLOW_SEMANTIC_FLOOR");
const FLOW_RELATIVE_CUT = rustConst("FLOW_RELATIVE_CUT");

/** 与 ai.rs::embeddings_url 同规则。 */
function embeddingsUrl(chatUrl) {
  const trimmed = chatUrl.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/chat/completions")
    ? `${trimmed.slice(0, -"/chat/completions".length)}/embeddings`
    : `${trimmed}/embeddings`;
}

/** 与 intelligence.rs::dense_cosine 同语义（长度不等或零向量返回 0）。 */
function denseCosine(a, b) {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  na = Math.sqrt(na);
  nb = Math.sqrt(nb);
  return na === 0 || nb === 0 ? 0 : dot / (na * nb);
}

// 8 个互不相交的话题。每个话题给一条「触发消息」（对应 lib.rs 里的 `last`）
// 和一段「该成员最近 3 条发言」（对应 `member_texts[i]`，用空格连接）。
// 对角线 = 成员正在聊这个话题（应当发言），非对角线 = 成员在聊别的（候选沉默）。
// 每个话题给两段近况（`history` / `history2`），用于同时测两类错误：
//   A 类（漏裁剪）：跨话题成员没被噤声 → 群聊仍然乱插话，智能编排等于没开。
//   B 类（误裁剪）：同一话题但措辞不同的成员被噤声 → 该说话的人被闭麦，比 A 类更伤。
const TOPICS = [
  {
    key: "beer-tv",
    trigger: "冰箱里最后一罐啤酒谁拿的？我要看球赛啊",
    history: [
      "这箱啤酒我藏在车库最里面了别动",
      "遥控器给我，球赛第三节了",
      "上次那个啤酒广告笑死我了，我看了八遍",
    ],
    history2: [
      "球赛第二节我就睡着了",
      "冰箱上层给我留两罐",
      "那个牌子换了配方之后味道差了不少",
    ],
  },
  {
    key: "cop-work",
    trigger: "昨晚巡逻那边听说出事了，人没事吧",
    history: [
      "昨晚值夜班，抓了两个翻墙的小混混",
      "队里新来的实习警员连枪都端不稳",
      "我这轮椅上警队走廊那个坡道又坏了，报修三次没人管",
    ],
    history2: [
      "局里排班表又改了",
      "上礼拜追一个嫌疑人追了三条街",
      "制服洗了三次那个渍还在",
    ],
  },
  {
    key: "neighbor-gossip",
    trigger: "对面新搬来那家你们见过没？",
    history: [
      "对面三楼那个新来的姑娘昨天冲我笑了一下",
      "我打算明天端一盘饼干过去打个招呼",
      "隔壁那对小夫妻半夜吵架，整条街都听见了",
    ],
    history2: [
      "新来的那家好像是做设计的",
      "她家门口那盆花养得真好",
      "楼下那两口子又在阳台上吵",
    ],
  },
  {
    key: "writing",
    trigger: "投出去的稿子有回信了吗",
    history: [
      "我那本小说第七章重写第四遍了",
      "编辑说开头太慢，建议直接从冲突写起",
      "投了三家出版社，两家退稿一家没消息",
    ],
    history2: [
      "我改到第三稿了，标题还没定",
      "退稿信写得挺客气但就是不要",
      "那家杂志社审稿要六周",
    ],
  },
  {
    key: "fitness",
    trigger: "健身房那张卡还没过期吧，一起去？",
    history: [
      "今天跑了五公里，膝盖有点酸",
      "教练让我先减脂再增肌，说顺序反了没用",
      "戒了三天甜食，现在看见蛋糕想哭",
    ],
    history2: [
      "今天做完深蹲腿一直抖",
      "教练说我核心太弱",
      "晚饭只吃了鸡胸肉和西兰花",
    ],
  },
  {
    key: "car-repair",
    trigger: "车又打不着火了，你上次修的那家店叫什么",
    history: [
      "换了火花塞还是打不着，估计是电瓶",
      "那家修车店报价四百，另一家只要两百六",
      "我自己拆了机油滤芯，结果拧不回去了",
    ],
    history2: [
      "刹车片磨得差不多了",
      "那边说要换整个总泵，太贵了",
      "我那台老车年检估计过不了",
    ],
  },
  {
    key: "cooking",
    trigger: "晚上炖牛肉，你那个方子怎么弄的",
    history: [
      "牛腩要先焯水，不然汤是浑的",
      "我昨天做的红烧肉糖放多了，甜得发腻",
      "高压锅二十分钟就烂了，省一半时间",
    ],
    history2: [
      "排骨也要焯完再炖才不腥",
      "我家那口锅涂层掉了",
      "昨天试了个新的辣椒酱配方",
    ],
  },
  {
    key: "school",
    trigger: "家长会是这周五还是下周五",
    history: [
      "孩子数学又考了六十几分，愁死了",
      "班主任说他上课老回头说话",
      "报了个作文补习班，一小时两百块",
    ],
    history2: [
      "老师留的作业实在太多了",
      "他们班这次月考平均分不高",
      "补习班的老师换人了",
    ],
  },
];

function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const f3 = (x) => x.toFixed(3);

async function fetchEmbeddings(inputs) {
  const url = embeddingsUrl(CHAT_URL);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(KEY ? { Authorization: `Bearer ${KEY}` } : {}),
    },
    body: JSON.stringify({ model: MODEL, input: inputs }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  const value = JSON.parse(text);
  if (!Array.isArray(value?.data)) throw new Error(`响应缺少 data：${text.slice(0, 300)}`);
  if (value.data.length !== inputs.length) {
    throw new Error(`数量不符：期望 ${inputs.length}，得到 ${value.data.length}`);
  }
  // 与 ai.rs 一样按 index 排序，缺 index 时按出现顺序。
  return value.data
    .map((d, i) => [Number.isInteger(d.index) ? d.index : i, d.embedding])
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
}

/**
 * plan_natural_flow_ids 里 semantic 分支的裁剪判据，只保留与阈值有关的部分。
 * 返回本轮会发言的成员下标（priority/quieter/波次与阈值无关，此处不模拟）。
 */
function speakers(scores, ratio, floor) {
  const top = Math.max(...scores, 0);
  if (!(top >= floor)) return scores.map((_, i) => i);
  const cut = Math.max(top * ratio, floor);
  return scores.map((_, i) => i).filter((i) => scores[i] >= cut);
}

const triggers = TOPICS.map((t) => t.trigger);
// 与 lib.rs::member_texts 一致：该成员最近 3 条用空格连接。
const histories = TOPICS.map((t) => t.history.join(" "));
const histories2 = TOPICS.map((t) => t.history2.join(" "));

const N = TOPICS.length;
const vecs = await fetchEmbeddings([...triggers, ...histories, ...histories2]);
const dim = vecs[0].length;
const tv = vecs.slice(0, N);
const hv = vecs.slice(N, 2 * N);
const hv2 = vecs.slice(2 * N);

// m[i][j] = cosine(触发话题 i, 成员在聊话题 j)。lib.rs 会再 max(0)。
const cos = (a, b) => Math.max(0, denseCosine(a, b));
const matrix = tv.map((t) => hv.map((h) => cos(t, h)));
const matrix2 = tv.map((t) => hv2.map((h) => cos(t, h)));
const onTopic = [...matrix.map((row, i) => row[i]), ...matrix2.map((row, i) => row[i])];
const offTopic = [
  ...matrix.flatMap((row, i) => row.filter((_, j) => j !== i)),
  ...matrix2.flatMap((row, i) => row.filter((_, j) => j !== i)),
];

console.log(`model=${MODEL} dim=${dim} topics=${N} 每话题 2 段近况`);
console.log(`\n余弦矩阵（行=触发话题，列=成员近况话题，对角线为同话题；用第一段近况）`);
console.log(`${"".padEnd(18)}${TOPICS.map((t) => t.key.slice(0, 7).padStart(8)).join("")}`);
matrix.forEach((row, i) => {
  console.log(
    `${TOPICS[i].key.padEnd(18)}${row.map((v, j) => (i === j ? `*${f3(v)}` : ` ${f3(v)}`).padStart(8)).join("")}`,
  );
});

const stats = (xs) => ({
  min: Math.min(...xs),
  median: median(xs),
  max: Math.max(...xs),
});
const on = stats(onTopic);
const off = stats(offTopic);
console.log(`\n同话题 (${onTopic.length} 对)：min ${f3(on.min)} / 中位 ${f3(on.median)} / max ${f3(on.max)}`);
console.log(`跨话题 (${offTopic.length} 对)：min ${f3(off.min)} / 中位 ${f3(off.median)} / max ${f3(off.max)}`);
console.log(
  `绝对下限 ${FLOW_SEMANTIC_FLOOR}：全部 ${onTopic.length + offTopic.length} 对里低于它的有 ` +
    `${[...onTopic, ...offTopic].filter((v) => v < FLOW_SEMANTIC_FLOOR).length} 对` +
    `（该模型的余弦下限约 ${f3(Math.min(...onTopic, ...offTopic))}，绝对下限对它不起作用）`,
);

// 两类场景：A = 1 人同话题 + 3 人跨话题；B = 2 人同话题（两段不同措辞）+ 2 人跨话题。
// 全员都有发言历史、无关系记忆豁免，即最纯粹地考验阈值本身。
function scenarios() {
  const out = [];
  for (let i = 0; i < N; i++) {
    out.push({
      kind: "A",
      topic: TOPICS[i].key,
      scores: [matrix[i][i], matrix[i][(i + 1) % N], matrix[i][(i + 3) % N], matrix[i][(i + 5) % N]],
      onCount: 1,
    });
    out.push({
      kind: "B",
      topic: TOPICS[i].key,
      scores: [matrix[i][i], matrix2[i][i], matrix[i][(i + 2) % N], matrix2[i][(i + 4) % N]],
      onCount: 2,
    });
  }
  return out;
}
const SCEN = scenarios();

function evaluate(ratio, floor) {
  let falseSilence = 0;
  let onTotal = 0;
  let missedSilence = 0;
  let offTotal = 0;
  for (const s of SCEN) {
    const spoke = new Set(speakers(s.scores, ratio, floor));
    for (let k = 0; k < s.scores.length; k++) {
      if (k < s.onCount) {
        onTotal++;
        if (!spoke.has(k)) falseSilence++;
      } else {
        offTotal++;
        if (spoke.has(k)) missedSilence++;
      }
    }
  }
  return { ratio, floor, falseSilence, onTotal, missedSilence, offTotal };
}

console.log(`\n相对裁剪比例扫描（floor 固定 ${FLOW_SEMANTIC_FLOOR}，${SCEN.length} 个场景）：`);
console.log(`  ratio   同话题被误噤声   跨话题漏噤声`);
const sweep = [];
for (let r = 0.6; r <= 0.951; r += 0.025) {
  const e = evaluate(+r.toFixed(3), FLOW_SEMANTIC_FLOOR);
  sweep.push(e);
  const flag = e.falseSilence === 0 ? (e.missedSilence === 0 ? "  ← 全对" : "") : "  (伤到该说话的人)";
  console.log(
    `  ${e.ratio.toFixed(3)}   ${String(e.falseSilence).padStart(3)}/${e.onTotal}` +
      `          ${String(e.missedSilence).padStart(3)}/${e.offTotal}${flag}`,
  );
}
// 挑阈值不能只看「哪个比例错得最少」：错得最少的那个可能刚好卡在边界上，
// 换一种措辞就翻面。裁剪比例直接比较的量是**成员分数 / 榜首分数**，所以真正的
// 约束是「同话题成员相对榜首的最低分」——比例一旦超过它就必然开始误噤声。
// 先把这个约束和它对面的重叠量出来，再决定留多少余量。
const rel = (v, top) => (top > 0 ? v / top : 0);
const onRel = [];
const offRel = [];
for (const s of SCEN) {
  const top = Math.max(...s.scores);
  s.scores.forEach((v, k) => {
    (k < s.onCount ? onRel : offRel).push({ rel: rel(v, top), kind: s.kind, topic: s.topic, top });
  });
}
const minOnRel = onRel.reduce((a, b) => (b.rel < a.rel ? b : a));
const maxOffRel = offRel.reduce((a, b) => (b.rel > a.rel ? b : a));
console.log(`\n相对榜首的分数（裁剪比例真正比较的量）：`);
console.log(
  `  同话题最低 ${f3(minOnRel.rel)}（${minOnRel.kind} ${minOnRel.topic}，榜首 ${f3(minOnRel.top)}）` +
    `← 比例超过它就开始误噤声`,
);
console.log(
  `  跨话题最高 ${f3(maxOffRel.rel)}（${maxOffRel.kind} ${maxOffRel.topic}，榜首 ${f3(maxOffRel.top)}）` +
    `← 比例低于它就一定漏裁剪`,
);
console.log(
  maxOffRel.rel > minOnRel.rel
    ? `  两类重叠（${f3(minOnRel.rel)} < ${f3(maxOffRel.rel)}）：不存在两类都不错的比例，只能选一边留余量`
    : `  两类可分：${f3(minOnRel.rel)}–${f3(maxOffRel.rel)} 之间任意比例都全对`,
);

// 误噤声（该说话的人被闭麦）比漏裁剪（跑题的人插句话，退化成没开这个功能）更伤，
// 所以取「同话题最低相对分」往下留 10% 余量，并向下取到 0.025 的格点。
const MARGIN = 0.1;
const derived = Math.floor((minOnRel.rel * (1 - MARGIN)) / 0.025) * 0.025;
const pick = sweep.reduce((a, b) => (Math.abs(b.ratio - derived) < Math.abs(a.ratio - derived) ? b : a));
const cur = evaluate(FLOW_RELATIVE_CUT, FLOW_SEMANTIC_FLOOR);
console.log(
  `\n当前值 ratio=${FLOW_RELATIVE_CUT}：误噤声 ${cur.falseSilence}/${cur.onTotal}，` +
    `漏噤声 ${cur.missedSilence}/${cur.offTotal}`,
);
console.log(
  `建议值 ratio=${pick.ratio}：误噤声 ${pick.falseSilence}/${pick.onTotal}，` +
    `漏噤声 ${pick.missedSilence}/${pick.offTotal}\n` +
    `  推导：同话题最低相对分 ${f3(minOnRel.rel)} × (1 − ${MARGIN}) = ${f3(minOnRel.rel * (1 - MARGIN))} → 向下取格点 ${derived.toFixed(3)}`,
);

console.log(`\n按建议值逐场景复算（"无区分度" = 连最低分都够不上裁剪线，本轮不裁剪任何人）：`);
let weakMissed = 0;
let sharpMissed = 0;
for (const s of SCEN) {
  const top = Math.max(...s.scores);
  const spoke = new Set(speakers(s.scores, pick.ratio, FLOW_SEMANTIC_FLOOR));
  const onOk = Array.from({ length: s.onCount }, (_, k) => spoke.has(k)).every(Boolean);
  const offIdx = s.scores.map((_, k) => k).filter((k) => k >= s.onCount);
  const missed = offIdx.filter((k) => spoke.has(k)).length;
  // 弱信号：触发消息跟自己话题的相关度都不比跟别人的高多少，排名本身就是噪声。
  const weak = rel(Math.min(...s.scores), top) >= pick.ratio;
  if (weak) weakMissed += missed;
  else sharpMissed += missed;
  console.log(
    `  ${s.kind} ${s.topic.padEnd(18)} cut ${f3(Math.max(top * pick.ratio, FLOW_SEMANTIC_FLOOR))}  ` +
      `[${s.scores.map(f3).join(" ")}]  同话题${onOk ? "全部发言" : "有人被误噤声"}，` +
      `跨话题沉默 ${offIdx.length - missed}/${offIdx.length}${weak ? "  ← 无区分度" : ""}`,
  );
}
console.log(
  `\n漏裁剪归因：${pick.missedSilence} 条里 ${weakMissed} 条落在「本轮无区分度」的场景（该退化成全员发言，` +
    `正是想要的兜底），另 ${sharpMissed} 条是模型确实认为相邻的话题。`,
);

const out = {
  model: MODEL,
  dim,
  floor: FLOW_SEMANTIC_FLOOR,
  currentRatio: FLOW_RELATIVE_CUT,
  suggestedRatio: pick.ratio,
  derivedRatio: derived,
  minOnTopicRelative: +minOnRel.rel.toFixed(4),
  maxOffTopicRelative: +maxOffRel.rel.toFixed(4),
  overlapping: maxOffRel.rel > minOnRel.rel,
  onTopic: on,
  offTopic: off,
  separated: on.min > off.max,
  matrix: matrix.map((r) => r.map((v) => +v.toFixed(4))),
  matrix2: matrix2.map((r) => r.map((v) => +v.toFixed(4))),
  topics: TOPICS.map((t) => t.key),
  sweep,
  scenarios: SCEN.map((s) => ({ ...s, scores: s.scores.map((v) => +v.toFixed(4)) })),
};
const dest = path.join(process.cwd(), "src-tauri/target/flow-semantics.json");
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, JSON.stringify(out, null, 2));
console.log(`\n明细写入 ${dest}`);

// 判据不是「一条都不错」——两类分数重叠，任何比例都会错一边。要求是：
// Rust 里的比例仍等于这份真实分布推导出的值，且一个同话题成员都没被误噤声。
const aligned = Math.abs(FLOW_RELATIVE_CUT - derived) < 0.0125;
const ok = aligned && cur.falseSilence === 0;
if (!ok) {
  console.log(
    aligned
      ? `\nintelligence.rs 的 FLOW_RELATIVE_CUT=${FLOW_RELATIVE_CUT} 会误噤声 ${cur.falseSilence} 人`
      : `\nintelligence.rs 的 FLOW_RELATIVE_CUT=${FLOW_RELATIVE_CUT} 与本次分布推导值 ${derived.toFixed(3)} 不一致`,
  );
}
console.log(ok ? "\nFLOW_SEMANTICS_OK" : "\nFLOW_SEMANTICS_NEEDS_TUNING");
if (!ok) process.exitCode = 1;
