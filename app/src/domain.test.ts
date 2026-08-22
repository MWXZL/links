import { describe, expect, it } from "vitest";
import { avatarLabel,
  filterMembersByQuery, mentionedMemberIds, chooseRoleSelectedSpeaker, SerialTaskQueue,
  groupModeName,
  isPinnedToBottom,
  mentionQueryAt,
  normalizeMemberOrder,
  parseLastSession,
  sourceType,
  supportsVision,
  renderMarkdownLite, previewText, formatSessionTime, shouldShowTimeSep, contextNote, characterStatusDots, contextSourceSummary, buildQuotePrefix, commonModelsFor, clampFontScale, targetDimensions, replySnapshot, clampLanguage, detectLanguage, languageLabel, greetingFor, CHARACTER_TEMPLATES, templateById, normalizeTimestamps, dropGreetingOnly, providerSettingsChanged, isSendFailure, SEND_FAILURE_PREFIX, STOPPED_PLACEHOLDER, isUiPlaceholder, withoutUiPlaceholders } from "./domain";

describe("provider settings dirty tracking", () => {
  const saved = [{ id: "deepseek", name: "DeepSeek", api_url: "https://api.deepseek.com", default_model: "deepseek-v4-flash", enabled: true, has_api_key: true }];

  it("treats a draft restored to the saved values as clean", () => {
    expect(providerSettingsChanged(saved, [{ ...saved[0], api_key: "" }])).toBe(false);
  });

  it("detects editable changes and pending credential actions", () => {
    expect(providerSettingsChanged(saved, [{ ...saved[0], api_url: "https://example.invalid", api_key: "" }])).toBe(true);
    expect(providerSettingsChanged(saved, [{ ...saved[0], api_key: "draft" }])).toBe(true);
    expect(providerSettingsChanged(saved, [{ ...saved[0], api_key: "", clear_api_key: true }])).toBe(true);
  });

  it("clears a transient key edit when the field is emptied again", () => {
    expect(providerSettingsChanged(saved, [{ ...saved[0], api_key: "" }])).toBe(false);
  });
});

describe("frontend domain helpers", () => {
  it("preserves selected member speaking order", () =>
    expect(normalizeMemberOrder(["b", "a"], ["a", "b", "c"])).toEqual(["b", "a", "c"]));
  it("removes deselected members", () => expect(normalizeMemberOrder(["b", "a"], ["a"])).toEqual(["a"]));
  it("adds newly selected members at the end", () =>
    expect(normalizeMemberOrder(["b"], ["b", "a", "c"])).toEqual(["b", "a", "c"]));
  it("returns empty when nothing selected", () => expect(normalizeMemberOrder(["a", "b"], [])).toEqual([]));
  it("labels all group modes", () =>
    expect(["sequential", "random", "user_selected", "role_selected", "moderator"].map((x) => groupModeName(x as never))).toEqual([
      "大家轮着说",
      "谁先开口",
      "先听指定角色",
      "先回 @ 的人",
      "有人带节奏",
    ]));
  it("recognizes supported knowledge files", () => {
    expect(sourceType("a.JSON")).toBe("json");
    expect(sourceType("a.md")).toBe("markdown");
    expect(sourceType("a.txt")).toBe("txt");
    expect(sourceType("手册.PDF")).toBe("pdf");
  });
  it("treats .markdown as markdown", () => expect(sourceType("notes.markdown")).toBe("markdown"));
  it("defaults unknown extensions to txt", () => {
    expect(sourceType("data.csv")).toBe("txt");
    expect(sourceType("noext")).toBe("txt");
  });
  it("is case-insensitive for extensions", () => {
    expect(sourceType("A.Md")).toBe("markdown");
    expect(sourceType("B.Json")).toBe("json");
  });
});

describe("text avatars", () => {
  it("derives compact initials and discards pictographic legacy values", () => {
    expect(avatarLabel("Ada Lovelace", String.fromCodePoint(0x1f3ad))).toBe("AL");
    expect(avatarLabel("林默", String.fromCodePoint(0x1f465))).toBe("林默");
    expect(avatarLabel("角色", "AI")).toBe("AI");
  });
});

