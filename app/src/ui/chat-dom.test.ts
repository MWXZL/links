import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { bubbleDomId, captureScrollAnchor, findBubble, restoreScrollAnchor, updateBubbleText } from "./chat-dom";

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
