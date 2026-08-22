// @vitest-environment happy-dom
// 必须是真元素：这四个函数全靠真实 `matches` / `closest` / `getAttribute`，拿手写假对象
// 顶替就等于在测我自己写的桩——测不出 `matches` 与 `closest` 的区别，而本文件第 2 条
// 押的正是这个区别。用环境声明而不是 `new Window()`：happy-dom 自己的 Element 类型和
// DOM lib 的 Element 不兼容（tsc 会报 69 个缺失属性），而这里要的就是标准签名。
import { describe, expect, it } from "vitest";
import { actionIndex, actionOnOwner, actionOnSelf, kindIndex } from "./actions";

function frag(html: string): HTMLElement {
  document.body.innerHTML = html;
  return document.body;
}

describe("actionOnSelf", () => {
  it("带属性时给值，裸属性给空串，没有则给 null", () => {
    const body = frag('<b id="v" data-star="direct:1"></b><b id="bare" data-save-edit></b><b id="no"></b>');
    expect(actionOnSelf(body.querySelector("#v")!, "star")).toBe("direct:1");
    // 裸属性必须是 ""，不能是 null：null 表示「这个分支不该接这次点击」，
    // 而 <button data-save-edit> 是要接的。两者混一起，六个无值分支会全部失灵。
    expect(actionOnSelf(body.querySelector("#bare")!, "save-edit")).toBe("");
    expect(actionOnSelf(body.querySelector("#no")!, "star")).toBe(null);
  });

  it("同名属性在祖先上时也算没有——它只看自己", () => {
    // 这条是 actionOnSelf 与 actionOnOwner 的分界。若把它实现成 closest，
    // 侧边栏里点「编辑」会被 data-char 那圈祖先兜住，动的是整行而不是按钮。
    const body = frag('<div data-star="direct:9"><b id="kid"></b></div>');
    expect(actionOnSelf(body.querySelector("#kid")!, "star")).toBe(null);
  });
});

describe("actionOnOwner", () => {
  it("自己带就用自己的，否则往上找最近的一个", () => {
    const body = frag('<div data-char="outer"><span data-char="inner"><b id="kid"></b></span></div><b id="own" data-char="self"></b>');
    expect(actionOnOwner(body.querySelector("#own")!, "char")).toBe("self");
    expect(actionOnOwner(body.querySelector("#kid")!, "char")).toBe("inner");
  });

  it("整条链上都没有则 null，裸属性同样是空串", () => {
    const body = frag('<div><b id="kid"></b></div><div data-memory><b id="bare"></b></div>');
    expect(actionOnOwner(body.querySelector("#kid")!, "char")).toBe(null);
    expect(actionOnOwner(body.querySelector("#bare")!, "memory")).toBe("");
  });
});

describe("kindIndex", () => {
  it("正常载荷", () => {
    expect(kindIndex("direct:3")).toEqual({ kind: "direct", index: 3 });
    expect(kindIndex("group:0")).toEqual({ kind: "group", index: 0 });
  });

  it("kind 不是那两个字符串就整条作废，不许落到群聊历史上", () => {
    // historyOf 是 `kind==="direct"?direct:groupHistory`，所以「不是 direct」一律等于群聊。
    // 原先五处写的是 `p[0] as "direct"|"group"`，下面每一个都会被静默当成群聊，
    // 而 data-del 那条紧接着 splice 加落盘——删的是另一条会话里的消息。
    for (const bad of ["null:1", "undefined:1", ":1", "d:1", "DIRECT:1", " direct:1", "Group:2"]) {
      expect(kindIndex(bad), bad).toBe(null);
    }
  });

  it("下标不是非负整数就整条作废", () => {
    // "direct:" 是重点：Number("") 是 0，强转版本会去动第一条消息。
    for (const bad of ["direct:", "direct:abc", "direct:-1", "direct:1.5", "direct:3:4", "group:NaN"]) {
      expect(kindIndex(bad), bad).toBe(null);
    }
  });

  it("没有冒号 / 空串 / null 都作废", () => {
    expect(kindIndex("3")).toBe(null);
    expect(kindIndex("direct")).toBe(null);
    expect(kindIndex("")).toBe(null);
    expect(kindIndex(null)).toBe(null);
  });
});

describe("actionIndex", () => {
  it("0 是合法下标，必须和「没有」区分开", () => {
    // 这是这个函数存在的唯一理由：Number(null) 和 Number("") 都是 0，
    // 于是「属性没写」和「属性写了 0」在原代码里长得一模一样，都会打到第一条消息上。
    expect(actionIndex("0")).toBe(0);
    expect(actionIndex(null)).toBe(null);
    expect(actionIndex("")).toBe(null);
    expect(actionIndex("   ")).toBe(null);
  });

  it("非负整数以外一律 null", () => {
    expect(actionIndex("7")).toBe(7);
    for (const bad of ["abc", "-1", "1.5", "NaN", "Infinity"]) expect(actionIndex(bad), bad).toBe(null);
  });
});
