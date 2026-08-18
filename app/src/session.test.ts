import { describe, expect, it } from "vitest";
import { SessionContext } from "./session";

describe("session context", () => {
  it("invalidates render and branch state together on a session switch", () => {
    const session = new SessionContext();
    const first = session.beginSession("direct", "c1");
    session.activeBranch = { key: "d:c1", id: "b1", label: "分支" };
    session.renderedDirectEnd = 12;
    session.directWindow = 900;
    const second = session.beginSession("group", "g1");

    expect(second).toBe(first + 1);
    expect(session.mode).toBe("group");
    expect(session.groupId).toBe("g1");
    expect(session.characterId).toBeNull();
    expect(session.activeBranch).toBeNull();
    expect(session.directWindow).toBe(500);
    expect(session.renderedDirectEnd).toBe(0);
    expect(session.isCurrent(second, "group", "g1")).toBe(true);
    expect(session.isCurrent(first, "direct", "c1")).toBe(false);
  });

  it("keeps busy true while a stale request completion arrives", () => {
    const session = new SessionContext();
    session.beginRequest("r1");
    session.replaceRequest("r2");

    expect(session.completeRequest("r1")).toBe(false);
    expect(session.busy).toBe(true);
    expect(session.activeRequestId).toBe("r2");
    expect(session.completeRequest("r2")).toBe(true);
    session.finishGeneration();
    expect(session.busy).toBe(false);
    expect(session.activeRequestId).toBeNull();
  });

  it("records a stop request without prematurely clearing generation state", () => {
    const session = new SessionContext();
    session.beginRequest("r1");
    session.requestStop();
    expect(session.abortGroup).toBe(true);
    expect(session.busy).toBe(true);
    session.finishGeneration();
    expect(session.abortGroup).toBe(false);
  });

  it("tracks direct and group render cursors independently", () => {
    const session = new SessionContext();
    session.setRenderedEnd("direct", 8);
    session.setRenderedEnd("group", 13);
    session.resetRenderedEnd("direct");
    expect(session.renderedDirectEnd).toBe(0);
    expect(session.renderedGroupEnd).toBe(13);
  });

  it("owns the current key and pending stream target", () => {
    const session = new SessionContext();
    session.beginSession("direct", "c1");
    const target = { kind: "direct" as const, messageId: "m1", index: 2, domId: "bubble-m1" };
    session.beginRequest("r1", target);
    expect(session.currentKey()).toBe("d:c1");
    expect(session.pendingStreamBubble).toEqual(target);
    session.finishGeneration();
    expect(session.pendingStreamBubble).toBeNull();
  });
});