describe("vision capability", () => {
  it("defaults deepseek to no vision", () => {
    expect(supportsVision("deepseek-chat")).toBe(false);
    expect(supportsVision("deepseek-reasoner")).toBe(false);
    expect(supportsVision("deepseek-v4-flash")).toBe(false);
    expect(supportsVision("deepseek-v4-pro")).toBe(false);
  });
  // 与 intelligence.rs 的 vision_whitelist_opens_exactly_one_word_root_for_deepseek 同一批
  // 模型 id：整族 early-return 上开的口子宽度必须两端一致，否则界面上的「看不了图」
  // 圆点会和后端实际发出的请求对不上。刻意不写死具体型号 id——押的是「有 vision 就放行」。
  it("opens exactly one word root in the deepseek family default", () => {
    for (const model of [
      "deepseek-v4-flash-vision-exp",
      "DeepSeek-V4-Flash-Vision-Exp",
      "deepseek-vision",
      "deepseek-v5-vision-preview",
    ])
      expect(supportsVision(model), model).toBe(true);
    for (const model of ["deepseek-v3.2-exp", "deepseek-coder", "some-unknown-text-model", ""])
      expect(supportsVision(model), model).toBe(false);
  });
  it("whitelists common multimodal models", () => {
    expect(supportsVision("gpt-4o-mini")).toBe(true);
    expect(supportsVision("gemini-2.0-flash")).toBe(true);
    expect(supportsVision("qwen-vl-max")).toBe(true);
    expect(supportsVision("qwen-plus")).toBe(false);
  });
  // 与 intelligence.rs 的 vision_whitelist_covers_glm_v_and_omni_families 同一批模型 id：
  // 前后端判定必须一致，否则界面提示会和实际发出的请求对不上。
  it("covers GLM-*V and Omni families without hitting their text siblings", () => {
    for (const model of [
      "Qwen/Qwen3-VL-8B-Instruct",
      "Qwen/Qwen3-VL-30B-A3B-Thinking",
      "PaddlePaddle/PaddleOCR-VL-1.5",
      "zai-org/GLM-4.5V",
      "THUDM/glm-4v-9b",
      "Qwen/Qwen3-Omni-30B-A3B-Instruct",
      "Qwen/Qwen3-Omni-30B-A3B-Captioner",
    ])
      expect(supportsVision(model), model).toBe(true);
    for (const model of [
      "zai-org/GLM-4.5-Air",
      "zai-org/GLM-5.2",
      "THUDM/GLM-4-32B-0414",
      "THUDM/GLM-Z1-9B-0414",
      "Qwen/Qwen3-30B-A3B-Instruct-2507",
    ])
      expect(supportsVision(model), model).toBe(false);
  });
  // 与 intelligence.rs 的 vision_whitelist_covers_gpt5_family 同一批模型 id。
  it("covers the GPT-5 family without hitting gpt-4/image models", () => {
    for (const model of [
      "gpt-5",
      "gpt-5-2025-08-07",
      "gpt-5-mini",
      "gpt-5-nano",
      "gpt-5.4",
      "gpt-5.6",
      "gpt-5.6-sol",
    ])
      expect(supportsVision(model), model).toBe(true);
    for (const model of ["gpt-4", "gpt-3.5-turbo", "gpt-image-2", "text-embedding-3-large"])
      expect(supportsVision(model), model).toBe(false);
  });
});

