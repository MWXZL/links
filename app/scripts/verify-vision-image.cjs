// v1.1 条件项「有视觉模型角色可走 image_url 多模态路径」的真身验证（应用侧）。
//
// 连到已在运行的 release exe（CDP），把角色指向一个**会把请求原样录下来的本地端点**，
// 然后走完全真实的发图路径：真实 #image-input → 真实压缩 → save_chat_image →
// 真实待发送区 → 真实 #send。之后逐字节比对「发出去的 image_url 里的图」与
// 「落在 data/attachments 里的那张图」。
//
// 为什么用录制端点而不是真实视觉厂商：真实视觉推理需要有余额的账号（见 RELEASE.md 里
// 这条的记录）。但「模型看不看得懂图」是厂商的事，「应用有没有按 OpenAI 多模态格式把
// 真实图片字节发出去」才是本项目要证明的部分——后者能在本机被证到字节级，前者不能。
//
// 用法（不需要任何 API Key）：
//   node scripts/acceptance-harness.cjs --dir <隔离目录> --phase full --keep   # 先拉起真身
//   node scripts/verify-vision-image.cjs --port 9243
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const port = Number(arg("port", "9243"));
const recordPort = Number(arg("record-port", "40417"));
const TOKEN = arg("token", "6837");
const VISION_MODEL = arg("vision-model", "Qwen/Qwen3-VL-8B-Instruct");
const TEXT_MODEL = arg("text-model", "deepseek-ai/DeepSeek-V3.2");
const PROVIDER_ID = "verify-vision-rec";
const CHAR_ID = "verify-vision-char";
const IMAGE_NAME = "vision-token.png";
const QUESTION = `图里是一个四位数字，请只回答这四个数字。`;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  const d = detail === undefined ? "" : `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${d}`);
};

