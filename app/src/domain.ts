import type { GroupChat } from "./types";

export type BuiltinEmoji = { emoji: string; name: string };

/** Fixed built-in emoticons: UI shows emoji; models receive [表情:name]. Never uses vision. */
export const BUILTIN_EMOJIS: BuiltinEmoji[] = [
  { emoji: "😊", name: "笑脸" },
  { emoji: "😂", name: "大笑" },
  { emoji: "🤣", name: "狂笑" },
  { emoji: "😅", name: "苦笑" },
  { emoji: "😍", name: "花痴" },
  { emoji: "😘", name: "飞吻" },
  { emoji: "😭", name: "大哭" },
  { emoji: "😢", name: "难过" },
  { emoji: "😡", name: "生气" },
  { emoji: "😤", name: "不服" },
  { emoji: "😱", name: "惊恐" },
  { emoji: "😳", name: "尴尬" },
  { emoji: "🤔", name: "思考" },
  { emoji: "😴", name: "困倦" },
  { emoji: "👍", name: "点赞" },
  { emoji: "👎", name: "踩" },
  { emoji: "👏", name: "鼓掌" },
  { emoji: "🙏", name: "拜托" },
  { emoji: "❤️", name: "爱心" },
  { emoji: "💔", name: "心碎" },
  { emoji: "🔥", name: "火热" },
  { emoji: "✨", name: "闪光" },
  { emoji: "🎉", name: "庆祝" },
  { emoji: "👀", name: "盯着" },
];

const EMOJI_NAME = new Map(BUILTIN_EMOJIS.map((item) => [normalizeEmoji(item.emoji), item.name]));

/** Strip variation selectors so ❤️ and ❤ match the same catalog entry. */
export function normalizeEmoji(emoji: string): string {
  return emoji.replace(/[\uFE0E\uFE0F]/g, "");
}

/** Replace catalog emojis with short labels for model input. Unknown emoji stay as-is. */
export function expandBuiltinEmojis(text: string): string {
  if (!text) return text;
  let out = "";
  const chars = [...text];
  for (let i = 0; i < chars.length; ) {
    let matched: string | null = null;
    let matchedLen = 0;
    for (let len = Math.min(2, chars.length - i); len >= 1; len--) {
      const slice = chars.slice(i, i + len).join("");
      const name = EMOJI_NAME.get(normalizeEmoji(slice));
      if (name) {
        matched = name;
        matchedLen = len;
        break;
      }
    }
    if (matched) {
      out += `[表情:${matched}]`;
      i += matchedLen;
    } else {
      out += chars[i];
      i += 1;
    }
  }
  return out;
}

export function containsBuiltinEmoji(text: string): boolean {
  return expandBuiltinEmojis(text) !== text;
}

const NAME_EMOJI = new Map(BUILTIN_EMOJIS.map((item) => [item.name, item.emoji]));

/**
 * Reverse of expandBuiltinEmojis: turn `[表情:名称]` tags back into emoji for
 * display (v1.4.2). A model reply that echoes the label form gets shown as the
 * real emoji; unknown names are left untouched. Emoji are literal unicode with
 * no HTML meaning, so this is safe to run on already-escaped bubble HTML.
 */
export function renderEmojiTags(text: string): string {
  if (!text) return text;
  return text.replace(/\[表情:([^\]]{1,12})\]/g, (whole, name: string) => NAME_EMOJI.get(name) ?? whole);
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

/** Conservative client-side mirror of backend vision whitelist (DeepSeek = false). */
export function supportsVision(model: string): boolean {
  const m = (model || "").toLowerCase();
  if (!m || m.includes("deepseek")) return false;
  return ["gpt-4o","gpt-4.1","gpt-4-turbo","gpt-4-vision","o1","o3","o4","gemini","claude-3","claude-4","claude-sonnet","claude-opus","claude-haiku","qwen-vl","qwen2-vl","qwen2.5-vl","qvq","llava","vision","-vl-","-vl","vl-"].some((n) => m.includes(n));
}

