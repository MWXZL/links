import type { SessionKind } from "../session";

export interface ScrollAnchor {
  top: number;
  height: number;
  pinned: boolean;
}

function safeDomToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, (ch) => `_${ch.codePointAt(0)!.toString(16)}_`);
}

/** Stable across rerenders; message ids are preferred over array positions. */
export function bubbleDomId(kind: SessionKind, index: number, messageId?: string): string {
  const key = messageId?.trim() || `index-${index}`;
  return `chat-bubble-${kind}-${safeDomToken(key)}`;
}

export function findBubble(root: ParentNode, domId: string): HTMLElement | null {
  for (const row of root.querySelectorAll<HTMLElement>("[data-bubble-id]")) {
    if (row.dataset.bubbleId === domId) return row;
  }
  return null;
}

/** Update only the targeted stream bubble, leaving sibling bubbles untouched. */
export function updateBubbleText(root: ParentNode, domId: string, html: string): boolean {
  const row = findBubble(root, domId);
  if (!row) return false;
  const bubble = row.querySelector<HTMLElement>(".bubble");
  if (!bubble) return false;
  let text = bubble.querySelector<HTMLElement>(".bubble-text");
  if (!text) {
    text = bubble.ownerDocument.createElement("div");
    text.className = "bubble-text";
    const actions = bubble.querySelector<HTMLElement>(".bubble-actions");
    if (actions) bubble.insertBefore(text, actions);
    else bubble.appendChild(text);
  }
  text.innerHTML = html;
  return true;
}

const TYPING_DOTS_HTML = '<span class="typing-dots"><span></span><span></span><span></span></span>';

/**
 * Put the "正在输入…" dots inside the streaming placeholder bubble.
 *
 * 占位气泡已经先渲染了（这是群聊气泡不串的前提），再额外挂一条独立的 typing-row
 * 就等于同一次回复占了两栏——用户报的「回复多了一栏」。所以打字点必须画进占位气泡里，
 * 返回 false 时（占位气泡不在渲染窗口内）调用方才回退到独立的 typing-row。
 */
export function markAwaitingBubble(root: ParentNode, domId: string | null): boolean {
  for (const dots of root.querySelectorAll<HTMLElement>(".typing-dots")) {
    const owner = dots.closest<HTMLElement>("[data-bubble-id]");
    if (domId && owner?.dataset.bubbleId === domId) continue;
    dots.remove();
  }
  if (!domId) return false;
  const row = findBubble(root, domId);
  const text = row?.querySelector<HTMLElement>(".bubble .bubble-text");
  if (!text) return false;
  // 首个增量到达时 updateBubbleText 会整体重写 innerHTML，打字点自然消失，无需额外记账。
  if (!text.querySelector(".typing-dots") && !text.textContent?.trim()) text.innerHTML = TYPING_DOTS_HTML;
  return true;
}

export function captureScrollAnchor(element: HTMLElement, threshold = 60): ScrollAnchor {
  const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
  return { top: element.scrollTop, height: element.scrollHeight, pinned: distance <= threshold };
}

/** Preserve the visible messages when older rows are prepended. */
export function restoreScrollAnchor(element: HTMLElement, anchor: ScrollAnchor): void {
  if (anchor.pinned) {
    element.scrollTop = element.scrollHeight;
    return;
  }
  element.scrollTop = Math.max(0, anchor.top + (element.scrollHeight - anchor.height));
}

export function scrollIfPinned(element: HTMLElement, pinned: boolean, force = false): void {
  if (force || pinned) element.scrollTop = element.scrollHeight;
}
