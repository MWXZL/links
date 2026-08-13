import { describe, expect, it } from "vitest";
import { BUILTIN_EMOJIS,
  containsBuiltinEmoji,
  expandBuiltinEmojis,
  filterMembersByQuery,
  groupModeName,
  isPinnedToBottom,
  mentionQueryAt,
  normalizeEmoji,
  normalizeMemberOrder,
  parseLastSession,
  sourceType,
  supportsVision,
  renderMarkdownLite, previewText, formatSessionTime, shouldShowTimeSep, contextNote, characterStatusDots, contextSourceSummary, buildQuotePrefix, commonModelsFor, searchConversation, renderEmojiTags, clampFontScale, targetDimensions, toggleReaction, replySnapshot, reactionSummary, clampLanguage, detectLanguage, languageLabel, greetingFor, CHARACTER_TEMPLATES, templateById, normalizeTimestamps, dropGreetingOnly } from "./domain";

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

describe("builtin emoji expansion", () => {
  it("has a fixed catalog of common emoticons", () => {
    expect(BUILTIN_EMOJIS.length).toBeGreaterThanOrEqual(20);
    expect(new Set(BUILTIN_EMOJIS.map((x) => x.emoji)).size).toBe(BUILTIN_EMOJIS.length);
    expect(new Set(BUILTIN_EMOJIS.map((x) => x.name)).size).toBe(BUILTIN_EMOJIS.length);
  });
  it("expands catalog emoji to readable labels for models", () => {
    expect(expandBuiltinEmojis("今天开心😊")).toBe("今天开心[表情:笑脸]");
    expect(expandBuiltinEmojis("👍很好")).toBe("[表情:点赞]很好");
    expect(expandBuiltinEmojis("😂😭")).toBe("[表情:大笑][表情:大哭]");
  });
  it("leaves unknown emoji and plain text unchanged", () => {
    expect(expandBuiltinEmojis("hello 🐸 world")).toBe("hello 🐸 world");
    expect(expandBuiltinEmojis("没有表情")).toBe("没有表情");
  });
  it("normalizes variation selectors for heart", () => {
    expect(normalizeEmoji("❤️")).toBe(normalizeEmoji("❤"));
    expect(expandBuiltinEmojis("我❤你")).toBe("我[表情:爱心]你");
    expect(expandBuiltinEmojis("我❤️你")).toBe("我[表情:爱心]你");
  });
  it("detects catalog presence", () => {
    expect(containsBuiltinEmoji("hi 😊")).toBe(true);
    expect(containsBuiltinEmoji("hi 🐸")).toBe(false);
  });
});

describe("vision capability", () => {
  it("defaults deepseek to no vision", () => {
    expect(supportsVision("deepseek-chat")).toBe(false);
    expect(supportsVision("deepseek-reasoner")).toBe(false);
  });
  it("whitelists common multimodal models", () => {
    expect(supportsVision("gpt-4o-mini")).toBe(true);
    expect(supportsVision("gemini-2.0-flash")).toBe(true);
    expect(supportsVision("qwen-vl-max")).toBe(true);
    expect(supportsVision("qwen-plus")).toBe(false);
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
    expect(commonModelsFor("deepseek")).toContain("deepseek-chat");
    expect(commonModelsFor("custom", "my-model")).toEqual(["my-model"]);
    expect(commonModelsFor("openai", "gpt-4o-mini")[0]).toBe("gpt-4o-mini");
    expect(commonModelsFor("unknown")).toEqual([]);
  });
  it("cross-session search finds content and builds a centered snippet", () => {
    expect(searchConversation("你好世界\n今天天气不错", "天气")).not.toBeNull();
    expect(searchConversation("你好世界\n今天天气不错", "天气")!.count).toBe(1);
    expect(searchConversation("红茶\n红茶\n绿茶", "红茶")!.count).toBe(2);
    expect(searchConversation("hello WORLD", "world")).not.toBeNull();
    expect(searchConversation("无关内容", "缺失")).toBeNull();
    expect(searchConversation("任意", "")).toBeNull();
  });
  it("search snippet adds ellipses around a mid-string hit", () => {
    const long = "x".repeat(40) + "命中" + "y".repeat(40);
    const r = searchConversation(long, "命中")!;
    expect(r.snippet.startsWith("…")).toBe(true);
    expect(r.snippet.endsWith("…")).toBe(true);
    expect(r.snippet).toContain("命中");
  });
  it("emoji tags render back to emoji, unknown names untouched", () => {
    expect(renderEmojiTags("今天[表情:笑脸]")).toBe("今天😊");
    expect(renderEmojiTags("[表情:点赞]很好[表情:爱心]")).toBe("👍很好❤️");
    expect(renderEmojiTags("[表情:不存在的]")).toBe("[表情:不存在的]");
    expect(renderEmojiTags("纯文字")).toBe("纯文字");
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

  it("toggles a brand-new reaction on as mine", () => {
    expect(toggleReaction([], "👍")).toEqual([{ emoji: "👍", count: 1, mine: true }]);
  });
  it("turning my reaction off drops the chip when count is 1", () => {
    expect(toggleReaction([{ emoji: "👍", count: 1, mine: true }], "👍")).toEqual([]);
  });
  it("turning my reaction off without removing others keeps the chip", () => {
    expect(toggleReaction([{ emoji: "👍", count: 2, mine: true }], "👍")).toEqual([{ emoji: "👍", count: 1, mine: false }]);
  });
  it("adding a reaction others already made increments count and marks mine", () => {
    expect(toggleReaction([{ emoji: "😂", count: 3, mine: false }], "😂")).toEqual([{ emoji: "😂", count: 4, mine: true }]);
  });
  it("keeps unrelated reactions untouched", () => {
    const out = toggleReaction([{ emoji: "⭐", count: 1, mine: false }], "👍");
    expect(out).toContainEqual({ emoji: "⭐", count: 1, mine: false });
    expect(out).toContainEqual({ emoji: "👍", count: 1, mine: true });
  });
  it("builds a compact reaction summary", () => {
    expect(reactionSummary([{ emoji: "👍", count: 1, mine: true }, { emoji: "😂", count: 4, mine: false }])).toBe("👍 😂4");
    expect(reactionSummary(null)).toBe("");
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
    expect(CHARACTER_TEMPLATES.every((x) => x.id && x.avatar && x.greeting)).toBe(true);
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
    const out = dropGreetingOnly([{ role: "assistant", content: "Hello", ts: 1 }]);
    expect(out).toEqual([]);
  });
  it("keeps a conversation once the user has spoken", () => {
    const out = dropGreetingOnly([{ role: "assistant", content: "Hello", ts: 1 }, { role: "user", content: "hi", ts: 2 }]);
    expect(out.length).toBe(2);
  });


});
