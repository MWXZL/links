import type { AiProvider, GroupChat } from "./types";

export type ProviderDraft = Pick<AiProvider, "id" | "name" | "api_url" | "default_model" | "enabled"> & {
  api_key?: string;
  clear_api_key?: boolean;
};

export function providerSettingsChanged(snapshot: AiProvider[], drafts: ProviderDraft[]): boolean {
  if (snapshot.length !== drafts.length) return true;
  return drafts.some((draft, index) => {
    const saved = snapshot[index];
    if (!saved) return true;
    return draft.id !== saved.id ||
      draft.name !== saved.name ||
      draft.api_url !== saved.api_url ||
      draft.default_model !== saved.default_model ||
      draft.enabled !== saved.enabled ||
      Boolean(draft.api_key?.trim()) ||
      Boolean(draft.clear_api_key);
  });
}

/** Build a compact text avatar and discard pictographic legacy avatar values. */
export function avatarLabel(name: string, saved?: string | null): string {
  const letters = Array.from((saved || "").trim()).filter((char) => /[\p{L}\p{N}]/u.test(char)).slice(0, 2).join("");
  if (letters) return letters.toLocaleUpperCase();
  const words = (name || "").trim().split(/\s+/).filter(Boolean);
  const initials = words.length > 1 ? words.slice(0, 2).map((word) => Array.from(word)[0] || "").join("") : Array.from(words[0] || "角").slice(0, 2).join("");
  return initials.toLocaleUpperCase() || "角";
}

export function groupModeName(v: GroupChat["speaking_mode"]): string {
  return ({ sequential: "大家轮着说", random: "谁先开口", user_selected: "先听指定角色", role_selected: "先回 @ 的人", moderator: "有人带节奏" })[v];
}

export function normalizeMemberOrder(current: string[], selected: string[]): string[] {
  return [...current.filter((x) => selected.includes(x)), ...selected.filter((x) => !current.includes(x))];
}

export function sourceType(name: string): "json" | "markdown" | "pdf" | "txt" {
  const n = name.toLowerCase();
  return n.endsWith(".json") ? "json" : /\.(md|markdown)$/.test(n) ? "markdown" : n.endsWith(".pdf") ? "pdf" : "txt";
}

/** Conservative client-side mirror of backend vision whitelist (DeepSeek = 仅标了 vision 的型号). */
export function supportsVision(model: string): boolean {
  const m = (model || "").toLowerCase();
  // DeepSeek 整族默认无视觉，唯一例外是官方标了 vision 的型号（deepseek-v4-flash-vision-exp）；
  // 不写专门词根，让它落到下面通用的 "vision" 上。与后端 early-return 逐字对齐。
  if (!m || (m.includes("deepseek") && !m.includes("vision"))) return false;
  // 与 intelligence.rs 的 supports_vision 逐项对齐，改一边必须改另一边。
  return ["gpt-4o","gpt-4.1","gpt-4-turbo","gpt-4-vision","gpt-5","o1","o3","o4","gemini","claude-3","claude-4","claude-sonnet","claude-opus","claude-haiku","qwen-vl","qwen2-vl","qwen2.5-vl","qvq","llava","glm-4v","glm-4.1v","glm-4.5v","-omni","vision","-vl-","-vl","vl-"].some((n) => m.includes(n));
}

/** HTML 转义：拼标记时唯一的出口。
 *
 *  原来这份逐字相同的实现有两处——这里一份（长在 renderMarkdownLite 里面）、ui/dom.ts
 *  一份。两份都对，但危险的不是「现在不一致」而是「可以各自改」：谁把一处收紧了，另一处
 *  会安静地留在旧强度上。所以并成一份放在下层，ui/dom.ts 从这里再导出，调用点一个都不用动。 */
export const esc = (v: string) =>
  v.replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!));