describe("markdown lite", () => {
  it("escapes html and renders bold/code", () => {
    const html = renderMarkdownLite("hi **x** and `y` <script>");
    expect(html).toContain("<strong>x</strong>");
    expect(html).toContain('<code class="md-inline">y</code>');
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
  it("highlights @mentions", () => {
    expect(renderMarkdownLite("hey @Peter")).toContain('class="md-at"');
  });

  // 2026-08-22 的第三档评估：本来打算把这 62 行换成 marked + DOMPurify，量完决定不换
  // （理由记在 CHANGELOG）。既然要继续手写，它的安全性质就必须押住——原来只有 3 条测试，
  // 而且都是 `not.toContain("<script>")` 这种「点名黑名单」，换个 payload 就漏。
  //
  // 下面改成结构断言：转义器把用户输入里的 `<` 全变成 `&lt;`，所以输出里**残留的每一个裸
  // `<` 都必须来自模板**。把标签 token 全抠出来跟白名单比，等于一次性证明「没有 HTML 透传」，
  // 而不是逐个 payload 猜。
  const TEMPLATE_TAGS = new Set([
    '<div class="md-p">', '<div class="md-h1">', '<div class="md-h2">', '<div class="md-h3">',
    '<div class="md-li">', '<span class="md-at">', '<code class="md-inline">',
    '<pre class="md-code">', "<code>", "<strong>", "<em>", "<br>",
    "</div>", "</span>", "</code>", "</pre>", "</strong>", "</em>",
  ]);
  const tagsOf = (html: string) => html.match(/<[^>]*>/g) ?? [];

  it("任何输入都只能带出模板里那几个标签，标不出第二种属性", () => {
    const payloads = [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "<svg/onload=alert(1)>",
      '<iframe src="javascript:alert(1)"></iframe>',
      "**<b onclick='x'>粗</b>**",
      '# <a href="javascript:alert(1)">标题</a>',
      "- <style>body{display:none}</style>",
      "`<script>alert(1)</script>`",
      "```\n<script>alert(1)</script>\n```",
      '<div class="md-p" onmouseover="alert(1)">冒充自己人</div>',
      "@<img src=x onerror=alert(1)>",
      '*"><textarea>*',
    ];
    for (const p of payloads) {
      const html = renderMarkdownLite(p);
      const unknown = tagsOf(html).filter((t) => !TEMPLATE_TAGS.has(t));
      expect(unknown, `payload: ${p}`).toEqual([]);
    }
  });

  it("引号和 & 逐字转义，属性边界插不进去", () => {
    const html = renderMarkdownLite(`他说 "危险" 而且 'also' & <还有>`);
    expect(html).toContain("&quot;危险&quot;");
    expect(html).toContain("&#39;also&#39;");
    expect(html).toContain("&amp;");
    expect(html).toContain("&lt;还有&gt;");
    // 转义后的正文里不该再出现裸引号——出现就说明有个属性位漏了。
    expect(html.replace(/<[^>]*>/g, "")).not.toMatch(/["']/);
  });

  it("行内代码的占位符伪造不出来", () => {
    // 实现内部用 0x00 包一个序号当行内代码的占位符。用户要是自己打出这串，不能借此取到
    // codes 数组里不存在的下标（会渲染成字面量 undefined），也不能顶掉真代码。
    // NUL 不写字面量：源文件里塞真 0x00 会让 git 把整个文件当二进制。
    const NUL = String.fromCharCode(0);
    const html = renderMarkdownLite(`${NUL}0${NUL} 前面这串是假的 \`真的\``);
    expect(html).not.toContain("undefined");
    expect(html).toContain('<code class="md-inline">真的</code>');
    // 修之前这里是 2：假占位符顶到了 codes[0] 上，把「真的」又渲染了一遍。
    expect(tagsOf(html).filter((t) => t === '<code class="md-inline">')).toHaveLength(1);
    expect(html).toContain("前面这串是假的");
    // 下标越界的那一路：正文里没有任何行内代码，假占位符也不能变出一个来。
    const stray = renderMarkdownLite(`${NUL}9${NUL} 一句普通话`);
    expect(stray).not.toContain("undefined");
    expect(stray).not.toContain("md-inline");
    expect(stray).toContain("一句普通话");
  });

  it("围栏代码块里既不解析 markdown 也不解析 HTML", () => {
    const html = renderMarkdownLite("```\n<img src=x onerror=alert(1)>\n**不该加粗**\n```");
    expect(html).toContain('<pre class="md-code"><code>');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("**不该加粗**");
    expect(html).not.toContain("<strong>");
  });

  it("@ 提示只吃安全字符，撞上尖括号就收住", () => {
    const html = renderMarkdownLite("@阿甲<b>还有</b>");
    expect(html).toContain('<span class="md-at">@阿甲</span>');
    expect(html).toContain("&lt;b&gt;");
    expect(tagsOf(html).filter((t) => !TEMPLATE_TAGS.has(t))).toEqual([]);
  });
});

describe("v1.2 session and mention helpers", () => {
  it("parses last session json", () => {
    expect(parseLastSession(JSON.stringify({ type: "direct", id: "c1" }))).toEqual({ type: "direct", id: "c1" });
    expect(parseLastSession(JSON.stringify({ type: "group", id: "g1" }))).toEqual({ type: "group", id: "g1" });
    expect(parseLastSession("nope")).toBeNull();
    expect(parseLastSession(null)).toBeNull();
  });
  it("detects @query at cursor", () => {
    expect(mentionQueryAt("hello @Pe", 9)).toEqual({ start: 6, query: "Pe" });
    expect(mentionQueryAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQueryAt("no mention", 4)).toBeNull();
    expect(mentionQueryAt("a@b", 3)).toBeNull();
  });
  it("filters members by query", () => {
    const members = [{ name: "Peter" }, { name: "Brian" }, { name: "Lois" }];
    expect(filterMembersByQuery(members, "br").map((m) => m.name)).toEqual(["Brian"]);
    expect(filterMembersByQuery(members, "").length).toBe(3);
  });
  it("extracts generated @ targets in appearance order", () => {
    const members = [{ id: "p", name: "Peter" }, { id: "b", name: "Brian" }];
    expect(mentionedMemberIds("先 @Brian，再 @Peter", members)).toEqual(["b", "p"]);
  });
  it("hands role-selected turns to the first valid non-self mention", () => {
    const members = [{ id: "p", name: "Peter" }, { id: "b", name: "Brian" }];
    expect(chooseRoleSelectedSpeaker("p", "@Brian 你接着说", members, "p")).toBe("b");
    expect(chooseRoleSelectedSpeaker("b", "@Peter 我继续", members, "p")).toBe("b");
    expect(chooseRoleSelectedSpeaker("p", "没有点名", members, "p")).toBe("p");
    expect(chooseRoleSelectedSpeaker("p", "@Brian 然后 @Peter", members, "p")).toBe("b");
  });
  it("continues serialized persistence after a failed write", async () => {
    const queue = new SerialTaskQueue();
    const order: string[] = [];
    const failed = queue.enqueue(async () => { order.push("failed"); throw new Error("disk busy"); });
    const recovered = queue.enqueue(async () => { order.push("recovered"); });
    await expect(failed).rejects.toThrow("disk busy");
    await recovered;
    expect(order).toEqual(["failed", "recovered"]);
  });
  it("detects pinned scroll position", () => {
    expect(isPinnedToBottom({ scrollTop: 952, scrollHeight: 1000, clientHeight: 40 })).toBe(true);
    expect(isPinnedToBottom({ scrollTop: 100, scrollHeight: 1000, clientHeight: 40 })).toBe(false);
  });
});


describe("session preview helpers", () => {
  it("previews and truncates", () => {
    expect(previewText("  hello   world  ")).toBe("hello world");
    expect(previewText("x" + "y".repeat(40)).endsWith("…")).toBe(true);
  });
  it("time sep by gap", () => {
    expect(shouldShowTimeSep(100, 200)).toBe(false);
    expect(shouldShowTimeSep(100, 500)).toBe(true);
    expect(shouldShowTimeSep(undefined, 10)).toBe(true);
  });
  it("formats session time", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(formatSessionTime(now)).toMatch(/\d/);
  });
  it("context note only when summary used", () => {
    expect(contextNote({ summary_used: true })).toBe("较早内容已摘要");
    expect(contextNote({ summary_used: false })).toBe("");
    expect(contextNote(null)).toBe("");
    expect(contextNote()).toBe("");
  });
  it("status dots: setup problem crowds out the rest", () =>
    expect(characterStatusDots({ configured: false, vision: true, memoryEnabled: true }).map((d) => d.kind)).toEqual(["setup"]));
  it("status dots: vision + memory when configured", () =>
    expect(characterStatusDots({ configured: true, vision: false, memoryEnabled: true }).map((d) => d.kind)).toEqual(["vision", "memory"]));
  it("status dots: none when configured, vision-capable, memory off", () =>
    expect(characterStatusDots({ configured: true, vision: true, memoryEnabled: false })).toEqual([]));
  it("context sources summary lists only non-zero hits", () => {
    expect(contextSourceSummary({ memory_hits: 2, knowledge_hits: 3 })).toBe("记忆 2 条 · 资料 3 段");
    expect(contextSourceSummary({ memory_hits: 0, knowledge_hits: 1 })).toBe("资料 1 段");
    expect(contextSourceSummary({ memory_hits: 0, knowledge_hits: 0 })).toBe("");
    expect(contextSourceSummary(null)).toBe("");
  });
  it("quote prefix condenses one line", () => {
    expect(buildQuotePrefix("我", "你好世界")).toBe("> 我：你好世界\n");
    expect(buildQuotePrefix("Brian", "").startsWith("> Brian：【图片】")).toBe(true);
    expect(buildQuotePrefix("我", "x".repeat(60), 10).endsWith("…\n")).toBe(true);
  });
  it("common model chips: preset for known providers, default fallback for custom", () => {
    expect(commonModelsFor("deepseek")).toEqual(["deepseek-v4-flash", "deepseek-v4-pro"]);
    expect(commonModelsFor("custom", "my-model")).toEqual(["my-model"]);
    expect(commonModelsFor("openai", "gpt-4o-mini")[0]).toBe("gpt-4o-mini");
    expect(commonModelsFor("unknown")).toEqual([]);
  });
  it("inline code content is not re-parsed by markdown", () => {
    const html = renderMarkdownLite("`a**b**c` 和 `x@y`");
    expect(html).toContain("a**b**c");
    expect(html).not.toContain("<strong>");
    expect(html).toContain("x@y");
    expect(html).not.toContain("md-at");
  });
  it("font scale clamps to known steps, defaults to medium", () => {
    expect(clampFontScale("small")).toBe("small");
    expect(clampFontScale("large")).toBe("large");
    expect(clampFontScale("huge")).toBe("medium");
    expect(clampFontScale(null)).toBe("medium");
    expect(clampFontScale(undefined)).toBe("medium");
  });
  it("scales oversized images down within bounds, leaves small ones", () => {
    expect(targetDimensions(800, 600)).toEqual({ w: 800, h: 600 });
    expect(targetDimensions(1568, 1000)).toEqual({ w: 1568, h: 1000 });
    const big = targetDimensions(3200, 1600);
    expect(Math.max(big.w, big.h)).toBe(1568);
    expect(big.w).toBe(2 * big.h);
    expect(targetDimensions(0, 0)).toEqual({ w: 0, h: 0 });
  });

  it("snapshots a reply with a condensed preview", () => {
    expect(replySnapshot("Peter", "这是一条很长的消息还是一样")).toEqual({ author: "Peter", preview: "这是一条很长的消息还是一样" });
  });
  it("clamps language to known values, defaulting to Chinese", () => {
    expect(clampLanguage("zh")).toBe("zh");
    expect(clampLanguage("en")).toBe("en");
    expect(clampLanguage("follow")).toBe("follow");
    expect(clampLanguage("fr")).toBe("zh");
    expect(clampLanguage(null)).toBe("zh");
    expect(clampLanguage(undefined)).toBe("zh");
  });
  it("labels each language", () => {
    expect(languageLabel("zh")).toBe("中文");
    expect(languageLabel("en")).toBe("English");
    expect(languageLabel("follow")).toBe("跟随我");
  });
  it("detects the user language for follow mode", () => {
    expect(detectLanguage("Hello Peter, how are you?")).toBe("en");
    expect(detectLanguage("今天天气真好，我们出去走走吧")).toBe("zh");
    expect(detectLanguage("你好 Hi there")).toBe("zh");
    expect(detectLanguage("")).toBe("zh");
    expect(detectLanguage("  ")).toBe("zh");
  });
  it("uses the built-in Chinese greeting for defaults in Chinese", () => {
    expect(greetingFor({ id: "peter", greeting: "English hello" }, "zh")).toContain("嘿嘿");
    expect(greetingFor({ id: "brian", greeting: "Oh, uh, hey." }, "zh")).toContain("布莱恩");
  });
  it("provides usable character templates with defaults", () => {
    expect(CHARACTER_TEMPLATES.length).toBeGreaterThan(0);
    const t = CHARACTER_TEMPLATES[0];
    expect(t.name.length).toBeGreaterThan(0);
    expect(t.system_prompt.length).toBeGreaterThan(0);
    expect(t.persona).toBeGreaterThanOrEqual(0);
    expect(t.context_budget).toBeGreaterThan(0);
    expect(CHARACTER_TEMPLATES.every((x) => x.id && x.greeting)).toBe(true);
  });
  it("looks up templates by id", () => {
    expect(templateById("tpl-zhiyou")?.name).toBe("毒舌闺蜜");
    expect(templateById("nope")).toBeUndefined();
  });
  it("keeps the stored greeting for non-built-in or non-Chinese", () => {
    expect(greetingFor({ id: "custom", greeting: "Salut!" }, "zh")).toBe("Salut!");
    expect(greetingFor({ id: "peter", greeting: "English hello" }, "en")).toBe("English hello");    expect(greetingFor({ id: "peter", greeting: "English hello" }, "follow")).toContain("嘿嘿");
    expect(greetingFor({ id: "custom", greeting: "Salut!" }, "follow")).toBe("Salut!");
    expect(greetingFor({ id: "peter", greeting: "" }, "zh")).toContain("嘿嘿");
  });

  it("认失败发送只看前缀，且生产方与判定方共用同一个常量", () => {
    // 这条盯的是「同一个字符串在三处必须逐字一致」：`main.ts` 用 SEND_FAILURE_PREFIX
    // 拼文案，两处渲染点用 isSendFailure 判定。前缀改了这里会红。
    expect(isSendFailure({ role: "assistant", content: SEND_FAILURE_PREFIX + "Error: x" })).toBe(true);
    // 用户自己打出同样的字不算失败——红气泡与「重试」是助手侧的东西
    expect(isSendFailure({ role: "user", content: SEND_FAILURE_PREFIX + "Error: x" })).toBe(false);
    // 只认前缀，不认包含：模型正常回复里提到这四个字不该变成红气泡
    expect(isSendFailure({ role: "assistant", content: "刚才那次" + SEND_FAILURE_PREFIX + "了" })).toBe(false);
    expect(isSendFailure({ role: "assistant", content: "" })).toBe(false);
    expect(isSendFailure({ role: "assistant" })).toBe(false);
  });

  it("界面占位只认这两种，且只认助手侧的整句相等", () => {
    // `isUiPlaceholder` 是「不落盘、不上行」这条规则的唯一判定点，所以它的边界要卡死：
    // 宁可漏掉一条占位（用户多看到一句怪话），也不能误判一句真回复（那是**丢用户数据**）。
    expect(isUiPlaceholder({ role: "assistant", content: SEND_FAILURE_PREFIX + "Error: x" })).toBe(true);
    expect(isUiPlaceholder({ role: "assistant", content: STOPPED_PLACEHOLDER })).toBe(true);
    // 用户自己把这两句打出来，那就是用户说的话，必须留着
    expect(isUiPlaceholder({ role: "user", content: STOPPED_PLACEHOLDER })).toBe(false);
    expect(isUiPlaceholder({ role: "user", content: SEND_FAILURE_PREFIX + "Error: x" })).toBe(false);
    // 「已停止」只认整句相等：模型正常回复里出现这四个字不能被当成占位删掉
    expect(isUiPlaceholder({ role: "assistant", content: "他" + STOPPED_PLACEHOLDER + "了" })).toBe(false);
    expect(isUiPlaceholder({ role: "assistant", content: STOPPED_PLACEHOLDER + "。" })).toBe(false);
    // 空回复不是占位：流式还没写完的那条气泡就是空的，它不该被过滤掉
    expect(isUiPlaceholder({ role: "assistant", content: "" })).toBe(false);
    expect(isUiPlaceholder({ role: "assistant" })).toBe(false);
  });

  it("过滤占位只删占位：其余每条原样保留，顺序不动，原数组不变", () => {
    const history = [
      { role: "user", content: "喂" },
      { role: "assistant", content: SEND_FAILURE_PREFIX + "Error: connection refused" },
      { role: "user", content: "再试" },
      { role: "assistant", content: STOPPED_PLACEHOLDER },
      { role: "assistant", content: "这次我说完了" },
    ];
    const out = withoutUiPlaceholders(history);
    expect(out.map((m) => m.content)).toEqual(["喂", "再试", "这次我说完了"]);
    // 返回的是同一批对象，不是拷贝：`persistDirect` 随后还要 `cloneHistory` 一次，
    // 这里再拷一遍等于白拷；而且引用相同保证没有字段在过滤时被悄悄丢掉。
    expect(out[0]).toBe(history[0]);
    expect(out[1]).toBe(history[2]);
    expect(out[2]).toBe(history[4]);
    // 内存里那份必须原封不动——红气泡与「重试」就靠它
    expect(history.length).toBe(5);
    expect(withoutUiPlaceholders([])).toEqual([]);
  });

  it("停止占位与失败前缀是两个不同的字符串，谁都不是谁的前缀", () => {
    // 两个常量各有一处生产方（`main.ts`）与一处判定方（`isUiPlaceholder`），
    // 改任一个字符串都等于改行为。顺手钉住它们互不包含，免得将来把
    // `isSendFailure` 的前缀判定套到「已停止」上去。
    expect(STOPPED_PLACEHOLDER).toBe("（已停止）");
    expect(SEND_FAILURE_PREFIX).toBe("发送失败：");
    expect(isSendFailure({ role: "assistant", content: STOPPED_PLACEHOLDER })).toBe(false);
  });

  it("normalizes legacy millisecond timestamps to seconds", () => {
    const out = normalizeTimestamps([{ role: "assistant", content: "hi", ts: 1784175370630 }]);
    expect(out[0].ts).toBe(1784175370);
    expect(out[0].ts).toBeLessThan(2e9);
  });
  it("keeps already-second timestamps untouched", () => {
    const out = normalizeTimestamps([{ role: "user", content: "hi", ts: 1784175370 }]);
    expect(out[0].ts).toBe(1784175370);
  });
  it("drops a conversation that only holds the greeting", () => {
    const out = dropGreetingOnly([{ role: "assistant", content: "Hello", ts: 1 }], ["Hello"]);
    expect(out).toEqual([]);
  });
  it("keeps a legitimate assistant-only history", () => {
    const out = dropGreetingOnly([{ role: "assistant", content: "这是后续留下的回答", ts: 1 }], ["Hello"]);
    expect(out).toHaveLength(1);
  });
  it("keeps a conversation once the user has spoken", () => {
    const out = dropGreetingOnly([{ role: "assistant", content: "Hello", ts: 1 }, { role: "user", content: "hi", ts: 2 }]);
    expect(out.length).toBe(2);
  });


});
