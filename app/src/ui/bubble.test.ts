// @vitest-environment happy-dom
// icon() 用 lucide 建真实 SVG 节点，需要全局 document；chat-dom.test.ts 自己造
// happy-dom Window 是因为它要往里塞 DOM，这里只需要一个能建元素的环境。
import { describe, expect, it } from "vitest";
import { bubbleHtml, formatBubbleHtml, type BubbleEnv } from "./bubble";
import type { ChatMessage, GroupMessage } from "../types";

const env: BubbleEnv = { multiSelect: false, selected: false, imageSrc: (p) => "URL(" + p + ")" };
const msg = (over: Record<string, unknown> = {}) =>
  ({ id: "m1", content: "你好", starred: false, ...over }) as unknown as ChatMessage | GroupMessage;
const strip = (html: string) => html.replace(/<svg[\s\S]*?<\/svg>/g, "");

describe("bubbleHtml 的行内动作", () => {
  it("单聊助手消息给「重新生成」，同一条出错时换成「重试」", () => {
    const ok = bubbleHtml(msg(), "小明", "明", false, 1, "direct", {}, env);
    expect(ok).toContain('data-regen="1"');
    expect(ok).not.toContain("data-retry");
    expect(ok).toContain('<div class="bubble">');
    const bad = bubbleHtml(msg(), "小明", "明", false, 1, "direct", { error: true }, env);
    expect(bad).toContain('data-retry="1"');
    expect(bad).not.toContain("data-regen");
    expect(bad).toContain('<div class="bubble error">');
  });

  it("重新生成/重试只给助手消息，也只给单聊", () => {
    const user = bubbleHtml(msg(), "我", "我", true, 1, "direct", {}, env);
    expect(user).not.toContain("data-regen");
    expect(user).not.toContain("data-retry");
    // 群聊没有「重新生成」：一轮里是谁发言由编排决定，重生成单条没有定义好的语义。
    const grp = bubbleHtml(msg(), "小明", "明", false, 1, "group", {}, env);
    expect(grp).not.toContain("data-regen");
    expect(grp).not.toContain("data-retry");
  });

  it("删除按钮按会话种类分开命名，两种不会串", () => {
    expect(bubbleHtml(msg(), "小明", "明", false, 2, "direct", {}, env)).toContain('data-del-direct="2"');
    expect(bubbleHtml(msg(), "小明", "明", false, 2, "group", {}, env)).toContain('data-del-group="2"');
  });

  it("收藏态改的是标题与类名，不是另一个属性", () => {
    expect(bubbleHtml(msg(), "小明", "明", false, 0, "direct", {}, env)).toContain('title="收藏" aria-label="收藏" class=""');
    expect(bubbleHtml(msg({ starred: true }), "小明", "明", false, 0, "direct", {}, env))
      .toContain('title="取消收藏" aria-label="取消收藏" class="on"');
  });
});

describe("bubbleHtml 的多选投影", () => {
  it("多选模式收起动作栏、改成复选框，选中的行加 sel", () => {
    const html = bubbleHtml(msg(), "小明", "明", false, 3, "direct", {}, { ...env, multiSelect: true, selected: true });
    expect(html).not.toContain("bubble-actions");
    expect(html).toContain('data-select="3" checked');
    expect(html).toContain('class="message-row assistant sel"');
  });

  it("没选中的行不带 sel、复选框不带 checked", () => {
    const html = bubbleHtml(msg(), "小明", "明", false, 3, "direct", {}, { ...env, multiSelect: true });
    expect(html).toContain('data-select="3" aria-label');
    expect(html).not.toContain("checked");
    expect(html).toContain('class="message-row assistant"');
  });

  it("开场问候在多选模式下既没有动作栏也没有复选框——它不能被选中", () => {
    // 合成问候不在 direct[] 里，没有真实下标；给它一个 data-select 就会把一个
    // 假下标塞进选择集，删除时删掉的是别人。参见 session.ts 的游标那批测试。
    const html = bubbleHtml(msg(), "小明", "明", false, 0, "direct", { synthetic: true },
      { ...env, multiSelect: true, selected: true });
    expect(html).not.toContain("data-select");
    expect(html).not.toContain("bubble-actions");
  });

  it("非多选下的开场问候只给「回复」「复制」两个瞬态按钮，且不带下标", () => {
    const html = bubbleHtml(msg(), "小明", "明", false, 0, "direct", { synthetic: true }, env);
    expect(html).toContain("data-reply-transient");
    expect(html).toContain("data-copy-transient");
    for (const gone of ["data-edit-msg", "data-star", "data-branch", "data-del-direct", 'data-reply="']) {
      expect(html).not.toContain(gone);
    }
  });
});

