#!/usr/bin/env node
// 记忆合并判据的离线量表（不联网、不需要 Key）。
//
// 存在的理由：`intelligence.rs` 里 `CONSOLIDATE_SIMILARITY = 0.82` 这个数，以及
// 「字符二元 Jaccard 判不了释义级重复」这个结论，都是量出来的而不是想出来的。
// 这个脚本把量的过程留在仓库里：跑一遍就能看到 12 对真实措辞各自得几分，
// 以及为什么**不存在**一个能分开「该合并」与「不该合并」的阈值。
//
// 判定（任一不成立就退出码 1）：
//   1) JS 侧镜像的 normalize/grams/similarity 与 Rust 源码形状一致（防两边漂移）；
//   2) 该合并的那组分数区间与不该合并的那组**重叠**——重叠即证明没有可用阈值；
//   3) 没有任何一对达到 CONSOLIDATE_SIMILARITY——即当前阈值不会错合并，
//      代价是释义级重复也合并不了（那一半由 MERGE_JUDGE_PROMPT 交给模型判）；
//   4) 只差标点/空白的一对必须得满分——阈值真正兜住的就是这一类。
//
//   node scripts/verify-memory-merge.mjs

import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const rust = fs.readFileSync(path.join(root, "src-tauri/src/intelligence.rs"), "utf8");

// 常量直接从 Rust 解析，不抄成字面量（抄了就会有一天两边不一样）。
const thresholdMatch = rust.match(/const CONSOLIDATE_SIMILARITY: f32 = ([0-9.]+);/);
if (!thresholdMatch) {
  console.error("FAIL  没能从 intelligence.rs 解析出 CONSOLIDATE_SIMILARITY");
  process.exit(1);
}
const THRESHOLD = Number(thresholdMatch[1]);

// 形状守卫：JS 这边是手写镜像，Rust 那边一改这里就必须重量一遍。
const punctuationMatch = rust.match(/!"([^"]+)"\.contains\(\*c\)/);
const shapeOk =
  !!punctuationMatch &&
  rust.includes("text.to_lowercase()") &&
  rust.includes("!c.is_whitespace()") &&
  rust.includes("chars.windows(2)") &&
  rust.includes("ga.intersection(&gb).count()") &&
  rust.includes("ga.union(&gb).count()");
if (!shapeOk) {
  console.error("FAIL  intelligence.rs 的 normalize/grams/similarity 形状变了，本脚本的镜像已失效，请重新标定");
  process.exit(1);
}
const PUNCTUATION = punctuationMatch[1];

const normalize = (text) =>
  [...text.toLowerCase()].filter((c) => !/\s/.test(c) && !PUNCTUATION.includes(c)).join("");

const grams = (text) => {
  const chars = [...text];
  if (chars.length < 2) return new Set([text]);
  const out = new Set();
  for (let i = 0; i + 2 <= chars.length; i++) out.add(chars.slice(i, i + 2).join(""));
  return out;
};

const similarity = (a, b) => {
  if (a === b) return 1;
  const ga = grams(a);
  const gb = grams(b);
  let intersection = 0;
  for (const g of ga) if (gb.has(g)) intersection++;
  const union = new Set([...ga, ...gb]).size;
  return union === 0 ? 0 : intersection / union;
};

const score = (a, b) => similarity(normalize(a), normalize(b));

// 语料取「智能提取会真的产出什么」的措辞：短句、以「用户」开头、陈述一件事。
const SHOULD_MERGE = [
  ["用户是程序员", "用户的职业是程序员"],
  ["用户的生日是三月七号", "用户生日在 3 月 7 日"],
  ["用户住在北京", "用户的常住地是北京"],
  ["用户有一只猫叫豆豆", "用户养了只名字叫豆豆的猫"],
  ["用户不吃香菜", "用户讨厌香菜的味道"],
  ["用户在做一个聊天软件", "用户正在开发一款聊天应用"],
];
const MUST_NOT_MERGE = [
  ["用户喜欢喝咖啡", "用户喜欢喝茶"],
  ["用户养猫", "用户养狗"],
  ["用户是程序员", "用户是设计师"],
  ["用户住在北京", "用户住在南京"],
  ["用户的生日是三月七号", "用户的生日是三月八号"],
  ["用户喜欢下雨天", "用户讨厌下雨天"],
];
const PUNCTUATION_ONLY = [
  ["用户是程序员", "用户是程序员。"],
  ["用户不吃香菜", "用户 不吃香菜！"],
];

const measure = (pairs) =>
  pairs.map(([a, b]) => ({ a, b, s: score(a, b) })).sort((x, y) => x.s - y.s);

const show = (title, rows) => {
  console.log(`\n${title}`);
  for (const { a, b, s } of rows) console.log(`  ${s.toFixed(3)}  ${a}  ⇄  ${b}`);
};

const same = measure(SHOULD_MERGE);
const different = measure(MUST_NOT_MERGE);
const punctuation = measure(PUNCTUATION_ONLY);

show(`该合并（换句话说的同一件事）${same.length} 对`, same);
show(`不该合并（不同的事，措辞相近）${different.length} 对`, different);
show(`只差标点或空白 ${punctuation.length} 对`, punctuation);

const sameMax = Math.max(...same.map((r) => r.s));
const sameMin = Math.min(...same.map((r) => r.s));
const diffMax = Math.max(...different.map((r) => r.s));
const diffMin = Math.min(...different.map((r) => r.s));

console.log(
  `\n区间：该合并 ${sameMin.toFixed(3)}–${sameMax.toFixed(3)}｜不该合并 ${diffMin.toFixed(
    3,
  )}–${diffMax.toFixed(3)}｜阈值 ${THRESHOLD}`,
);

const checks = [
  [
    "两组分数区间重叠 → 不存在能分开它们的阈值",
    diffMax >= sameMin && sameMax >= diffMin,
    `该合并最低 ${sameMin.toFixed(3)}、不该合并最高 ${diffMax.toFixed(3)}`,
  ],
  [
    "最高分出现在「不该合并」那组 → 判据的排序本身就是反的",
    diffMax > sameMax,
    `不该合并最高 ${diffMax.toFixed(3)} vs 该合并最高 ${sameMax.toFixed(3)}`,
  ],
  [
    `没有任何一对达到阈值 ${THRESHOLD} → 当前阈值不会错合并（代价是释义级也合并不了）`,
    diffMax < THRESHOLD && sameMax < THRESHOLD,
    `全场最高 ${Math.max(diffMax, sameMax).toFixed(3)}`,
  ],
  [
    "只差标点或空白的一对得满分 → 阈值真正兜住的是这一类",
    punctuation.every((r) => r.s === 1),
    punctuation.map((r) => r.s.toFixed(3)).join(" / "),
  ],
];

let failed = 0;
console.log("");
for (const [name, ok, detail] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}（${detail}）`);
  if (!ok) failed++;
}

if (failed) {
  console.error(
    `\n${failed} 项不成立。这不一定是 bug，但意味着 intelligence.rs 里关于判据的注释与实际不符了：要么判据变了，要么语料该重标——两者都必须先改注释再改代码。`,
  );
  process.exit(1);
}
console.log(
  `\n全部 ${checks.length} 项成立：字面判据留作逐字重复的兜底，释义级重复交给 MERGE_JUDGE_PROMPT 让模型判。`,
);