// ---- 测试图：自带 5x7 点阵字模，不依赖系统字体，字节完全确定 ----
// 图里画一个四位数字，既是「这张图确实是我造的那张」的判据，也让人工复核时一眼能看出内容。
const FONT = {
  0: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  3: ["01110", "10001", "00001", "00110", "00001", "10001", "01110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};
const CRC_TABLE = (() => {
  const t = new Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const tag = Buffer.from(type, "ascii");
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(Buffer.concat([tag, data])));
  return Buffer.concat([len, tag, data, sum]);
}
function renderDigitsPng(digits, scale = 24, pad = 40, gap = 24) {
  const dw = 5 * scale;
  const dh = 7 * scale;
  const W = pad * 2 + digits.length * dw + (digits.length - 1) * gap;
  const H = pad * 2 + dh;
  const px = Buffer.alloc(W * H * 3, 0xff); // 白底
  const ink = (x, y) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const o = (y * W + x) * 3;
    px[o] = px[o + 1] = px[o + 2] = 0;
  };
  [...digits].forEach((ch, di) => {
    const rows = FONT[ch];
    const ox = pad + di * (dw + gap);
    rows.forEach((row, ry) =>
      [...row].forEach((bit, rx) => {
        if (bit !== "1") return;
        for (let y = 0; y < scale; y += 1) for (let x = 0; x < scale; x += 1) ink(ox + rx * scale + x, pad + ry * scale + y);
      }),
    );
  });
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y += 1) {
    raw[y * (1 + W * 3)] = 0; // filter: none
    px.copy(raw, y * (1 + W * 3) + 1, y * W * 3, (y + 1) * W * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---- 录制端点 ----
// 单独进程：和验收脚本同进程时 mock 会被事件循环拖住（acceptance-harness 里已有同样的注释）。
const RECORDER_SRC = `
const http = require("http");
const port = Number(process.argv[1]);
const seen = [];
http
  .createServer(async (req, res) => {
    if (req.url === "/__requests") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(seen));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = null;
    try { body = JSON.parse(raw); } catch { body = { parseError: raw.slice(0, 200) }; }
    seen.push(body);
    const content = "已收到（录制端点）";
    if (body && body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write("data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\\n\\n");
    res.write("data: [DONE]\\n\\n");
    res.end();
  })
  .listen(port, "127.0.0.1");
`;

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
const recorded = () => fetch(`http://127.0.0.1:${recordPort}/__requests`).then((r) => r.json());

let dataDir = "";
const PNG = renderDigitsPng(TOKEN);

// 走真实的隐藏 file input：这一步之后压缩、大小校验、save_chat_image、待发送区渲染
// 和「能不能看图」提示全部是应用自己跑的，脚本不代劳。
async function attachImage() {
  const base64 = PNG.toString("base64");
  await evaluate(`(() => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (ch) => ch.charCodeAt(0));
    const file = new File([bytes], ${JSON.stringify(IMAGE_NAME)}, { type: 'image/png' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector('#image-input');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(`document.querySelectorAll('#pending-attachments [data-pending]').length === 1`, "pending thumbnail");
}

// 不能靠「#send 出现 stop 类」判断已开始：录制端点是本机的，回复可能比 250ms 轮询还快，
// stop 类一闪而过就漏判了。改成等录制端点的请求条数真的涨上来。
async function waitForRequests(minCount, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await recorded();
    if (list.length >= minCount) return list;
    await delay(200);
  }
  throw new Error(`timeout waiting for ${minCount} recorded requests`);
}

async function sendQuestion(beforeCount) {
  await evaluate(`(() => {
    const input = document.querySelector('#input');
    input.value = ${JSON.stringify(QUESTION)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#send').click();
  })()`);
  const list = await waitForRequests(beforeCount + 1);
  await waitFor(`!document.querySelector('#send').classList.contains('stop')`, "generation finished", 120000);
  await delay(500); // 让落盘队列跑完
  return list;
}

async function saveCharacter(model) {
  await inv("save_character", {
    character: {
      id: CHAR_ID,
      name: "视觉验收",
      avatar: "视",
      greeting: "",
      provider_id: PROVIDER_ID,
      model,
      temperature: 0.7,
      system_prompt: "你是发图路径验收用的角色，请简短回应。",
      weights: {},
      memory_enabled: false,
      memory_strength: 0.5,
      context_budget: 8000,
    },
  });
}

// 前端接口/角色列表是启动时读进内存的，改完必须重载才能让真实 UI 用上新配置。
async function reloadAndSelect() {
  await evaluate(`location.reload()`);
  await delay(1500);
  await connect();
  await waitFor(`document.querySelector('[data-char="${CHAR_ID}"]')`, "character in sidebar", 60000);
  await evaluate(`document.querySelector('[data-char="${CHAR_ID}"]').click()`);
  await waitFor(`document.querySelector('#header-name').textContent.includes('视觉验收')`, "character opened");
}

const lastUserMessage = (body) => {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) if (msgs[i].role === "user") return msgs[i];
  return null;
};
const systemText = (body) =>
  (Array.isArray(body?.messages) ? body.messages : [])
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");

let exitCode = 0;
(async () => {
  const recorder = spawn(process.execPath, ["-e", RECORDER_SRC, String(recordPort)], { stdio: "ignore" });
  try {
    for (let i = 0; ; i += 1) {
      try {
        await recorded();
        break;
      } catch (e) {
        if (i > 40) throw new Error(`录制端点 ${recordPort} 未就绪: ${e.message}`);
        await delay(100);
      }
    }

    await connect();
    await waitFor("document.querySelectorAll('[data-char]').length >= 1", "sidebar", 60000);
    const loc = await inv("data_location");
    dataDir = loc.dir;
    check("真身已连上，数据目录是便携隔离副本（不碰已安装的那份）", loc.portable === true, loc.dir);

    // ---- 0. 白名单一致性：前端提示与后端判定必须对同一批模型给同样的答案 ----
    const MODEL_CASES = [VISION_MODEL, TEXT_MODEL, "deepseek-chat", "zai-org/GLM-4.5V", "Qwen/Qwen3-Omni-30B-A3B-Instruct", "gpt-4o"];
    const backend = {};
    for (const m of MODEL_CASES) backend[m] = await inv("model_supports_vision", { model: m });
    check(
      `后端视觉白名单：${VISION_MODEL} 走多模态、DeepSeek 系不走`,
      backend[VISION_MODEL] === true && backend[TEXT_MODEL] === false && backend["deepseek-chat"] === false,
      backend,
    );

    // ---- 1. 接口指向录制端点 ----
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
      name: "验收-录制端点",
      api_url: `http://127.0.0.1:${recordPort}/v1/chat/completions`,
      default_model: VISION_MODEL,
      enabled: true,
      api_key: "vision-recorder-not-a-real-key",
      clear_api_key: false,
    });
    await inv("save_providers", { providers: payload });

    // ================= Leg A：视觉模型 =================
    await saveCharacter(VISION_MODEL);
    await reloadAndSelect();
    const modelInHeader = await inv("list_characters").then((cs) => cs.find((c) => c.id === CHAR_ID)?.model);
    check("角色已指向视觉模型", modelInHeader === VISION_MODEL, modelInHeader);

    await attachImage();
    const hintVision = await evaluate(`document.querySelector('#composer-hint').textContent`);
    check(
      "视觉模型下待发送提示不报警（前端镜像判定与后端一致）",
      hintVision === "已选 1 张图",
      hintVision,
    );

    const attPath = await evaluate(
      `[...document.querySelectorAll('#pending-attachments [data-pending] img')].map(i => i.alt)`,
    );
    check("待发送区渲染出了这张图的缩略图", attPath.includes(IMAGE_NAME), attPath);

    // 落盘的附件必须与脚本造的 PNG 逐字节相同：632px 短于压缩阈值 1568px 且体积 < 1MB，
    // compressImage 原样透传，所以这里可以做严格比较。
    const attDir = path.join(dataDir, "attachments");
    const files = fs.readdirSync(attDir).map((f) => path.join(attDir, f));
    const saved = files.find((f) => fs.readFileSync(f).equals(PNG));
    check(
      `真实 save_chat_image 落盘的附件与脚本造的 PNG 逐字节相同（${PNG.length} 字节）`,
      !!saved,
      saved ? path.basename(saved) : `attachments 里 ${files.length} 个文件都不匹配`,
    );

    await sendQuestion(0);
    const afterA = await recorded();
    check("发送后录制端点确实收到了请求", afterA.length >= 1, { requests: afterA.length });
    const bodyA = afterA[afterA.length - 1];
    const userA = lastUserMessage(bodyA);
    check("请求里的模型就是角色配的视觉模型", bodyA?.model === VISION_MODEL, bodyA?.model);
    check(
      "视觉路径下用户消息 content 是多模态数组（不是纯字符串）",
      Array.isArray(userA?.content),
      Array.isArray(userA?.content) ? userA.content.map((p) => p.type) : typeof userA?.content,
    );
    const parts = Array.isArray(userA?.content) ? userA.content : [];
    const textPart = parts.find((p) => p.type === "text");
    const imgParts = parts.filter((p) => p.type === "image_url");
    check("多模态数组里带上了用户的文字", textPart?.text === QUESTION, textPart?.text);
    check("多模态数组里正好一个 image_url 部件", imgParts.length === 1, imgParts.length);
    const url = imgParts[0]?.image_url?.url ?? "";
    check("image_url 是 data URL 且 MIME 为 image/png", url.startsWith("data:image/png;base64,"), url.slice(0, 40));
    // 这一条是整个验证的核心：发出去的不是文件名、不是占位符，而是磁盘上那张图的原始字节。
    const wireBytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
    check(
      `image_url 里的字节与磁盘附件逐字节相同（${wireBytes.length} 字节，真的把图发出去了）`,
      saved ? wireBytes.equals(fs.readFileSync(saved)) : false,
      { wire: wireBytes.length, onDisk: saved ? fs.statSync(saved).size : null },
    );
    check(
      "视觉路径不注入【图片说明】兜底提示（那是给看不了图的模型的）",
      !systemText(bodyA).includes("【图片说明】"),
    );

    const convs = JSON.parse(fs.readFileSync(path.join(dataDir, "conversations.json"), "utf8"));
    const mine = Array.isArray(convs) ? [] : convs[CHAR_ID] ?? [];
    // 必须取最后一条带附件的用户消息：重复跑同一个隔离副本时，会话里还留着上一轮的消息，
    // 取第一条会让检查通过在旧数据上。
    const userMsg = (Array.isArray(mine) ? mine : [])
      .filter((m) => m.role === "user" && (m.attachments ?? []).length)
      .pop();
    check(
      "本轮的用户消息连附件一起落盘（重开会话仍能看到这张图）",
      (userMsg?.attachments ?? []).some(
        (a) => a.name === IMAGE_NAME && a.mime === "image/png" && a.size === PNG.length && saved && a.path === path.basename(saved),
      ),
      userMsg?.attachments,
    );

    // ================= Leg B：无视觉模型（真实 DeepSeek 模型 id）=================
    await saveCharacter(TEXT_MODEL);
    await reloadAndSelect();
    await attachImage();
    const hintText = await evaluate(`document.querySelector('#composer-hint').textContent`);
    check(
      "换成 DeepSeek 后待发送区当场提示看不了图",
      hintText === "当前模型无法看图，将以文字说明代替",
      hintText,
    );

    const beforeB = (await recorded()).length;
    await sendQuestion(beforeB);
    const afterB = await recorded();
    check("无视觉模型也发出了请求（不是被前端拦下）", afterB.length > beforeB, { before: beforeB, after: afterB.length });
    const bodyB = afterB[afterB.length - 1];
    const userB = lastUserMessage(bodyB);
    check("无视觉模型下用户消息 content 退回纯字符串", typeof userB?.content === "string", typeof userB?.content);
    check(
      "正文改成文字说明：给出图片数量与文件名，并明说没有视觉能力",
      typeof userB?.content === "string" &&
        userB.content.includes("当前模型没有视觉能力") &&
        userB.content.includes(IMAGE_NAME),
      typeof userB?.content === "string" ? userB.content.slice(0, 160) : userB?.content,
    );
    const wholeB = JSON.stringify(bodyB);
    check(
      "整个请求里没有 image_url、也没有图片的 base64（二进制确实没发）",
      !wholeB.includes("image_url") && !wholeB.includes(PNG.toString("base64").slice(0, 64)),
    );
    check(
      "系统提示补上【图片说明】，交代「看不到图别编」",
      systemText(bodyB).includes("【图片说明】"),
      systemText(bodyB).includes("【图片说明】") ? "已注入" : systemText(bodyB).slice(-160),
    );

    // ---- 结论 ----
    fs.writeFileSync(
      path.join(__dirname, "..", "src-tauri", "target", "verify-vision-image.json"),
      JSON.stringify(
        {
          token: TOKEN,
          pngBytes: PNG.length,
          visionModel: VISION_MODEL,
          textModel: TEXT_MODEL,
          backendWhitelist: backend,
          legA: { model: bodyA?.model, partTypes: parts.map((p) => p.type), wireBytes: wireBytes.length },
          legB: { model: bodyB?.model, contentType: typeof userB?.content, content: userB?.content },
          results,
        },
        null,
        2,
      ),
    );
    // 未在本机覆盖的部分，明确写出来，不让「全过」被读成「视觉链路整条已验」。
    console.log(
      [
        "",
        "NOTE 本脚本证明的是应用侧：真实二进制按 OpenAI 多模态格式把磁盘上的真实图片字节发了出去，",
        "     且无视觉模型退回文字说明、不发二进制。「视觉模型能否看懂图」属厂商侧，需有余额的账号，",
        "     不在本脚本范围内（见 RELEASE.md 对应条目的记录）。",
        `NOTE 本次运行的二进制对各模型 id 的判定：${JSON.stringify(backend)}`,
        "     白名单本身由 intelligence.rs / domain.ts 的单测覆盖（含 GLM-*V 与 Omni 系），此处只记录实测值。",
        "",
      ].join("\n"),
    );

    socket.close();
    const failed = results.filter((r) => !r.ok).length;
    console.log(failed ? `${failed} 项失败` : `VISION_IMAGE_PATH_OK ${results.length} 项全过`);
    exitCode = failed ? 1 : 0;
  } finally {
    recorder.kill();
  }
})()
  .then(() => process.exit(exitCode)) // fetch 连接池与 CDP socket 会把事件循环吊住，必须显式退出
  .catch((error) => {
    console.error("FAILED:", error.message);
    process.exit(1);
  });
