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

  // 这三条对应一类真 bug：这些游标以前是 main.ts 的模块级全局，切换会话不重置，
  // 于是「多选 → 切会话 → 删除」会按旧会话的下标删掉新会话的消息。
  it("drops reply, multi-select and edit cursors when the session switches", () => {
    const session = new SessionContext();
    session.beginSession("direct", "c1");
    session.pendingReply = { author: "阿达", preview: "上一条" };
    session.multiSelect = true;
    session.selected.add(3);
    session.selected.add(7);
    session.editingIndex = 5;
    session.editingKind = "direct";

    session.beginSession("group", "g1");

    expect(session.pendingReply).toBeNull();
    expect(session.multiSelect).toBe(false);
    expect(session.selected.size).toBe(0);
    expect(session.editingIndex).toBeNull();
    expect(session.editingKind).toBeNull();
  });

  it("drops the same cursors when the session is cleared", () => {
    const session = new SessionContext();
    session.beginSession("group", "g1");
    session.pendingReply = { author: "阿达", preview: "上一条" };
    session.multiSelect = true;
    session.selected.add(1);
    session.editingIndex = 0;
    session.editingKind = "group";

    session.clearSession();

    expect(session.pendingReply).toBeNull();
    expect(session.multiSelect).toBe(false);
    expect(session.selected.size).toBe(0);
    expect(session.editingIndex).toBeNull();
    expect(session.editingKind).toBeNull();
  });

  // 重新选回同一个会话也算切换：下标同样已经不可信（历史可能在别处被改过）。
  it("drops cursors even when re-selecting the same conversation", () => {
    const session = new SessionContext();
    session.beginSession("direct", "c1");
    session.selected.add(2);
    session.multiSelect = true;
    session.editingIndex = 2;
    session.editingKind = "direct";

    session.beginSession("direct", "c1");

    expect(session.multiSelect).toBe(false);
    expect(session.selected.size).toBe(0);
    expect(session.editingIndex).toBeNull();
  });

  // 生成结束不该顺手清掉多选/回复引用：用户可能在等回复的同时选中了几条准备删。
  it("keeps message cursors across a generation finishing", () => {
    const session = new SessionContext();
    session.beginSession("direct", "c1");
    session.pendingReply = { author: "阿达", preview: "上一条" };
    session.multiSelect = true;
    session.selected.add(4);

    session.beginRequest("r1");
    session.completeRequest("r1");
    session.finishGeneration();

    expect(session.pendingReply).toEqual({ author: "阿达", preview: "上一条" });
    expect(session.multiSelect).toBe(true);
    expect(session.selected.has(4)).toBe(true);
  });
});
