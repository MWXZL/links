// release 真身验收启动器：解压便携包到全新隔离目录、起本地 mock 模型、
// 用独立 WebView2 profile + CDP 端口拉起真实 exe，再交给 live-release-acceptance.mjs。
//
// 只在这台机器上做人工/半自动验收用，不进 verify:all（它需要真实 exe 与几十秒等待）。
// 用法：
//   node scripts/acceptance-harness.cjs --dir <隔离目录> --phase full [--keep]
//   node scripts/acceptance-harness.cjs --dir <同一目录> --phase restore
// --keep 让 exe 在验收结束后继续运行（给 restore 前的手动关闭留口子）。
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);

const root = process.cwd();
const phase = arg("phase", "full");
const cdpPort = Number(arg("port", "9241"));
const mockPort = Number(arg("mock-port", "40311"));
const dir = path.resolve(arg("dir", path.join(root, "src-tauri", "target", "live-acceptance-3.3.1")));
const zip = arg(
  "zip",
  path.join(root, "src-tauri", "target", "release", "bundle", "portable", `Links_${require(path.join(root, "package.json")).version}_portable.zip`),
);
const exe = path.join(dir, "character-theater.exe");
const profile = path.join(dir, "webview2-profile");
const pidFile = path.join(dir, "harness.pid");

const log = (...parts) => console.log("[harness]", ...parts);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// 只清理我们自己启动的那棵进程树。绝不能按镜像名 taskkill：
// 本机已装版本的 exe 同名，会把用户正在用的应用一起杀掉。
async function killTracked() {
  if (!fs.existsSync(pidFile)) return;
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  fs.rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 0) return;
  // 先发 WM_CLOSE 走正常退出路径：强杀会让 WebView2 profile 留下锁，
  // 而 restore 阶段必须复用同一个 profile（会话恢复读的是 localStorage）。
  try {
    execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if($p){[void]$p.CloseMainWindow()}`],
      { stdio: "ignore" },
    );
  } catch {}
  for (let i = 0; i < 40; i += 1) {
    if (!isAlive(pid)) {
      log("closed tracked pid", pid, "gracefully");
      return;
    }
    await delay(500);
  }
  try {
    execFileSync("taskkill", ["/F", "/PID", String(pid), "/T"], { stdio: "ignore" });
    log("force-killed tracked pid", pid, "(graceful close timed out)");
  } catch {}
}

function isAlive(pid) {
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", `if(Get-Process -Id ${pid} -ErrorAction SilentlyContinue){'yes'}else{'no'}`],
      { encoding: "utf8" },
    );
    return out.trim() === "yes";
  } catch {
    return false;
  }
}

// 同一个调试端口连开两次时，旧 WebView2 释放端口有延迟；没等干净就重启，
// 新实例绑不上端口会直接放弃开 WebView，应用进程活着但永远没有 CDP。
async function waitForPortFree() {
  for (let i = 0; i < 60; i += 1) {
    const busy = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1000) })
      .then(() => true)
      .catch(() => false);
    if (!busy) return;
    await delay(500);
  }
  throw new Error(`调试端口 ${cdpPort} 一直被占用`);
}

async function removeDir() {
  // WebView2 子进程退出有延迟，profile 目录会短暂被占（EPERM），重试几次即可。
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 11) throw error;
      await delay(1000);
    }
  }
}

function unpack() {
  if (!fs.existsSync(zip)) throw new Error(`便携包不存在: ${zip}`);
  fs.mkdirSync(dir, { recursive: true });
  // 用 Node 侧解压，避免把中文路径交给 PowerShell 字面量。
  const AdmZip = require(path.join(root, "node_modules", "adm-zip"));
  new AdmZip(zip).extractAllTo(dir, true);
  if (!fs.existsSync(exe)) throw new Error(`解压后缺少 exe: ${exe}`);
  log("unpacked", path.basename(zip), "->", dir);
}

function launch() {
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(exe, [], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      // 隔离 WebView2 用户数据，避免污染本机已装版本的 profile。
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort} --remote-allow-origins=*`,
    },
  });
  child.unref();
  fs.writeFileSync(pidFile, String(child.pid));
  log("launched", exe, "pid", child.pid, "cdp", cdpPort);
  return child.pid;
}

async function waitForCdp() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
      if (list.some((t) => t.type === "page" && t.webSocketDebuggerUrl)) return;
    } catch {}
    await delay(250);
  }
  throw new Error(`CDP ${cdpPort} 未就绪`);
}

function killApp() {
  return killTracked();
}

function startMock() {
  // 必须是独立进程：mock 服务器和验收脚本同进程时，跑验收会阻塞事件循环，
  // 服务器永远不应答，应用侧只能看到「连接超时」（第一次写这个 harness 时踩过）。
  const child = spawn(process.execPath, [path.join(root, "scripts", "mock-openai-server.mjs"), String(mockPort)], {
    cwd: root,
    stdio: "ignore",
    detached: false,
  });
  return { child, url: `http://127.0.0.1:${mockPort}/v1/chat/completions` };
}

async function waitForMock(url) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock-model", stream: false, messages: [{ role: "user", content: "ping" }] }),
      });
      if (r.ok) return;
    } catch {}
    await delay(250);
  }
  throw new Error(`mock 模型 ${url} 未就绪`);
}

function runAcceptance(mockUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(root, "scripts", "live-release-acceptance.mjs"), `port=${cdpPort}`, `phase=${phase}`, `mockUrl=${mockUrl}`],
      { cwd: root, stdio: "inherit" },
    );
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`验收脚本退出码 ${code}`))));
    child.on("error", reject);
  });
}

(async () => {
  let mock;
  try {
    if (phase === "full") {
      await killApp();
      await removeDir();
      unpack();
    } else {
      await killApp();
      if (!fs.existsSync(exe)) throw new Error(`restore 阶段需要已存在的隔离目录: ${dir}`);
    }
    await waitForPortFree();

    mock = startMock();
    await waitForMock(mock.url);
    log("mock model ready at", mock.url);

    launch();
    await waitForCdp();
    log("cdp ready, running acceptance phase =", phase);

    await runAcceptance(mock.url);
    log("acceptance phase", phase, "PASSED");
  } finally {
    if (mock?.child) mock.child.kill();
    if (!has("keep")) await killApp();
  }
})().catch((error) => {
  console.error("[harness] FAILED:", error.message);
  process.exitCode = 1;
});