describe("bubbleHtml 的正文与附件", () => {
  it("只渲染图片附件，路径交给 imageSrc，文件名转义", () => {
    const html = bubbleHtml(msg({
      content: "",
      attachments: [{ path: "a/1.png", name: "图<x>.png", mime: "image/png" }, { path: "b.txt", name: "t", mime: "text/plain" }],
    }), "小明", "明", false, 4, "direct", {}, env);
    expect(html).toContain('data-att-path="a/1.png"');
    expect(html).toContain('src="URL(a/1.png)"');
    expect(html).toContain('alt="图&lt;x&gt;.png"');
    expect(html).not.toContain("b.txt");
  });

  it("纯图片消息不产生空的正文块，配文时两者都在", () => {
    const att = [{ path: "a/1.png", name: "p", mime: "image/png" }];
    expect(bubbleHtml(msg({ content: "", attachments: att }), "小明", "明", false, 4, "direct", {}, env))
      .not.toContain("bubble-text");
    const withText = bubbleHtml(msg({ content: "看这张", attachments: att }), "小明", "明", false, 4, "direct", {}, env);
    expect(withText).toContain("bubble-images");
    expect(withText).toContain("bubble-text");
  });

  it("空消息仍保留正文块，好让流式补丁有地方写", () => {
    // updateBubbleText 往 .bubble-text 里写；等待中的空气泡必须先有这个容器。
    expect(bubbleHtml(msg({ content: "" }), "小明", "明", false, 1, "direct", {}, env)).toContain("bubble-text");
  });

  it("引用块的作者与摘要都转义", () => {
    const html = bubbleHtml(msg({ reply_to: { author: "A<b>", preview: "上句 & 引用" } }), "我", "我", true, 5, "direct", {}, env);
    expect(html).toContain('<span class="reply-author">A&lt;b&gt;</span>');
    expect(html).toContain('<span class="reply-text">上句 &amp; 引用</span>');
  });

  it("已读回执只给用户消息，未读是 delivered", () => {
    expect(bubbleHtml(msg(), "我", "我", true, 0, "direct", {}, env)).toContain('class="read-tick-float" title="已读"');
    expect(bubbleHtml(msg({ read: false }), "我", "我", true, 0, "direct", {}, env))
      .toContain('class="read-tick-float delivered" title="已送达"');
    expect(bubbleHtml(msg(), "小明", "明", false, 0, "direct", {}, env)).not.toContain("read-tick-float");
  });

  it("showAuthor:false 会连带藏掉星标提示——这是已知结果，不是漏渲染", () => {
    // msg-star 长在作者行里。连续发言的第二条起会隐藏作者行，那几条的收藏状态
    // 只能从动作栏那个高亮的星星看出来。把它钉住，免得日后被当成 bug 顺手改掉。
    const html = bubbleHtml(msg({ starred: true }), "我", "我", true, 5, "direct", { showAuthor: false }, env);
    expect(html).not.toContain("message-author");
    expect(html).not.toContain("msg-star");
    expect(html).toContain('class="on"');
  });
});

describe("bubbleHtml 与事件委派的契约", () => {
  it("铸造的 data-* 必须都在已登记集合里", () => {
    // 属性在这里造、处理器在 main.ts 的监听器里，少一边不会编译错也不会有测试红，
    // 按钮只是点了没反应。新增按钮时这条会先红，逼着把名字登记进来；
    // verify-v02.mjs 里那条再确认每个登记名在 main.ts/chat-dom.ts 里真有消费方。
    const registered = new Set([
      "index", "bubble-id", "att-path", "select",
      "reply", "copy", "edit-msg", "star", "branch", "regen", "retry",
      "del-direct", "del-group", "reply-transient", "copy-transient",
    ]);
    const minted = new Set<string>();
    for (const kind of ["direct", "group"] as const) {
      for (const isUser of [true, false]) {
        for (const multiSelect of [true, false]) {
          for (const synthetic of [true, false]) {
            for (const error of [true, false]) {
              const html = bubbleHtml(
                msg({ attachments: [{ path: "a/1.png", name: "p", mime: "image/png" }], reply_to: { author: "a", preview: "b" }, starred: true }),
                "小明", "明", isUser, 1, kind, { error, synthetic }, { ...env, multiSelect, selected: true },
              );
              for (const m of strip(html).matchAll(/data-([a-z-]+)/g)) minted.add(m[1]);
            }
          }
        }
      }
    }
    expect([...minted].sort()).toEqual([...registered].sort());
  });
});

describe("formatBubbleHtml", () => {
  it("首屏与流式补丁共用它，空内容不产生标记", () => {
    expect(formatBubbleHtml("")).toBe("");
    expect(formatBubbleHtml("你好")).toContain("你好");
  });
});
