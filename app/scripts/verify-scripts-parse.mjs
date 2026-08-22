// scripts/ **顶层**每个 .mjs / .cjs 都必须能被解析。
//
// **这条门禁只查语法，不查行为**，名字里写清楚是为了不让人把它读成「脚本都验过了」。
// 它存在的理由是：这些脚本大多要么只在发布时跑（`make-portable.mjs`）、要么需要真身
// 加 CDP（`desktop-smoke.mjs` / `verify-icons-live.mjs` / 布局几何那条），CI 里跑不了，
// 于是一个手滑的括号能安安静静躺到下一次发布当天才被发现。
//
// **只扫顶层是有意的，不是漏了 `scripts/lib/`**：`lib/cdp.mjs` 被 `lib/cdp.test.mjs`
// 直接 import，而那 21 条测试在 `npm test` 里跑——语法坏了那边直接红，比 `node --check`
// 的证据强得多。往 `lib/` 里新加文件时请照这个办：给它写测试，而不是回来扩这条门禁。
//
// 它替掉的是 `package.json` 里一串手写的 `node --check a && node --check b && …`：
// 那串列表当时点了 19 个脚本里的 9 个，剩下 10 个连语法都没人看——**覆盖面取决于
// 有没有人记得往列表里补一行**。改成读目录之后，新脚本落进来自动就被查上。
//
// 底线断言（`MIN_SCRIPTS`）不是凑数：这条门禁最像样的失败模式是「一个文件都没找到
// 却照样退出 0」（cwd 不对、扩展名筛错、目录改名）。没有它，空列表读起来和全绿一样。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const MIN_SCRIPTS = 15;

const files = fs
  .readdirSync(dir)
  .filter((f) => /\.(mjs|cjs)$/.test(f))
  .sort();

assert.ok(
  files.length >= MIN_SCRIPTS,
  `scripts/ 里只找到 ${files.length} 个脚本（期望 ≥ ${MIN_SCRIPTS}）——门禁自己坏了，不是代码干净了`,
);

const check = (file) =>
  new Promise((resolve) => {
    execFile(process.execPath, ["--check", path.join(dir, file)], (err, _out, stderr) =>
      resolve({ file, ok: !err, detail: err ? String(stderr).trim().split("\n").slice(0, 3).join(" | ") : "" }),
    );
  });

const results = await Promise.all(files.map(check));
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.file}${r.ok ? "" : `\n      ${r.detail}`}`);

const bad = results.filter((r) => !r.ok);
if (bad.length) {
  console.error(`\n${bad.length} 个脚本解析失败：${bad.map((r) => r.file).join(", ")}`);
  process.exit(1);
}
console.log(`\nSCRIPTS_PARSE_OK ${files.length} 个脚本全部可解析（只证明语法，不证明行为）`);
