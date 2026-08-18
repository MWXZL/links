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
