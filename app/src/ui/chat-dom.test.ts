import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { bubbleDomId, captureScrollAnchor, findBubble, markAwaitingBubble, restoreScrollAnchor, updateBubbleText } from "./chat-dom";

function dom() {
  const window = new Window();
  return { window, document: window.document };
}

describe("chat DOM boundaries", () => {
  it("locates a stream bubble by stable message id after sibling rerenders", () => {
    const { document } = dom();
    document.body.innerHTML = `<article class="message-row" data-bubble-id="${bubbleDomId("direct", 1, "reply-1")}"><div class="bubble"><div class="bubble-text">old</div><div class="bubble-actions"></div></div></article><article data-bubble-id="${bubbleDomId("direct", 2, "reply-2")}"><div class="bubble"><div class="bubble-text">other</div></div></article>`;
    const id = bubbleDomId("direct", 1, "reply-1");

    const root = document as unknown as ParentNode;
    expect(findBubble(root, id)?.querySelector(".bubble-text")?.textContent).toBe("old");
    expect(updateBubbleText(root, id, "new")).toBe(true);
    expect(document.querySelector(`[data-bubble-id="${bubbleDomId("direct", 2, "reply-2")}"] .bubble-text`)?.textContent).toBe("other");
    expect(updateBubbleText(root, "missing", "x")).toBe(false);
  });

  it("keeps ids stable and distinct for direct/group messages", () => {
    expect(bubbleDomId("direct", 3, "same")).toBe(bubbleDomId("direct", 3, "same"));
    expect(bubbleDomId("direct", 3, "same")).not.toBe(bubbleDomId("group", 3, "same"));
    expect(bubbleDomId("direct", 3, "reply one")).not.toContain(" ");
  });

  it("creates missing bubble text before the action bar", () => {
    const { document } = dom();
    const id = bubbleDomId("group", 4, "stream-4");
    document.body.innerHTML = `<article data-bubble-id="${id}"><div class="bubble"><div class="bubble-actions">actions</div></div></article>`;
    expect(updateBubbleText(document as unknown as ParentNode, id, "hello")).toBe(true);
    const bubble = document.querySelector(".bubble")!;
    expect(bubble.firstElementChild?.className).toBe("bubble-text");
    expect(bubble.firstElementChild?.textContent).toBe("hello");
  });

  it("draws the typing dots inside the placeholder bubble and only there", () => {
    const { document } = dom();
    const first = bubbleDomId("group", 4, "stream-4");
    const second = bubbleDomId("group", 5, "stream-5");
    document.body.innerHTML = `<article data-bubble-id="${first}"><div class="bubble"><div class="bubble-text"></div><div class="bubble-actions"></div></div></article><article data-bubble-id="${second}"><div class="bubble"><div class="bubble-text"></div></div></article>`;
    const root = document as unknown as ParentNode;

    expect(markAwaitingBubble(root, first)).toBe(true);
    expect(document.querySelectorAll(".typing-dots").length).toBe(1);
    expect(document.querySelectorAll(`[data-bubble-id="${first}"] .bubble-text > .typing-dots > span`).length).toBe(3);

    // 换发言者：点只能留在新占位气泡里，旧气泡不许残留一栏。
    expect(markAwaitingBubble(root, second)).toBe(true);
    expect(document.querySelectorAll(".typing-dots").length).toBe(1);
    expect(document.querySelector(`[data-bubble-id="${second}"] .typing-dots`)).toBeTruthy();

    // 首个增量落地后点消失，重渲染不得把点补回已有内容的气泡。
    expect(updateBubbleText(root, second, "第一个字")).toBe(true);
    expect(markAwaitingBubble(root, second)).toBe(true);
    expect(document.querySelectorAll(".typing-dots").length).toBe(0);

    // 生成结束（无占位）时清空所有点，并让调用方回退独立 typing-row。
    expect(markAwaitingBubble(root, first)).toBe(true);
    expect(markAwaitingBubble(root, null)).toBe(false);
    expect(document.querySelectorAll(".typing-dots").length).toBe(0);
  });

  it("reports no placeholder when the streaming bubble is outside the render window", () => {
    const { document } = dom();
    document.body.innerHTML = `<article data-bubble-id="${bubbleDomId("direct", 1, "kept")}"><div class="bubble"><div class="bubble-text">old</div></div></article>`;
    expect(markAwaitingBubble(document as unknown as ParentNode, bubbleDomId("direct", 9, "scrolled-away"))).toBe(false);
  });

  it("restores the scroll anchor after older rows are prepended", () => {
    const { document } = dom();
    const box = document.createElement("div");
    document.body.appendChild(box);
    Object.defineProperties(box, {
      scrollTop: { configurable: true, writable: true, value: 120 },
      scrollHeight: { configurable: true, writable: true, value: 1000 },
      clientHeight: { configurable: true, writable: true, value: 400 },
    });
    const element = box as unknown as HTMLElement;
    const anchor = captureScrollAnchor(element);
    Object.defineProperty(box, "scrollHeight", { configurable: true, writable: true, value: 1450 });
    restoreScrollAnchor(element, anchor);
    expect(box.scrollTop).toBe(570);
  });

  it("pins to the new bottom when the user was already pinned", () => {
    const { document } = dom();
    const box = document.createElement("div");
    Object.defineProperties(box, {
      scrollTop: { configurable: true, writable: true, value: 600 },
      scrollHeight: { configurable: true, writable: true, value: 1000 },
      clientHeight: { configurable: true, writable: true, value: 400 },
    });
    const element = box as unknown as HTMLElement;
    const anchor = captureScrollAnchor(element);
    Object.defineProperty(box, "scrollHeight", { configurable: true, writable: true, value: 1400 });
    restoreScrollAnchor(element, anchor);
    expect(box.scrollTop).toBe(1400);
  });
});