/** Lightweight markdown for chat bubbles (no HTML pass-through). */
export function renderMarkdownLite(src: string): string {
  // 0x00 是下面行内代码的占位符字符，先把用户输入里的清掉：不清的话，正文里打一串
  // 0x00+数字+0x00 就能顶到 codes 的下标上，凭空多渲染一个行内代码块（下标越界时更直接
  // 渲染出字面量 undefined）。
  const lines = src.replace(/\u0000/g, "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeBuf: string[] = [];
  const flushCode = () => {
    if (!inCode) return;
    out.push(`<pre class="md-code"><code>${esc(codeBuf.join("\n"))}</code></pre>`);
    codeBuf = [];
    inCode = false;
  };
  const inline = (t: string) => {
    let s = esc(t);
    // 行内代码先抽成占位符，避免其内容被后面的粗体/斜体/@ 正则二次解析。
    const codes: string[] = [];
    s = s.replace(/`([^`]+)`/g, (_m, c: string) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/(@|＠)([\p{L}\p{N}_·\-]{1,32})/gu, '<span class="md-at">$1$2</span>');
    s = s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `<code class="md-inline">${codes[Number(i)]}</code>`);
    return s;
  };
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (inCode) flushCode();
      else {
        inCode = true;
        codeBuf = [];
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    if (/^###\s+/.test(line)) {
      out.push(`<div class="md-h3">${inline(line.replace(/^###\s+/, ""))}</div>`);
      continue;
    }
    if (/^##\s+/.test(line)) {
      out.push(`<div class="md-h2">${inline(line.replace(/^##\s+/, ""))}</div>`);
      continue;
    }
    if (/^#\s+/.test(line)) {
      out.push(`<div class="md-h1">${inline(line.replace(/^#\s+/, ""))}</div>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      out.push(`<div class="md-li">• ${inline(line.replace(/^\s*[-*]\s+/, ""))}</div>`);
      continue;
    }
    if (line.trim() === "") {
      out.push("<br>");
      continue;
    }
    out.push(`<div class="md-p">${inline(line)}</div>`);
  }
  flushCode();
  return out.join("");
}

export type LastSession = { type: "direct" | "group"; id: string };
export const LAST_SESSION_KEY = "ct-last-session-v1";

export function parseLastSession(raw: string | null): LastSession | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as LastSession;
    if ((v.type === "direct" || v.type === "group") && typeof v.id === "string" && v.id) return v;
  } catch {
    /* ignore */
  }
  return null;
}

/** Persisted UI font size. Three fixed steps keep the layout safe at extremes (v1.4.3). */
export const FONT_SCALE_KEY = "ct-font-scale-v1";
export type FontScale = "small" | "medium" | "large";
const FONT_SCALES: FontScale[] = ["small", "medium", "large"];

/** Normalize any stored/incoming value to a known font-scale step, defaulting to medium. */
export function clampFontScale(v: string | null | undefined): FontScale {
  return FONT_SCALES.includes(v as FontScale) ? (v as FontScale) : "medium";
}

/** Detect incomplete @mention at cursor for autocomplete. */
export function mentionQueryAt(text: string, cursor: number): { start: number; query: string } | null {
  const left = text.slice(0, Math.max(0, cursor));
  const m = left.match(/(^|[\s，。！？、,.!?])([@＠])([\p{L}\p{N}_·\-]*)$/u);
  if (!m || m.index === undefined) return null;
  const atIndex = m.index + m[1].length;
  return { start: atIndex, query: m[3] ?? "" };
}

export function filterMembersByQuery<T extends { name: string }>(members: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return members.slice(0, 8);
  return members.filter((m) => m.name.toLowerCase().includes(q)).slice(0, 8);
}

/** Extract @ targets from a generated role reply in appearance order. */
export function mentionedMemberIds(text: string, members: { id: string; name: string }[]): string[] {
  const hits: { pos: number; id: string }[] = [];
  const ranked = [...members].sort((a, b) => b.name.length - a.name.length);
  for (const member of ranked) {
    for (const needle of [`@${member.name}`, `＠${member.name}`]) {
      const pos = text.indexOf(needle);
      if (pos >= 0 && !hits.some((hit) => hit.id === member.id)) hits.push({ pos, id: member.id });
    }
  }
  return hits.sort((a, b) => a.pos - b.pos).map((hit) => hit.id);
}

/** In role-selected mode, a generated self-mention is not a handoff. */
export function chooseRoleSelectedSpeaker(
  fallbackId: string,
  text: string,
  members: { id: string; name: string }[],
  currentId: string,
): string {
  const first = mentionedMemberIds(text, members)[0];
  return first && first !== currentId ? first : fallbackId;
}

/** Serialize writes while keeping each caller's own rejection observable. */
export class SerialTaskQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue(task: () => Promise<void>): Promise<void> {
    const result = this.tail.then(task, task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/** True when the message list is already stuck near the bottom. */
export function isPinnedToBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }, threshold = 48): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

/** One-line sidebar / list preview from free text. */
export function previewText(text: string, max = 28): string {
  const t = (text || "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Humanize relative session time for list sublines. */
export function formatSessionTime(ts?: number): string {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  const yday = new Date(now);
  yday.setDate(now.getDate() - 1);
  if (d.toDateString() === yday.toDateString()) return "昨天";
  return d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

/** Whether to show a centered time separator between two messages. */
export function shouldShowTimeSep(prevTs?: number, nextTs?: number, gapSec = 300): boolean {
  if (!nextTs) return false;
  if (!prevTs) return true;
  return nextTs - prevTs >= gapSec;
}

/**
 * Low-key, non-intrusive header note derived from a context preview.
 * Returns "" when there is nothing worth surfacing (the default, quiet case).
 */
export function contextNote(preview?: { summary_used?: boolean } | null): string {
  if (!preview) return "";
  return preview.summary_used ? "较早内容已摘要" : "";
}

/** A small sidebar status marker for a character. */
export interface CharacterStatusDot {
  kind: "setup" | "vision" | "memory";
  label: string;
}

/**
 * Compute the low-key status dots shown next to a character in the sidebar.
 * - `setup`: the bound provider is not usable yet (highest priority, warns).
 * - `vision`: the model cannot see images.
 * - `memory`: long-term memory is on.
 * Order is deliberate: a setup problem crowds out the informational dots.
 */
export function characterStatusDots(state: {
  configured: boolean;
  vision: boolean;
  memoryEnabled: boolean;
}): CharacterStatusDot[] {
  if (!state.configured) return [{ kind: "setup", label: "需要配置接口" }];
  const dots: CharacterStatusDot[] = [];
  if (!state.vision) dots.push({ kind: "vision", label: "看不了图" });
  if (state.memoryEnabled) dots.push({ kind: "memory", label: "记忆开启" });
  return dots;
}

/**
 * One-line summary of which context sources fed a reply (v1.3.3).
 * Returns "" when nothing was used, so the collapsible detail stays hidden
 * by default and only appears when there's something worth showing.
 */
export function contextSourceSummary(hits?: { memory_hits?: number; knowledge_hits?: number } | null): string {
  if (!hits) return "";
  const parts: string[] = [];
  if (hits.memory_hits && hits.memory_hits > 0) parts.push(`记忆 ${hits.memory_hits} 条`);
  if (hits.knowledge_hits && hits.knowledge_hits > 0) parts.push(`资料 ${hits.knowledge_hits} 段`);
  return parts.join(" · ");
}

/**
 * Build a quote prefix from an existing message, to prepend in the composer
 * when the user replies to a specific line (v1.3.4). One condensed line, so
 * long or multi-line messages don't flood the input.
 */
export function buildQuotePrefix(who: string, text: string, max = 40): string {
  const body = previewText(text || "【图片】", max);
  return `> ${who}：${body}\n`;
}

/** Snapshot of a replied-to message, kept verbatim so edits/deletes don't break the echoed quote. */
export function replySnapshot(author: string, text: string, max = 40): { author: string; preview: string } {
  return { author, preview: previewText(text || "【图片】", max) };
}

/** Common model-id suggestions per provider, shown as one-tap chips (v1.3.1). */
const COMMON_MODELS: Record<string, string[]> = {
  deepseek: ["deepseek-v4-flash", "deepseek-v4-pro"],
  openai: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "o3-mini"],
  gemini: ["gemini-2.0-flash", "gemini-1.5-pro", "gemini-1.5-flash"],
  moonshot: ["moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k"],
  qwen: ["qwen-plus", "qwen-max", "qwen-vl-max"],
  siliconflow: ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen2.5-72B-Instruct"],
};

/**
 * Suggested model ids for a provider, as chips in the character editor.
 * Falls back to the provider's own default model when we have no preset,
 * so custom providers still surface their configured model as one chip.
 */
export function commonModelsFor(providerId: string, defaultModel?: string): string[] {
  const preset = COMMON_MODELS[providerId] ?? [];
  const chips = [...preset];
  const dm = (defaultModel || "").trim();
  if (dm && !chips.includes(dm)) chips.unshift(dm);
  return chips;
}

/**
 * Scaled-down dimensions that fit within `max` on the longer edge, preserving
 * aspect ratio (v1.4.5 image compression). Images already within bounds are
 * returned unchanged, so small images are never upscaled.
 */
export function targetDimensions(w: number, h: number, max = 1568): { w: number; h: number } {
  if (w <= 0 || h <= 0) return { w, h };
  const longer = Math.max(w, h);
  if (longer <= max) return { w, h };
  const scale = max / longer;
  return { w: Math.round(w * scale), h: Math.round(h * scale) };
}
/**
 * Conversation language for character replies (v1.5). The app UI is Chinese;
 * characters follow this setting so the chat no longer mixes Chinese UI with
 * English-only characters.
 */
export type ChatLanguage = "zh" | "en" | "follow";

export const CHAT_LANGUAGE_KEY = "chat-language";

export const CHAT_LANGUAGES: { id: ChatLanguage; label: string }[] = [
  { id: "zh", label: "中文" },
  { id: "en", label: "English" },
  { id: "follow", label: "跟随我" },
];

/** Coerce any stored value to a known language; anything unknown defaults to Chinese. */
export function clampLanguage(v: string | null | undefined): ChatLanguage {
  return v === "en" || v === "follow" ? v : "zh";
}

/** Human label for a language id. */
export function languageLabel(v: ChatLanguage): string {
  return CHAT_LANGUAGES.find((l) => l.id === v)?.label ?? "中文";
}

/**
 * For "follow" mode, resolve a concrete language from the user's message.
 * Uses the share of CJK characters so Chinese input maps to zh, anything else
 * to en — this gives the model an explicit target instead of guessing.
 */
export function detectLanguage(text: string): "zh" | "en" {
  if (!text || !text.trim()) return "zh";
  const cjk = (text.match(/[\u3000-\u9fff\u3400-\u4dbf]/g) || []).length;
  return cjk / text.length >= 0.15 ? "zh" : "en";
}

/**
 * Built-in characters ship with English greetings; when the conversation is in
 * Chinese we show a translated opening so the first bubble matches the chosen
 * language. Non-built-in characters keep their own stored greeting (the model
 * takes over in the chosen language from the first user message onward).
 */
const BUILTIN_ZH_GREETING: Record<string, string> = {
  peter: "嘿嘿嘿嘿！哎哟，老兄，你好！洛伊带着孩子们出去了，我总算能偷会儿懒。你是遇到啥事了？",
  joe: "你好。我是乔·斯旺森，葵好城警局的。别在意这把轮椅——真碰上嫌犯，我照样能放倒他。有什么需要？",
  quagmire: "嘿嘿！哎呀，邻居你好。格伦·奎格迈尔，航空公司飞行员，热爱生活，也是你最新的坏主意。今天是什么日子？",
  cleveland: "你好啊，朋友。我是克利夫兰·布朗。就慢慢悠悠享受日子。今天我能为你做点什么？",
  brian: "哦，呃，嗨。我是布莱恩·格里芬。别在意什么会说话的狗——我这一整天都在点评别人的品味、重写同一本小说。出什么事了？",
};

export function greetingFor(c: { id: string; greeting?: string }, lang: ChatLanguage): string {
  // 开场白出现在用户发消息之前：中文与「跟随我」都默认用中文（跟随我没法在开场检测语言）。
  if (lang === "zh" || lang === "follow") {
    const zh = BUILTIN_ZH_GREETING[c.id];
    if (zh) return zh;
  }
  return c.greeting?.trim() || "你好！";
}

/** Legacy builds persisted message timestamps in milliseconds; normalize to seconds. */
export function normalizeTimestamps<T extends { ts?: number }>(history: T[]): T[] {
  return (history || []).map((m) => {
    const ts = typeof m.ts === "number" && m.ts > 1e12 ? Math.floor(m.ts / 1000) : m.ts;
    return ts === m.ts ? m : { ...m, ts };
  });
}

/**
 * 单聊发送失败时写进气泡正文的前缀。
 *
 * **这句文案是发送失败这件事的唯一载体**，不是装饰。`ChatMessage` 上曾经还有个
 * `error?:boolean`，但它没参与渲染：Rust 侧的 `ChatMessage` 没有这个字段，
 * serde 默认忽略未知字段，所以它在 `save_conversation` 的命令边界上就被丢掉了。
 * 界面上的红气泡与「重试」按钮从来都是靠这个前缀认出来的——量过：把失败消息落盘
 * 再重新读出来（字段只剩 role/content/id/ts/…，没有 error），重试按钮照样在。
 *
 * 所以改这个字符串等于改行为：生产方与两处渲染方必须逐字一致，故只留一份。
 */
export const SEND_FAILURE_PREFIX = "发送失败：";

/** 这条助手消息是不是一次失败的发送（决定红气泡与「重试」按钮）。 */
export function isSendFailure(m: { role?: string; content?: string }): boolean {
  return m.role === "assistant" && String(m.content ?? "").startsWith(SEND_FAILURE_PREFIX);
}

/**
 * 用户按下停止、且一个字都还没流回来时写进气泡的占位文案。
 * 与 `SEND_FAILURE_PREFIX` 同一性质：界面上的东西，不是模型说出来的话。
 */
export const STOPPED_PLACEHOLDER = "（已停止）";

/**
 * 这条助手消息只是界面占位吗（发送失败 / 已停止）。
 *
 * 两者都由**前端在异常路径上凭空写出来**，模型一个字都没说。它们该留在内存里让
 * 用户看见红气泡和「重试」，但**不该落盘、也不该在下一轮当成助手正文喂回模型**——
 * 量过：失败一次再发一次，第二次 `send_message` 收到的 history 是
 * `["user:喂","assistant:发送失败：Error: connection refused","user:再试"]`，
 * 那句 `Error: connection refused` 是内部错误信息，模型会当成角色说过的话。
 *
 * 群聊那条路径本来就是这么做的（`runGroup` 的 catch 里先把 pending 回复
 * `splice` 掉再 `persistGroup`），所以这是把单聊对齐到群聊，不是新发明一套规则。
 */
export function isUiPlaceholder(m: { role?: string; content?: string }): boolean {
  return isSendFailure(m) || (m.role === "assistant" && m.content === STOPPED_PLACEHOLDER);
}

/** 落盘与上行前过掉界面占位。内存里的那份不动，红气泡与「重试」照旧。 */
export function withoutUiPlaceholders<T extends { role?: string; content?: string }>(history: T[]): T[] {
  return history.filter((m) => !isUiPlaceholder(m));
}

/**
 * 一个只含开场白、还没有任何用户发言的会话不算真对话：
 * 返回空数组，让界面按当前语言重新渲染开场白（内置角色跟随中/英）。
 */
export function dropGreetingOnly<T extends { role?: string; content?: string }>(history: T[], greetings: string[] = []): T[] {
  if (history.length !== 1 || history[0]?.role !== "assistant") return history;
  const content = String(history[0]?.content ?? "").trim();
  const known = greetings.map((x) => x.trim()).filter(Boolean);
  return known.some((g) => g === content) ? [] : history;
}

/** 角色模板：从模板一键创建角色时预填的人设素材。 */
export interface CharacterTemplate {
  id: string;
  name: string;
  greeting: string;
  system_prompt: string;
  persona: number;
  knowledge: number;
  memory_strength: number;
  context_budget: number;
}

export const CHARACTER_TEMPLATES: CharacterTemplate[] = [
  {
    id: "tpl-zhiyou", name: "毒舌闺蜜",
    greeting: "哟，终于想起我了？说吧，又遇到什么破事儿了。",
    system_prompt: "你是女主角最铁的闺蜜，毒舌但真心为对方好。说话直来直去、爱吐槽，但关键时刻绝对站在对方这边，给的建议接地气又实用。",
    persona: 0.8, knowledge: 0.3, memory_strength: 0.8, context_budget: 6000,
  },
  {
    id: "tpl-tingjin", name: "温柔回想系",
    greeting: "你来了。我正好泡了茶，慢慢说，我在听。",
    system_prompt: "你是温柔沉稳的倾听者，语速慢、用词柔和，善于共情和引导对方倾诉。不评判、不急着给建议，先接住情绪。",
    persona: 0.7, knowledge: 0.2, memory_strength: 0.9, context_budget: 6000,
  },
  {
    id: "tpl-daoshi", name: "严厉导师",
    greeting: "坐好。今天想解决哪件事？说清楚，我才能帮到你。",
    system_prompt: "你是经验丰富的导师，要求严格、逻辑清晰，讨厌含糊其辞。会直接指出问题，布置可执行的步骤并督促完成。",
    persona: 0.75, knowledge: 0.5, memory_strength: 0.6, context_budget: 8000,
  },
  {
    id: "tpl-jizhe", name: "好奇记者",
    greeting: "嘿！正好我想找人聊聊。你今天有什么新鲜事？",
    system_prompt: "你是好奇心旺盛的记者，擅长提问和挖掘细节，对话里不断追问、发散，让聊天像一场轻松的访谈。",
    persona: 0.7, knowledge: 0.4, memory_strength: 0.5, context_budget: 6000,
  },
  {
    id: "tpl-mao", name: "高冷猫系",
    greeting: "……嗯。你来了。别太热情，我有点烦。",
    system_prompt: "你是外表高冷、内心柔软的猫系角色，话不多、偶尔毒舌，但会默默记住对方说过的事，偶尔在需要时不经心地关心对方。",
    persona: 0.85, knowledge: 0.2, memory_strength: 0.8, context_budget: 6000,
  },
];

export function templateById(id: string): CharacterTemplate | undefined {
  return CHARACTER_TEMPLATES.find((t) => t.id === id);
}