/** Lightweight markdown for chat bubbles (no HTML pass-through). */
export function renderMarkdownLite(src: string): string {
  const esc = (v: string) =>
    v.replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!));
  const lines = src.replace(/\r\n/g, "\n").split("\n");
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
    s = s.replace(/`([^`]+)`/g, '<code class="md-inline">$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/(@|＠)([\p{L}\p{N}_·\-]{1,32})/gu, '<span class="md-at">$1$2</span>');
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

/** A single reaction chip on a message (v1.4). */
export interface ReactionChip {
  emoji: string;
  count: number;
  mine: boolean;
}

/**
 * Toggle "my" reaction on a message. Adding a new emoji marks it as mine;
 * toggling off removes my mark (and drops the chip when nobody reacted),
 * mirroring how mainstream IM apps accumulate emoji reactions.
 */
export function toggleReaction(
  reactions: readonly ReactionChip[] | undefined | null,
  emoji: string
): ReactionChip[] {
  const list: ReactionChip[] = (reactions || []).map((r) => ({ ...r }));
  const i = list.findIndex((r) => r.emoji === emoji);
  if (i < 0) {
    list.push({ emoji, count: 1, mine: true });
    return list;
  }
  const r = list[i];
  if (r.mine) {
    if (r.count <= 1) {
      list.splice(i, 1);
    } else {
      list[i] = { ...r, count: r.count - 1, mine: false };
    }
  } else {
    list[i] = { ...r, count: r.count + 1, mine: true };
  }
  return list;
}

/** Snapshot of a replied-to message, kept verbatim so edits/deletes don't break the echoed quote. */
export function replySnapshot(author: string, text: string, max = 40): { author: string; preview: string } {
  return { author, preview: previewText(text || "【图片】", max) };
}

/** Compact one-line summary of reactions, e.g. "👍 😂2". */
export function reactionSummary(reactions: readonly ReactionChip[] | undefined | null): string {
  return (reactions || []).map((r) => `${r.emoji}${r.count > 1 ? r.count : ""}`).join(" ");
}

/** Common model-id suggestions per provider, shown as one-tap chips (v1.3.1). */
const COMMON_MODELS: Record<string, string[]> = {
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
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
 * Find the first message whose content matches the query (case-insensitive),
 * returning a condensed one-line snippet centered on the hit plus the total
 * number of matching messages (v1.4.1 cross-session search).
 *
 * Returns null when nothing matches, so callers can fall back to name-only
 * filtering. The snippet trims whitespace and adds ellipses around the hit so
 * long messages don't flood the sidebar subline.
 */
export function searchConversation(
  fullText: string,
  query: string,
  window = 12,
): { snippet: string; count: number } | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const body = (fullText || "").replace(/\s+/g, " ").trim();
  const lower = body.toLowerCase();
  const at = lower.indexOf(q);
  if (at < 0) return null;
  // Count non-overlapping occurrences so the sidebar can hint at frequency.
  let count = 0;
  for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, i + q.length)) count++;
  const start = Math.max(0, at - window);
  const end = Math.min(body.length, at + q.length + window);
  const snippet = (start > 0 ? "…" : "") + body.slice(start, end) + (end < body.length ? "…" : "");
  return { snippet, count };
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
 * 一个只含开场白、还没有任何用户发言的会话不算真对话：
 * 返回空数组，让界面按当前语言重新渲染开场白（内置角色跟随中/英）。
 */
export function dropGreetingOnly<T extends { role?: string }>(history: T[]): T[] {
  const hasUser = history.some((m) => m.role === "user");
  return hasUser ? history : [];
}

/** 角色模板：从模板一键创建角色时预填的人设素材。 */
export interface CharacterTemplate {
  id: string;
  name: string;
  avatar: string;
  greeting: string;
  system_prompt: string;
  persona: number;
  knowledge: number;
  memory_strength: number;
  context_budget: number;
}

export const CHARACTER_TEMPLATES: CharacterTemplate[] = [
  {
    id: "tpl-zhiyou", name: "毒舌闺蜜", avatar: "💅",
    greeting: "哟，终于想起我了？说吧，又遇到什么破事儿了。",
    system_prompt: "你是女主角最铁的闺蜜，毒舌但真心为对方好。说话直来直去、爱吐槽，但关键时刻绝对站在对方这边，给的建议接地气又实用。",
    persona: 0.8, knowledge: 0.3, memory_strength: 0.8, context_budget: 6000,
  },
  {
    id: "tpl-tingjin", name: "温柔回想系", avatar: "🌊",
    greeting: "你来了。我正好泡了茶，慢慢说，我在听。",
    system_prompt: "你是温柔沉稳的倾听者，语速慢、用词柔和，善于共情和引导对方倾诉。不评判、不急着给建议，先接住情绪。",
    persona: 0.7, knowledge: 0.2, memory_strength: 0.9, context_budget: 6000,
  },
  {
    id: "tpl-daoshi", name: "严厉导师", avatar: "🎓",
    greeting: "坐好。今天想解决哪件事？说清楚，我才能帮到你。",
    system_prompt: "你是经验丰富的导师，要求严格、逻辑清晰，讨厌含糊其辞。会直接指出问题，布置可执行的步骤并督促完成。",
    persona: 0.75, knowledge: 0.5, memory_strength: 0.6, context_budget: 8000,
  },
  {
    id: "tpl-jizhe", name: "好奇记者", avatar: "📰",
    greeting: "嘿！正好我想找人聊聊。你今天有什么新鲜事？",
    system_prompt: "你是好奇心旺盛的记者，擅长提问和挖掘细节，对话里不断追问、发散，让聊天像一场轻松的访谈。",
    persona: 0.7, knowledge: 0.4, memory_strength: 0.5, context_budget: 6000,
  },
  {
    id: "tpl-mao", name: "高冷猫系", avatar: "🐱",
    greeting: "……嗯。你来了。别太热情，我有点烦。",
    system_prompt: "你是外表高冷、内心柔软的猫系角色，话不多、偶尔毒舌，但会默默记住对方说过的事，偶尔在需要时不经心地关心对方。",
    persona: 0.85, knowledge: 0.2, memory_strength: 0.8, context_budget: 6000,
  },
];

export function templateById(id: string): CharacterTemplate | undefined {
  return CHARACTER_TEMPLATES.find((t) => t.id === id);
}
