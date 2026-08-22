// @vitest-environment happy-dom
// main.ts 的进程内端到端测试台。
//
// 为什么是这个形状：`main.ts` 有 0 个 export、97 个 addEventListener 在模块加载时
// 就执行、172 处 `$("#…")`（缺元素直接抛），所以它一直测不了。但**点击委派是挂在
// `document` 上的**，于是不需要任何 export——把真实 `index.html` 塞进 happy-dom、
// 把 `./api` 那层换成有状态的假后端，然后 import 一次，真实按钮就能真实点击，
// 真实处理器就会真实跑。整套不需要构建二进制。
//
// 每个用例都 `vi.resetModules()` 后重新 import，拿到干净的模块级状态；`./api` 用
// `vi.doMock`（不提升）所以每次 boot 都能换一份 fixture。
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { Character, ChatMessage, GroupChat, GroupMessage } from "./types";

const INDEX_BODY = (() => {
  const html = readFileSync("index.html", "utf8");
  const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/)![1];
  return body.replace(/<script[\s\S]*?<\/script>/g, "");
})();

const character = (id: string, name: string, greeting = ""): Character => ({
  id, name, avatar: name.slice(0, 1),
  // a/b 的问候语留空，免得合成问候气泡插进来影响 data-index 与 direct[] 的对应；
  // 只有 `withGreeter` 那条用例会额外塞一个带问候语、历史为空的角色。
  greeting,
  provider_id: "p1", model: "m", temperature: 0.7, system_prompt: "",
  weights: {}, memory_enabled: false, memory_strength: 0, context_budget: 4000,
});
const msg = (role: "user" | "assistant", content: string): ChatMessage =>
  // ts 用**秒**：`normalizeTimestamps` 把 > 1e12 的值当毫秒改写，改写过的历史会被
  // 立刻回写一次（读时迁移，是有意的）。这里用毫秒的话每次切会话都多一次落盘，
  // 下面那条「B 一条都没被写过」的判据就钝了。
  ({ id: content, role, content, ts: 1_700_000_000 });

const GROUP: GroupChat = {
  id: "g1", name: "群仨", avatar: "群", member_ids: ["a", "b"], auto_rounds: 1,
  speaking_mode: "sequential", next_speaker_id: null, shared_memory_enabled: false,
};
// 第二个群不是摆设：只有「同一种会话之间」切换，过期加载的收尾渲染才会真的把旧数组
// 画出来（跨种类切换时收尾那句 `renderSelectedHistory` 按**当前**模式取数组，于是
// 群聊那份守卫删掉也看不出差别）。它存在就是为了让群聊那半边的守卫可被观测。
const GROUP2: GroupChat = {
  id: "g2", name: "群俩", avatar: "俩", member_ids: ["a", "b"], auto_rounds: 1,
  speaking_mode: "sequential", next_speaker_id: null, shared_memory_enabled: false,
};
/** 群消息。`sender_id` 为空表示用户发言。 */
const gmsg = (senderId: string | null, content: string, ts = 1_700_000_000): GroupMessage =>
  senderId === null
    ? { id: "u:" + content, sender_type: "user", sender_name: "我", content, ts }
    : { id: senderId + ":" + content, sender_type: "character", sender_id: senderId, sender_name: senderId === "a" ? "阿甲" : "波乙", content, ts };

/** 假后端的落盘状态：`load_conversation` 从这里读，`save_conversation` 往这里写。
 *  写入同时记进 `saved`，于是「到底删掉了谁的第几条」是可观察的。 */
let store: Record<string, ChatMessage[]>;
let groupStores: Record<string, GroupMessage[]>;
let saved: { characterId: string; history: ChatMessage[] }[];
/** 假的桌面通知收件箱：`failed` 这个标志唯一的消费方就是「失败时不发通知」。 */
let notified: string[];
/** 每次 `streamCommand` 的入参快照：用来断言「喂回模型的 history 里有什么」。 */
let streamed: { cmd: string; history: string[] }[];
/** `hangSend` 用：卡住的那次流由假后端的 `cancel_request` 放开，模拟「后端收到取消、
 *  命令返回，但一个 delta 都没发过」。 */
let releaseHang: (() => void) | null;
/** `slowLoad` 用：卡住的那次 `load_conversation` 由测试自己放开，用来制造
 *  「结果回来时用户已经切走了」这个局面。 */
let releaseLoad: (() => void) | null;
/** 只卡**第一次**命中的那次加载，后面的照常立刻返回——「切走又切回同一个会话」
 *  这种局面需要第二次加载是快的。 */
let stalls: number;
/** 由用例在点下去之前当场武装：卡住紧接着的那一次某某命令。`slowLoad` 那套是「开机时
 *  就说好卡第几次」，可页面自己也会发加载请求——实测点一次侧栏就发了两次
 *  `load_conversation`——数第几次数不准，所以要卡准某一次得用这个。 */
let armStall: string | null;
const stallNext = (cmd: string): void => { armStall = cmd; };
// 落盘失败那条 catch 只有真抛一次才走得到；跟 stallNext 一样是一次性的，用完自动卸掉。
let armFail: string | null;
const failNext = (cmd: string): void => { armFail = cmd; };
/** 假的分支库，形状照着 Rust 侧的 `Branch`：`branches[会话 key]` 是一条会话的分支列表。
 *  id 用递增序号而不是真后端那种 `br-{时间戳}-{随机}`，DOM 快照才能逐字节比对。 */
let branches: Record<string, { id: string; label: string; created_at: number; history: unknown[] }[]>;
let branchSeq: number;
/** 每次 `debug_retrieval` 的入参：检索调试那个框到底把哪个角色、哪串查询词送下来了。 */
let retrievalCalls: { characterId: string; query: string }[];
/** 假备份库，形状照着 `list_backups` 的 `[文件名, 字节数]`。恢复只记名字，不真的换数据。 */
let backups: [string, number][];
let restored: string[];
/** `set_rag_config` 的入参与 `reindex_knowledge` 被调的次数：「换了 embedding 必须重建索引」
 *  这件事只能靠这两个一起看——单看配置存下来了，索引还是旧模型算的那份。 */
let ragCalls: { provider: string; model: string }[];
let reindexCalls: number;
/** 带图那条消息用的附件路径与假数据 URL。 */
const ATT_PATH = "images/猫.png";
const DATA_URL = "data:image/png;base64,iVBORw0KGgo=";
const branchHeads = (key: string) =>
  (branches[key] ?? []).map((b) => ({ id: b.id, label: b.label, created_at: b.created_at, message_count: b.history.length }));
/** 第几次 boot。`vi.resetModules()` 换掉的是模块实例，**挂在 `document` 上的点击委派
 *  不会跟着消失**：旧实例的处理器还会跟着每一次点击一起跑。它们抓着的元素引用已经被
 *  `document.body.innerHTML=` 摘出文档，所以画面上看不出来——但它们照样会调用假后端。
 *  实测的后果：上一条用例（同样用 `slowLoad:"b"`）留下的实例抢先命中了卡点、把
 *  `releaseLoad` 换成了它自己的，于是当前实例这次加载根本没卡住，「过期结果必须丢掉」
 *  那条在守卫被整句删掉的情况下照样变绿。所以假后端只认最新那次 boot。 */
let bootSeq = 0;

const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

async function bootApp(opts?: { failSend?: boolean; hangSend?: boolean; slowLoad?: string; slowGroupLoad?: string; withGroup?: boolean; withGreeter?: boolean; noProvider?: boolean; ackPrivacy?: boolean; seedStorage?: Record<string, string>; noBackups?: boolean; rag?: { embedding_provider_id: string; embedding_model: string }; withImage?: boolean; failAttachment?: boolean }): Promise<void> {
  store = {
    a: [msg("user", "A1"), msg("assistant", "A2"), msg("user", "A3")],
    b: [msg("user", "B1"), msg("assistant", "B2"), msg("user", "B3")],
  };
  // 历史为空 + 有问候语 = 唯一能走到「合成问候气泡」那条分支的局面。
  if (opts?.withGreeter) store.c = [];
  // 带图那条消息只在用到时才挂上去：`store.a` 的长度是别的用例断言里的下标基准。
  if (opts?.withImage) {
    store.a = [...store.a, { ...msg("user", "看这张"), attachments: [{ id: "att1", name: "猫.png", mime: "image/png", path: ATT_PATH }] }];
  }
  // 这段群历史是**照着两个循环里那条跳过规则**挑的：占位（保持沉默 / 未发言）各一条、
  // 同一个发言人连着两条（`showAuthor` 折叠）、用户发言穿插。
  groupStores = {
    g1: [
      gmsg(null, "G1"), gmsg("a", "G2"), gmsg("a", "G3"),
      gmsg("b", "（保持沉默）"), gmsg("b", "G5"), gmsg(null, "G6"), gmsg("a", "（未发言）"),
    ],
    g2: [gmsg(null, "H1"), gmsg("a", "H2")],
  };
  saved = [];
  notified = [];
  streamed = [];
  releaseHang = null;
  releaseLoad = null;
  stalls = 0;
  armStall = null;
  armFail = null;
  branches = {};
  branchSeq = 0;
  retrievalCalls = [];
  backups = opts?.noBackups ? [] : [["backup-2026-08-20.zip", 4096], ["backup-2026-08-19.zip", 2048]];
  restored = [];
  ragCalls = [];
  reindexCalls = 0;
  const myBoot = ++bootSeq;
  const live = () => myBoot === bootSeq;
  vi.resetModules();
  localStorage.clear();
  // 「上次已经看过隐私说明」只能在 import 之前塞进去：main.ts 一加载就读它。
  if (opts?.ackPrivacy) localStorage.setItem("privacy-notice-ack-v1", "1");
  // 同理，「上次存下来的偏好」也只能在 import 之前塞：boot() 一开头就读 localStorage。
  for (const [k, v] of Object.entries(opts?.seedStorage ?? {})) localStorage.setItem(k, v);
  document.body.innerHTML = INDEX_BODY;
  // `document.body.innerHTML=` 换不掉 `<html>` 上的属性，而外观设置写的正是那里——上一条
  // 用例留下的 data-theme/data-font 会一直挂着。这两句是台子的卫生，不是承重墙：量过，
  // 「boot 不读回存下来的主题 / 字号」这两个变异有没有它都一样红（外观那两条用例 boot 了
  // 好几次、每次塞的值不同，光靠陈旧属性糊不过去）。留着是为了让**只 boot 一次**的用例
  // 也能诚实——那种用例断言的属性可能整段是上一条留下的。
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-font");

  const fake = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    // 不是当前这次 boot 的调用一律空转：既不卡、也不写 `store`、也不记 `streamed`。
    if (!live()) return cmd.startsWith("list_") || cmd.startsWith("search") ? [] : null;
    if (armStall === cmd) { armStall = null; await new Promise<void>((r) => { releaseLoad = r; }); }
    if (armFail === cmd) { armFail = null; throw new Error("落盘炸了"); }
    switch (cmd) {
      case "list_characters": return opts?.withGreeter
        ? [character("a", "阿甲"), character("b", "波乙"), character("c", "丙丙", "你好呀，我是丙丙。")]
        : [character("a", "阿甲"), character("b", "波乙")];
      case "list_groups": return opts?.withGroup ? [structuredClone(GROUP), structuredClone(GROUP2)] : [];
      case "load_group_conversation": {
        const gid = String(args?.groupId);
        const rows = structuredClone(groupStores[gid] ?? []);
        if (opts?.slowGroupLoad === gid && stalls++ === 0) await new Promise<void>((r) => { releaseLoad = r; });
        return rows;
      }
      case "save_group_conversation": {
        groupStores[String(args?.groupId)] = structuredClone(args?.history as GroupMessage[]);
        return null;
      }
      // 分支的五个命令照着 lib.rs 的行为写，包括那两句「找不到就报错」——`loadBranch` 与
      // `deleteBranch` 的 catch 分支只有靠真的抛出来才走得到。
      case "list_branches": return branchHeads(String(args?.key));
      case "load_branch": {
        const b = (branches[String(args?.key)] ?? []).find((x) => x.id === String(args?.id));
        if (!b) throw new Error("找不到该分支");
        return structuredClone(b.history);
      }
      case "create_branch": {
        const key = String(args?.key);
        if (!branches[key]) branches[key] = [];
        const label = String(args?.label ?? "");
        branches[key].push({ id: "br-" + ++branchSeq, label: label.trim() ? label : "新分支", created_at: 1_700_000_000, history: structuredClone(args?.history as unknown[]) });
        return branchHeads(key);
      }
      case "delete_branch": {
        const key = String(args?.key);
        const list = branches[key];
        if (!list) throw new Error("找不到会话分支");
        branches[key] = list.filter((b) => b.id !== String(args?.id));
        if (branches[key].length === list.length) throw new Error("找不到该分支");
        return branchHeads(key);
      }
      case "update_branch": {
        const key = String(args?.key);
        const b = (branches[key] ?? []).find((x) => x.id === String(args?.id));
        if (!b) throw new Error("找不到该分支");
        b.history = structuredClone(args?.history as unknown[]);
        return branchHeads(key);
      }
      case "list_providers": return [{ id: "p1", name: "P", api_url: "http://x", default_model: "m", enabled: true, has_api_key: true }];
      case "has_any_provider": return !opts?.noProvider;
      case "load_conversation": {
        const cid = String(args?.characterId);
        // 先读、再卡：模拟「后端已经把当时的历史读出来了，回程慢了一拍」。读在等待
        // 之后的话，卡住期间发生的删改会顺带体现在返回值里，「过期结果里带着已经被
        // 删掉的消息」这个局面就造不出来了。
        const rows = structuredClone(store[cid] ?? []);
        if (opts?.slowLoad === cid && stalls++ === 0) await new Promise<void>((r) => { releaseLoad = r; });
        return rows;
      }
      case "save_conversation": {
        const characterId = String(args?.characterId);
        const history = args?.history as ChatMessage[];
        store[characterId] = structuredClone(history);
        saved.push({ characterId, history: structuredClone(history) });
        return null;
      }
      case "delete_character": {
        const id = String(args?.id);
        delete store[id];
        return [character("a", "阿甲"), character("b", "波乙")].filter((c) => c.id !== id);
      }
      case "get_rag_config": return opts?.rag ?? { embedding_provider_id: "", embedding_model: "" };
      case "set_rag_config": {
        const cfg = args?.config as { embedding_provider_id?: string; embedding_model?: string } | undefined;
        ragCalls.push({ provider: String(cfg?.embedding_provider_id ?? ""), model: String(cfg?.embedding_model ?? "") });
        return null;
      }
      // 真后端返回的是重建了多少个资料块，界面把这个数念到提示里，所以给个固定值。
      case "reindex_knowledge": { reindexCalls++; return 7; }
      case "list_backups": return structuredClone(backups);
      case "backup_all": {
        backups = [["backup-刚备的.zip", 8192], ...backups];
        return "X:/test/backups/backup-刚备的.zip";
      }
      case "restore_backup": { restored.push(String(args?.backupName)); return null; }
      // 气泡里的图不是渲染时就有 src 的：先画空的，再由 hydrateBubbleImages 拿这个命令去补。
      case "load_attachment_data_url": {
        if (opts?.failAttachment) throw new Error("读不出来");
        return DATA_URL;
      }
      case "debug_retrieval": {
        retrievalCalls.push({ characterId: String(args?.characterId), query: String(args?.query) });
        // 命中与否由 query 决定：这样「查询词根本没送下来」和「命中了但没画出来」是
        // 两种不同的可观察结果，不会互相盖住。
        return String(args?.query).includes("红茶")
          ? [{ chunk_id: "x1", document_id: "d1", document_name: "茶叶手册", text: "红茶产自茶树的叶子", score: 0.4237 }]
          : [];
      }
      case "data_location": return { dir: "X:/test", portable: false };
      case "cancel_request": {
        // 真实后端在这里中断流并让命令返回；假后端照做，一个 delta 都不发。
        releaseHang?.();
        releaseHang = null;
        return null;
      }
      default: return cmd.startsWith("list_") || cmd.startsWith("search") ? [] : null;
    }
  };

  vi.doMock("./api", () => ({
    invoke: fake,
    streamCommand: async (cmd: string, args?: Record<string, unknown>) => {
      if (!live()) return undefined;
      // 记下每次上行的 history：占位有没有被喂回模型，只有从这里能看出来。
      const history = (args?.history as { role?: string; content?: string }[]) ?? [];
      streamed.push({ cmd, history: history.map((m) => `${m.role}:${m.content}`) });
      // 失败分支要真从 streamCommand 抛出来：`sendDirect` 的 catch 是唯一写错误文案的地方，
      // 用别的办法伪造那段文字就等于绕开被测代码。
      if (opts?.failSend && cmd === "send_message") throw new Error("connection refused");
      // 「一个字都没流回来就被停掉」这个局面同理：只能靠真的卡在这个 await 上，
      // 等 `cancel_request` 放开——`reply.content` 为空是走到那句占位的唯一条件。
      if (opts?.hangSend && cmd === "send_message") await new Promise<void>((r) => { releaseHang = r; });
      return undefined;
    },
  }));
  vi.doMock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: () => {} }));
  vi.doMock("@tauri-apps/plugin-notification", () => ({
    isPermissionGranted: async () => true,
    requestPermission: async () => "granted",
    sendNotification: (n: { title?: string; body?: string }) => notified.push(String(n?.body ?? "")),
  }));
  // 通知只在窗口失焦时发；happy-dom 默认是聚焦的，不按住这一下那条分支根本不会跑。
  vi.spyOn(document, "hasFocus").mockReturnValue(false);

  await import("./main");
  await flush();
}

const q = <T extends Element>(sel: string): T => {
  const el = document.querySelector<T>(sel);
  if (!el) throw new Error(`测试台找不到 ${sel}`);
  return el;
};
const click = async (sel: string): Promise<void> => { (q(sel) as HTMLElement).click(); await flush(); };
const texts = (): string[] =>
  [...document.querySelectorAll("#messages .message-row .bubble-text")].map((e) => e.textContent?.trim() ?? "");
/** 侧栏当前高亮的行。`active` 在外层 `.char-item` 上，`data-char`/`data-group` 在里层按钮上。 */
const activeRows = (): string[] =>
  [...document.querySelectorAll(".char-item.active .char-pick")]
    .map((e) => e.getAttribute("data-char") ?? "g:" + e.getAttribute("data-group"));
const multiBarShown = (): boolean => !q("#multi-bar").classList.contains("hidden");
/** 分支面板里每一行的 `[标签, 条数]`。 */
const branchRows = (): string[][] =>
  [...document.querySelectorAll("#branch-list .fav-item")].map((e) => [
    e.querySelector("b")?.textContent ?? "",
    e.querySelector("p")?.textContent ?? "",
  ]);
/** 当前还挂在页面上的提示条。它们 3.2 秒后才自己走，用例跑不了那么久。 */
const toasts = (): string[] => [...document.querySelectorAll(".toast")].map((e) => e.textContent ?? "");
/** 某个 picker 里带 `active` 的那几档（正常只该有一档）。 */
const activePicker = (sel: string, attr: string): (string | null)[] =>
  [...q(sel).querySelectorAll(`[${attr}]`)].filter((b) => b.classList.contains("active")).map((b) => b.getAttribute(attr));
/** 翻转「系统偏好深色」。happy-dom 把它放在 `happyDOM.settings.device` 上，`matchMedia`
 *  每次读的时候现算——但改设置**不发 change 事件**（实测 0 次），所以 main.ts 里那个
 *  `matchMedia(...).addEventListener("change")` 在这个台子上够不着，能观察到的只有
 *  「再点一次 system 档」这条路。 */
const setSystemDark = (on: boolean): void => {
  (window as unknown as { happyDOM: { settings: { device: { prefersColorScheme: string } } } })
    .happyDOM.settings.device.prefersColorScheme = on ? "dark" : "light";
};

describe("main.ts 端到端：会话切换与消息游标", () => {
  // 用例失败时可能走不到 `releaseLoad!()` 那一行，于是那次加载一直挂着；等下一个用例
  // 已经 `resetModules` + 换过 `document.body` 之后它才继续跑，就会把上一份模块的渲染
  // 结果写进别人的 DOM。表现是「改 A 处的代码，挂掉的却是根本不碰 A 的用例」——
  // 实测遇到过，会让变异测试的结论整个不可信。所以这里无条件兜底放开并排干。
  afterEach(async () => {
    releaseHang?.();
    releaseHang = null;
    releaseLoad?.();
    releaseLoad = null;
    await flush(10);
  });

  it("对照组：删除机器在这个测试台里确实通着", async () => {
    // 这条必须先绿。没有它，下一条「什么都没删」可能只是因为删除根本没接上——
    // 那样的绿是假绿，而这正是要证明的东西的反面。
    await bootApp();
    await click('[data-char="a"]');
    expect(texts()).toEqual(["A1", "A2", "A3"]);

    await click("#multi-btn");
    expect(multiBarShown()).toBe(true);
    await click('[data-select="1"]');
    expect(q("#multi-count").textContent).toContain("1");

    await click("#multi-delete");
    expect(texts()).toEqual(["A1", "A3"]);
    expect(saved[saved.length - 1]).toEqual({ characterId: "a", history: [expect.objectContaining({ content: "A1" }), expect.objectContaining({ content: "A3" })] });
  });

  it("在 A 里选中第 2 条 → 切到 B → 点删除，B 一条都不能少", async () => {
    // P1 修的就是这个：多选态存的是**下标**，切会话不清就会对着新会话的同一下标下手。
    await bootApp();
    await click('[data-char="a"]');
    await click("#multi-btn");
    await click('[data-select="1"]');
    expect(multiBarShown()).toBe(true);

    await click('[data-char="b"]');
    expect(texts()).toEqual(["B1", "B2", "B3"]);
    // 界面判据：多选栏必须已经收起——状态清了而栏还挂着，用户点它就又对着不存在的消息操作
    expect(multiBarShown()).toBe(false);

    // 数据判据：就算硬点那个按钮，也不许动 B 的历史
    await click("#multi-delete");
    expect(texts()).toEqual(["B1", "B2", "B3"]);
    expect(store.b.map((m) => m.content)).toEqual(["B1", "B2", "B3"]);
    // 这里允许一次「空写」：`deleteSelected` 在选择集为空时也会无条件落盘一次
    // （splice 了 0 条、内容不变）。而且这一下是测试硬点出来的——多选栏已经收起，
    // 真实用户点不到。所以判据卡内容而不是「有没有写过」：针对 B 的每一次落盘都
    // 必须是完整三条，且全程没有任何一次落盘变短过。
    for (const w of saved.filter((s) => s.characterId === "b")) {
      expect(w.history.map((m) => m.content)).toEqual(["B1", "B2", "B3"]);
    }
    expect(saved.some((s) => s.history.length < 3)).toBe(false);
  });

  it("回复引用不跟着会话走", async () => {
    // 表现过的样子：引用栏还挂着 A 里的某句话，发出去的却是 B 的消息。
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-reply="direct:0"]');
    expect(q("#reply-chip").classList.contains("hidden")).toBe(false);
    expect(q("#reply-chip-label").textContent).toContain("A1");

    await click('[data-char="b"]');
    expect(q("#reply-chip").classList.contains("hidden")).toBe(true);
  });

  it("就地编辑游标不跟着会话走", async () => {
    // 不清的话，保存时会把旧会话的下标写进新会话的数组。
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-edit-msg="direct:0"]');
    expect(document.querySelector("#messages textarea")).toBeTruthy();

    await click('[data-char="b"]');
    expect(document.querySelector("#messages textarea")).toBeNull();
    expect(texts()).toEqual(["B1", "B2", "B3"]);
  });

  it("删掉正开着的那个角色，多选与回复引用必须一起收掉", async () => {
    // 另一条清零路径：切会话走 `beginSession`，而**角色被删**走 `clearSession`。
    // 两处都要清零，上面四条只压住了前一条——把 `clearSession` 里的清零撤掉，
    // 那四条全绿。这条就是为那半边写的。
    //
    // 漏掉它的代价不只是「栏还挂着」：`clearSession` 把 `mode` 置成 null，而
    // `deleteSelected` 取的是 `session.mode==="direct"?direct:groupHistory`——
    // null 落到 else。于是一个还挂着的多选栏，下一次点删除会去动**群聊**历史。
    await bootApp();
    await click('[data-char="a"]');
    // 顺序有讲究：多选态下 `bubble.ts` 根本不铸造行内动作（`env.multiSelect?"":…`），
    // 所以回复得先点，再进多选。
    await click('[data-reply="direct:0"]');
    await click("#multi-btn");
    await click('[data-select="1"]');
    expect(multiBarShown()).toBe(true);
    expect(q("#reply-chip").classList.contains("hidden")).toBe(false);

    // 走真实的删除角色路径：侧栏铅笔 → 编辑器里的删除 → 确认框的确认
    await click('[data-edit-char="a"]');
    await click("#char-delete");
    expect(q("#confirm-overlay").classList.contains("hidden")).toBe(false);
    await click("#confirm-ok");

    expect(document.querySelector('[data-char="a"]')).toBeNull(); // 真的删掉了，不是没跑
    expect(multiBarShown()).toBe(false);
    expect(q("#reply-chip").classList.contains("hidden")).toBe(true);
    expect(texts()).toEqual([]);
  });

  it('单条删除走 data-del="kind:index"，跟它 5 个同族一样命中即退出', async () => {
    // 这颗按钮原先是 `data-del-direct` / `data-del-group` 两个属性名，而且名字是
    // `'data-del-'+kind` 拼出来的、静态扫不到。现在并成一个、与 reply/edit-msg/
    // star/branch 同形，委派器里两条分支也合成了一条——所以这里真点一次确认它通着。
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-del="direct:1"]');
    expect(texts()).toEqual(["A1", "A3"]);
    expect(store.a.map((m) => m.content)).toEqual(["A1", "A3"]);
  });

  it("发送失败的红气泡与「重试」当场就在，但那句占位不入库，切走切回就没了", async () => {
    // 这条压住两件事，前一半没变、后一半是有意改的：
    //
    // 没变的：错误态**没有任何落盘字段承载**。`ChatMessage` 上原先有个 `error?:boolean`，
    // 但 Rust 侧的 `ChatMessage` 没有这个字段、serde 默认忽略未知字段，所以它在
    // `save_conversation` 的命令边界上就没了；红气泡与「重试」从来是靠 `content`
    // 前缀（`isSendFailure`）判定的。
    //
    // 改了的：这条判据原先断言「切走切回照样在」——那意味着「发送失败：Error: …」
    // 被当成一条普通的助手正文存进了历史，下一轮再连同内部错误信息一起喂回模型。
    // 现在 `persistDirect` 与 `send_message` 两个出口都过 `withoutUiPlaceholders`，
    // 于是**内存里那份照旧**（用户当场看得见红气泡、点得到重试），落盘的那份不带它。
    // 代价是失败记录不再持久，切走切回就没了——这是选定的取舍，不是回归。
    await bootApp({ failSend: true });
    await click('[data-char="a"]');
    const input = q<HTMLTextAreaElement>("#input");
    input.value = "喂";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("#send");
    await flush(20);

    // 内存里的那份：用户当场看到的东西一个都不能少
    expect(texts()[texts().length - 1]).toContain("发送失败：");
    expect(document.querySelector("#messages .bubble.error")).toBeTruthy();
    expect(document.querySelector("[data-retry]")).toBeTruthy();

    // 落盘的那份：用户那句「喂」在，占位不在
    expect(store.a.map((m) => m.content)).toEqual(["A1", "A2", "A3", "喂"]);

    // 失败**不发**桌面通知：这是那个布尔标志唯一的消费方（原先是 `(reply as any).error`，
    // 现在是函数内的 `failed`），换掉它就得有人盯着。
    expect(notified).toEqual([]);

    // 切走再切回 = 从落盘数据重新读一遍，占位就该不在了
    await click('[data-char="b"]');
    await click('[data-char="a"]');
    expect(texts()).toEqual(["A1", "A2", "A3", "喂"]);
    expect(document.querySelector("#messages .bubble.error")).toBeNull();
    expect(document.querySelector("[data-retry]")).toBeNull();
  });

  it("失败一次再发一次，第二次上行的 history 里没有那句「发送失败：…」", async () => {
    // 这条是**量出来的**那个症状本身，也是做这次改动的理由。改之前第二次
    // `send_message` 收到的 history 是
    //   ["user:A1","assistant:A2","user:A3","user:喂",
    //    "assistant:发送失败：Error: connection refused","user:再试"]
    // 那句 `Error: connection refused` 是内部错误信息，模型会当成角色说过的话，
    // 于是它可能在下一句回复里「解释」自己刚才为什么连不上。
    //
    // 光在落盘出口过滤治不了它：上行的 history 取自**内存里的** `direct.slice(0,-1)`，
    // 不重开软件根本走不到落盘那份。所以两个出口都得过——这条用例卡的正是上行那个。
    await bootApp({ failSend: true });
    await click('[data-char="a"]');
    const input = q<HTMLTextAreaElement>("#input");

    input.value = "喂";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("#send");
    await flush(20);
    expect(document.querySelector("#messages .bubble.error")).toBeTruthy(); // 第一次真失败了

    input.value = "再试";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("#send");
    await flush(20);

    const sends = streamed.filter((s) => s.cmd === "send_message");
    expect(sends.length).toBe(2); // 两次都真上行了，不是第二次没发出去
    expect(sends[0].history).toEqual(["user:A1", "assistant:A2", "user:A3", "user:喂"]);
    // 第二次：占位不在，用户那两句都在，顺序不变
    expect(sends[1].history).toEqual(["user:A1", "assistant:A2", "user:A3", "user:喂", "user:再试"]);
    expect(sends[1].history.some((h) => h.includes("发送失败："))).toBe(false);
    expect(sends[1].history.some((h) => h.includes("connection refused"))).toBe(false);
  });

  it("一个字都没流回来就按停止：气泡当场显示「（已停止）」，但同样不入库", async () => {
    // `（已停止）` 与「发送失败：」是同一性质的东西——**前端在异常路径上凭空写的文字**，
    // 模型一个字都没说。所以它走同一条规则：内存里留着让用户看见，落盘那份不带它。
    // 单独为它写一条，是因为上面两条走的是 catch 分支，这条走的是 try 的正常出口
    // （`if(!reply.content)reply.content=STOPPED_PLACEHOLDER`），两段代码互不覆盖。
    await bootApp({ hangSend: true });
    await click('[data-char="a"]');
    const input = q<HTMLTextAreaElement>("#input");
    input.value = "喂";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    await click("#send");
    // 忙碌态下发送键就是停止键，这一下走的是真实的 `stop()`（含 `cancel_request`）
    expect(q<HTMLButtonElement>("#send").classList.contains("stop")).toBe(true);
    await click("#send");
    await flush(20);

    expect(texts()).toEqual(["A1", "A2", "A3", "喂", "（已停止）"]);
    expect(store.a.map((m) => m.content)).toEqual(["A1", "A2", "A3", "喂"]);

    await click('[data-char="b"]');
    await click('[data-char="a"]');
    expect(texts()).toEqual(["A1", "A2", "A3", "喂"]);
  });

  it("成功的回复在失焦时**会**发通知——上一条的对照组", async () => {
    // 没有这条，「失败不发通知」可能只是因为通知在这个测试台里根本发不出去。
    await bootApp();
    await click('[data-char="a"]');
    const input = q<HTMLTextAreaElement>("#input");
    input.value = "喂";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("#send");
    await flush(20);
    expect(notified.length).toBeGreaterThan(0);
  });

  it("对照组：慢一拍的加载只要没过期，照样会落到界面上", async () => {
    // 没有这条，下面两条「A 的历史没被画进来」可能只是因为那次慢加载**永远不落地**——
    // 那样的绿证明不了守卫在起作用，只证明测试台把那条路堵死了。
    await bootApp({ slowLoad: "b" });
    expect(texts()).toEqual(["A1", "A2", "A3"]); // 启动自动进了 a（加载不卡）

    (q('[data-char="b"]') as HTMLElement).click();
    await flush(3);
    expect(texts()).toEqual(["A1", "A2", "A3"]); // 还卡在 load_conversation 上，界面没动

    releaseLoad!();
    await flush(20);
    expect(texts()).toEqual(["B1", "B2", "B3"]);
    expect(q("#header-name").textContent).toContain("波乙");
  });

  it("切走之后才回来的历史必须丢掉：不许把 B 的消息画进 A 的窗口", async () => {
    // 这是 P0「分支跨会话写坏数据」那次修的守卫，此前**一条用例都没压住**：
    // `selectCharacter` 在 await 之后要再问一次「这次选择还是当前会话吗」，否则慢一拍
    // 的加载结果会盖掉用户已经切过去的那个会话。而它的危险不止是显示错——`direct`
    // 被换成 B 的数组之后，`character` 却是 A，下一次落盘就把 B 的历史写进 A 的文件。
    await bootApp({ slowLoad: "b" });

    (q('[data-char="b"]') as HTMLElement).click(); // b 的加载卡住
    await flush(3);
    await click('[data-char="a"]'); // 切回 a：a 的加载不卡，立刻落地
    expect(texts()).toEqual(["A1", "A2", "A3"]);

    releaseLoad!(); // 现在 b 的结果回来了，但它已经过期
    await flush(20);
    expect(texts()).toEqual(["A1", "A2", "A3"]);
    expect(q("#header-name").textContent).toContain("阿甲");
    // 数据判据：过期结果不许顺着 `direct` 流到落盘出口去
    await click('[data-del="direct:1"]');
    expect(store.a.map((m) => m.content)).toEqual(["A1", "A3"]);
    expect(store.b.map((m) => m.content)).toEqual(["B1", "B2", "B3"]);
  });

  it("切走又切回同一个角色：过期的那次加载不许把已经删掉的消息带回来", async () => {
    // 上一条只压住了守卫「至少有一半在起作用」。守卫两半是有分工的：
    //   `character?.id!==cid`      —— 认「切去了别的会话」
    //   `!session.isCurrent(...)`  —— 还认「同一个会话被重新进了一次」（epoch 变了）
    // 走开又走回来时，前一半看到的两个 id 是相等的，只有 epoch 那半能认出过期。
    // 实测：把 epoch 那半删掉、只留 id 那半，上面那条照绿——这条是专为它写的。
    //
    // 后果是真丢数据，不只是画面闪一下：过期结果里带着删除前的历史，它一落进
    // `direct`，下一次落盘就把删掉的消息又写回文件。
    await bootApp({ slowLoad: "b" });

    (q('[data-char="b"]') as HTMLElement).click(); // 第一次进 b：后端已读到 B1/B2/B3，回程卡住
    await flush(3);
    await click('[data-char="a"]');
    await click('[data-char="b"]'); // 第二次进 b：这次不卡（只卡第一次）
    expect(texts()).toEqual(["B1", "B2", "B3"]);

    await click('[data-del="direct:1"]'); // 删掉 B2 并落盘
    expect(texts()).toEqual(["B1", "B3"]);
    expect(store.b.map((m) => m.content)).toEqual(["B1", "B3"]);

    releaseLoad!(); // 过期结果回来了，里面 B2 还在
    await flush(20);
    expect(texts()).toEqual(["B1", "B3"]);
    expect(store.b.map((m) => m.content)).toEqual(["B1", "B3"]);
  });

  it("群聊那一侧的守卫是另一份拷贝，单独压一次", async () => {
    // `selectGroup` 里那句守卫和 `selectCharacter` 里那句逐字一样，但它是**另一份**：
    // 只删单聊那句、群聊那句留着，上面那条照绿；反过来也一样。这条卡的是群聊那份。
    //
    // 这里必须是**群→群**：跨种类切走时，过期那次调用收尾的 `renderSelectedHistory`
    // 按当前模式取数组，于是即便 `groupHistory` 已经被旧结果盖掉，画面上也看不出来
    // ——实测过，那样写的话把群聊守卫整句删掉测试仍然全绿，是条假判据。
    await bootApp({ withGroup: true, slowGroupLoad: "g1" });
    expect(texts()).toEqual(["A1", "A2", "A3"]); // 启动自动进了角色 a

    (q('[data-group="g1"]') as HTMLElement).click(); // g1 的群历史卡住
    await flush(3);
    await click('[data-group="g2"]'); // 切到 g2：它不卡，立刻落地
    expect(texts()).toEqual(["H1", "H2"]);

    releaseLoad!(); // g1 的结果回来了，但已经过期
    await flush(20);
    expect(texts()).toEqual(["H1", "H2"]);
    expect(q("#header-name").textContent).toContain("群俩");
  });

  it("切走又切回同一个群：过期的那次加载同样不许把已经删掉的消息带回来", async () => {
    // 群聊那份守卫的两半和单聊一样有分工，而上一条只压住了「至少有一半在起作用」
    // ——实测把 epoch 那半删掉、只留 `group?.id!==gid`，上一条照绿。这条补的是它。
    //
    // 两份拷贝各自都要压到，是因为下一步就要把 `selectCharacter`/`selectGroup` 并成
    // 一个共用实现：合并之后这两条会同时压在**同一句**守卫上，谁少一条都看不出漏。
    await bootApp({ withGroup: true, slowGroupLoad: "g1" });

    (q('[data-group="g1"]') as HTMLElement).click(); // 第一次进 g1：后端已读到 7 条，回程卡住
    await flush(3);
    await click('[data-group="g2"]');
    await click('[data-group="g1"]'); // 第二次进 g1：这次不卡
    expect(texts()).toEqual(["G1", "G2", "G3", "G5", "G6"]);

    await click('[data-del="group:1"]'); // 删掉 G2（数组下标 1）并落盘
    expect(texts()).toEqual(["G1", "G3", "G5", "G6"]);
    expect(groupStores.g1.some((m) => m.content === "G2")).toBe(false);

    releaseLoad!(); // 过期结果回来了，里面 G2 还在
    await flush(20);
    expect(texts()).toEqual(["G1", "G3", "G5", "G6"]);
    expect(groupStores.g1.some((m) => m.content === "G2")).toBe(false);
  });

  it("发送中不许切会话：busy 拦截合并后只剩一份，单聊与群聊都撞在它上面", async () => {
    // 拦的是 `selectSession` 的第一句 `if(session.busy)return;`。合并前它是两份逐字拷贝，
    // 合并后是全程序唯一一份——而它此前一条用例都没有：整句删掉，105 个测试照样全绿。
    // 后果不是「界面慢一拍」：请求还挂在阿甲身上，切走之后那次流回来会按**当时**的
    // 会话收尾，等于把阿甲的回复写进波乙的窗口。
    await bootApp({ hangSend: true, withGroup: true });
    await click('[data-char="a"]');
    const input = q<HTMLTextAreaElement>("#input");
    input.value = "喂";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("#send");
    expect(q<HTMLButtonElement>("#send").classList.contains("stop")).toBe(true);

    await click('[data-char="b"]');
    expect(texts().slice(0, 4)).toEqual(["A1", "A2", "A3", "喂"]);
    expect(activeRows()).toEqual(["a"]);
    await click('[data-group="g1"]'); // 跨种类也一样拦
    expect(texts().slice(0, 4)).toEqual(["A1", "A2", "A3", "喂"]);
    expect(activeRows()).toEqual(["a"]);

    await click("#send"); // 停止，把挂着的那次流收干净
    await flush(20);
    expect(activeRows()).toEqual(["a"]);
  });

  it("草稿跟着会话走：收尾里的 loadDraft 同样只剩一份", async () => {
    // 押的是收尾四步的最后一步。删掉它，切会话时输入框会**留着上一个会话的半截话**，
    // 下一次发送就把它发给了错的人。
    await bootApp();
    await click('[data-char="a"]');
    const input = q<HTMLTextAreaElement>("#input");
    const type = (s: string) => {
      input.value = s;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("写给阿甲的一半");
    await click('[data-char="b"]');
    expect(input.value).toBe(""); // 波乙没有草稿，上一句不许漏过来
    type("写给波乙的一半");
    await click('[data-char="a"]');
    expect(input.value).toBe("写给阿甲的一半");
    await click('[data-char="b"]');
    expect(input.value).toBe("写给波乙的一半");
  });

  it("侧栏高亮跟着会话走：当前会话那一行，且只有那一行", async () => {
    // `active` 是 `renderSidebar` 按 `session.mode` + 当前 id 重算出来的。本来想用这条压住
    // 收尾里的 `renderSidebar()`，量出来压不住——而且不是测试的问题：切一次会话侧栏其实被
    // **重画了两次**（收尾一次，`renderSelectedHistory` → `renderHistory` 尾巴上又一次），
    // 两处各自删掉都是绿的，因为另一处顶上了。所以这条押的是高亮表达式本身：把 " active"
    // 改成 ""，单聊那半边和群聊那半边分别当场挂，群聊那半边只有这条能抓住。
    // 收尾那次仍然不能顺手删：`session.mode` 为空时 `renderHistory` 在尾巴之前就
    // `empty();return` 了，那条路上收尾那次是唯一的重画。
    await bootApp({ withGroup: true });
    await click('[data-char="a"]');
    expect(activeRows()).toEqual(["a"]);
    await click('[data-char="b"]');
    expect(activeRows()).toEqual(["b"]);
    await click('[data-group="g1"]');
    expect(activeRows()).toEqual(["g:g1"]);
    await click('[data-group="g2"]');
    expect(activeRows()).toEqual(["g:g2"]);
    await click('[data-char="a"]');
    expect(activeRows()).toEqual(["a"]);
  });

  it("群聊渲染：占位消息跳过，且跳过的那条不参与「同一个人连着说」的折叠", async () => {
    // 群聊那条渲染循环此前**一条端到端用例都没有**，而它和单聊那条有 7 行逐字重复。
    // 这里先把它的可观察行为钉住：哪些消息不出现、谁头上带名字。
    await bootApp({ withGroup: true });
    await click('[data-group="g1"]');

    // 「（保持沉默）」与「（未发言）」都不出现——它们是后端的占位，不是发言
    expect(texts()).toEqual(["G1", "G2", "G3", "G5", "G6"]);

    // 作者名只在「换人了」时出现。关键在 G5：它前面那条（保持沉默）是被 `continue`
    // 跳过的，而 `continue` 发生在更新 prevSender **之前**，所以 G5 眼里的上一个
    // 发言人还是 G3 的作者（阿甲）——于是 G5 必须带上「波乙」。
    const authors = [...document.querySelectorAll("#messages .message-row")].map(
      (r) => r.querySelector(".message-author .role-tag")?.textContent?.trim() ?? "",
    );
    expect(authors).toEqual(["", "阿甲", "", "波乙", ""]);
    // 名字条本身的有无要单独断一次：用户发言那两条走的是 `showAuthor:isUser?false:…`
    // 这个覆盖，而用户行的名字**不带** `.role-tag`，光看上面那串它俩是分不出来的。
    const hasAuthorBar = [...document.querySelectorAll("#messages .message-row")].map(
      (r) => !!r.querySelector(".message-author"),
    );
    expect(hasAuthorBar).toEqual([false, true, false, true, false]);
  });

  it("合成的问候气泡只给回复/复制：它在 direct[] 里根本不存在，带下标的动作一个都不能有", async () => {
    // 这条补的是一个**实测出来的漏网变异**：把 `synthetic` 这个透传参数删掉，全套测试
    // 当时照绿。而它不是装饰——问候气泡是渲染时凭空合成的，`direct[]` 是空数组，所以
    // `data-del="direct:0"` / `data-star="direct:0"` 指向的下标不存在。
    await bootApp({ withGreeter: true });
    await click('[data-char="c"]');
    expect(texts()).toEqual(["你好呀，我是丙丙。"]);
    expect(store.c).toEqual([]); // 真的是合成的，没有落盘

    // 只有这两颗「一次性」按钮（不带 kind:index）
    expect(document.querySelectorAll("#messages [data-reply-transient]").length).toBe(1);
    expect(document.querySelectorAll("#messages [data-copy-transient]").length).toBe(1);
    // 任何带下标的动作都不许出现
    for (const attr of ["data-del", "data-star", "data-branch", "data-edit-msg", "data-regen", "data-reply"])
      expect(document.querySelectorAll(`#messages [${attr}]`).length, attr).toBe(0);

    // 多选是 `synthetic` 的第二个消费点（bubble.ts 里 `env.multiSelect&&!opts?.synthetic`）：
    // 勾选框也不能出现，否则用户能选中一条不存在的消息再点删除。
    await click("#multi-btn");
    expect(multiBarShown()).toBe(true);
    expect(document.querySelectorAll("#messages [data-select]").length).toBe(0);
  });

  // ===== 会话分支 =====
  // 这六个函数（openBranches/renderBranches/loadBranch/forkFrom/deleteBranch/
  // backToMainlineAndLoad）此前一条行为用例都没有，而它们各自手写了一遍同样的
  // 「结果回来时还是不是原来那个会话」判断。先把行为钉住，再动那段重复。

  it("分支全流程：从某条消息分出去、加载它、返回主线、再删掉", async () => {
    await bootApp();
    await click('[data-char="a"]');
    expect(texts()).toEqual(["A1", "A2", "A3"]);

    await click('[data-branch="direct:1"]'); // 从第 2 条分出去，只带前两条
    await flush(10);
    expect(branches["d:a"].map((b) => (b.history as { content: string }[]).map((m) => m.content))).toEqual([["A1", "A2"]]);
    // forkFrom 成功后自己把面板打开了，所以这里不用再点「会话分支」
    expect(q("#branch-overlay").classList.contains("hidden")).toBe(false);
    expect(q("#branch-mainline").textContent).toBe("当前在主线");
    expect(branchRows()).toEqual([["分支 3 条", "2 条消息"]]); // 标签数的是分叉时的总条数，不是带走的条数

    await click('[data-branch-load="br-1"]');
    await flush(10);
    expect(texts()).toEqual(["A1", "A2"]);
    expect(q("#branch-overlay").classList.contains("hidden")).toBe(true);

    await click("#branch-btn"); // 再打开一次：这次它知道自己在分支上
    await flush(10);
    expect(q("#branch-mainline span").textContent).toBe("当前在分支「分支 3 条」");
    expect(branchRows()).toEqual([["分支 3 条", "2 条消息"]]);
    expect(document.querySelectorAll("[data-branch-load]").length).toBe(0); // 当前这条不给「加载」
    expect(q("#branch-list button").textContent).toBe("当前");

    await click("[data-branch-mainline]");
    await flush(10);
    expect(texts()).toEqual(["A1", "A2", "A3"]);
    expect(q("#branch-overlay").classList.contains("hidden")).toBe(true);

    await click("#branch-btn");
    await flush(10);
    await click('[data-branch-del="br-1"]');
    expect(q("#confirm-overlay").classList.contains("hidden")).toBe(false);
    await click("#confirm-ok");
    await flush(10);
    expect(branches["d:a"]).toEqual([]);
    expect(branchRows()).toEqual([]);
    expect(q("#branch-list").textContent).toContain("还没有分支");
  });

  it("分支加载慢了一拍：人已经切到别的会话，那份历史就不许再落下来", async () => {
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-branch="direct:1"]');
    await flush(10);

    stallNext("load_branch");
    await click('[data-branch-load="br-1"]');
    await click('[data-char="b"]');
    expect(texts()).toEqual(["B1", "B2", "B3"]);

    releaseLoad!();
    await flush(20);
    expect(texts()).toEqual(["B1", "B2", "B3"]); // 阿甲的分支没画进波乙的窗口
    expect(activeRows()).toEqual(["b"]);
  });


  it("改完一条消息但落盘失败：单聊群聊共用同一句「保存失败」提示，不是静默咽下去", async () => {
    // 押的是 saveEdit 里那句合并后的 try/catch。合并前单聊群聊各有一份逐字相同的 catch，
    // 合并成一份之后，「两条路都还会提示」这件事必须有人押着——去掉这句 try/catch 之前，
    // 全套没有任何用例走过落盘失败那条路。
    await bootApp({ withGroup: true });
    await click('[data-char="a"]');
    await flush(10);
    failNext("save_conversation");
    await click('[data-edit-msg="direct:1"]');
    const ta = document.querySelector<HTMLTextAreaElement>(".edit-textarea");
    if (ta) ta.value = "改了但存不下去";
    await click("[data-save-edit]");
    await flush(20);
    expect(q(".toast.error").textContent).toContain("保存失败");

    await click('[data-group="g1"]');
    await flush(10);
    failNext("save_group_conversation");
    await click('[data-edit-msg="group:1"]');
    const ta2 = document.querySelector<HTMLTextAreaElement>(".edit-textarea");
    if (ta2) ta2.value = "群里改了但存不下去";
    await click("[data-save-edit]");
    await flush(20);
    expect(document.querySelectorAll(".toast.error").length).toBe(2);
  });

  it("群里多选删除：写的是群那份，单聊那份一个字都不动", async () => {
    // 「改哪份行」和「往哪儿落盘」现在都由同一个 kind 推出来（historyOf / persistOf）。
    // 把落盘那一侧单独拧到单聊去，删除会在内存里生效、却永远写不进群的文件——切走再回来
    // 那条消息就自己回来了。此前没有任何用例押着这个配对。
    await bootApp({ withGroup: true });
    await click('[data-char="a"]');
    await flush(10);
    const directBefore = JSON.stringify(store.a);
    const savedBefore = saved.length;
    await click('[data-group="g1"]');
    await flush(10);
    await click("#multi-btn");
    await click('[data-select="1"]');
    await click("#multi-delete");
    await flush(20);
    expect(groupStores.g1.length).toBe(6); // 7 → 6，真的写进了群那份
    expect(JSON.stringify(store.a)).toBe(directBefore);
    expect(saved.length).toBe(savedBefore); // 没有多发一次 save_conversation
  });

  it("群里收藏一条：写的是群那份，单聊那份一个字都不动", async () => {
    // 同一个配对的另一半：toggleStar 也是「改这份行、写那份文件」，拧开之后星标只在内存里。
    await bootApp({ withGroup: true });
    await click('[data-char="a"]');
    await flush(10);
    const directBefore = JSON.stringify(store.a);
    const savedBefore = saved.length;
    await click('[data-group="g1"]');
    await flush(10);
    await click('[data-star="group:0"]');
    await flush(20);
    expect(groupStores.g1[0].starred).toBe(true);
    expect(JSON.stringify(store.a)).toBe(directBefore);
    expect(saved.length).toBe(savedBefore);
  });

  it("在分支上发言：写的是分支，主线一个字都不动", async () => {
    // 押的是 `persistHistory` 里那句「在分支上就写分支」。此前没有任何用例押着它：把它反
    // 过来写（分支上也照样写主线）全套照样绿，而后果是在分支上聊天会**静默盖掉主线**。
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-branch="direct:1"]'); // 从第 2 条分出去，带走前两条
    await flush(10);
    await click('[data-branch-load="br-1"]');
    await flush(10);

    const mainlineBefore = JSON.stringify(store.a);
    const input = q<HTMLTextAreaElement>("#input");
    input.value = "在分支上说一句";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("#send");
    await flush(30);

    // 落到分支里的是三条：那条还空着的助手气泡不入库（发送那条路走的是 direct.slice(0,-1)）。
    expect((branches["d:a"][0].history as ChatMessage[]).map((m) => m.content)).toEqual(["A1", "A2", "在分支上说一句"]);
    expect(JSON.stringify(store.a)).toBe(mainlineBefore); // 主线原封不动
    expect(saved).toEqual([]); // save_conversation 一次都没发过
  });

  it("在群的分支上发言：写的是分支，群主线一个字都不动", async () => {
    // 群聊那半边要单独押：合并之后「写哪些行、主线那条命令怎么叫」是 `persistGroup` 自己
    // 交给 `persistHistory` 的两个参数，写错了只有群聊这边看得出来。
    await bootApp({ withGroup: true });
    await click('[data-group="g1"]');
    await click('[data-branch="group:1"]');
    await flush(10);
    await click('[data-branch-load="br-1"]');
    await flush(10);

    const mainlineBefore = JSON.stringify(groupStores.g1);
    const input = q<HTMLTextAreaElement>("#input");
    input.value = "在群的分支上说一句";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("#send");
    await flush(40);

    const rows = (branches["g:g1"][0].history as GroupMessage[]).map((m) => m.content);
    expect(rows.slice(0, 2)).toEqual(["G1", "G2"]);
    expect(rows).toContain("在群的分支上说一句");
    expect(JSON.stringify(groupStores.g1)).toBe(mainlineBefore); // 群主线原封不动
  });

  it("删除分支的确认框开着的时候切走了会话，那就别删", async () => {
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-branch="direct:1"]');
    await flush(10);

    await click('[data-branch-del="br-1"]');
    expect(q("#confirm-overlay").classList.contains("hidden")).toBe(false);
    await click('[data-char="b"]'); // 对话框开着也照样能切——切了就不是原来那个会话了
    await click("#confirm-ok");
    await flush(20);
    expect(branches["d:a"].length).toBe(1); // 那条分支还在
  });

  it("确认框开着的时候切走又切回来了，确认之后照样不许删", async () => {
    // 上一条其实拦不住「快照挪到 `confirmBox` 之后」这种改法——切走之后 `branchKey()` 就跟着
    // 变了，而 `key` 始终是进函数时取的，光凭这一项就已经对不上。要把「快照必须在 `confirmBox`
    // 之前取」真的钉住，得让会话身份**绕一圈回到原样**：key、mode、角色 id 全都跟当初一样，
    // 只有 epoch 还记得中间走过一趟——而 epoch 恰恰是「之后再取」会取错的那一项。
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-branch="direct:1"]');
    await flush(10);

    await click('[data-branch-del="br-1"]');
    await click('[data-char="b"]');
    await click('[data-char="a"]');
    await click("#confirm-ok");
    await flush(20);
    expect(branches["d:a"].length).toBe(1); // 那条分支还在
  });

  it("返回主线慢了一拍：切走又切回、还重新加载了同一条分支，旧的那份主线也不许落地", async () => {
    // 这条特意绕开「切走会把 activeBranch 清空」这个顺带的保护：切回来之后又把同一条
    // 分支加载了一遍，`session.activeBranch?.id===branchId` 重新成立，此时只剩 epoch
    // 拦得住那份迟到的主线。
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-branch="direct:1"]');
    await flush(10);
    await click('[data-branch-load="br-1"]');
    await flush(10);
    expect(texts()).toEqual(["A1", "A2"]);

    await click("#branch-btn");
    await flush(10);
    stallNext("load_conversation");
    await click("[data-branch-mainline]");
    await flush(4);

    await click('[data-char="b"]');
    await click('[data-char="a"]'); // 切回来，epoch 已经变了两次
    await click("#branch-btn");
    await flush(10);
    await click('[data-branch-load="br-1"]'); // 同一条分支又成了当前分支
    await flush(10);
    expect(texts()).toEqual(["A1", "A2"]);

    releaseLoad!();
    await flush(20);
    expect(texts()).toEqual(["A1", "A2"]); // 还在分支上，没被那份迟到的主线顶掉
  });

  it("分支加载慢了一拍，人却把这个角色删了：loadSeq 那道防线在这条路上是不设防的", async () => {
    // 删角色走的是 `clearSession()`，它只加 epoch、不碰 branchLoadSeq——所以这条路上
    // `loadSeq===session.branchLoadSeq` 根本不设防，拦住它的是后面那段
    // `epoch===session.epoch&&branchSessionMatches(...)`。上面「切到别的会话」那条走
    // `beginSession()`，两者都加，于是那条用例里哪一半单独去掉都还是绿的。
    // 变异实测：把那一整段换成 true → 这条红；只去掉 epoch 一项或只去掉 loadSeq 一项 →
    // 都还是绿的（剩下那半自己就够了）。
    // 会话已经空了，`renderHistory()` 在开头就 `empty();return` 了，所以画面看不出差别；
    // 看得出差别的是那句提示：角色都删了还冒出「已加载分支」，才是用户看得见的错。
    await bootApp();
    await click('[data-char="a"]');
    await click('[data-branch="direct:1"]');
    await flush(10);

    stallNext("load_branch");
    await click('[data-branch-load="br-1"]');
    await click('[data-edit-char="a"]'); // 侧栏铅笔 → 编辑器里的删除 → 确认
    await click("#char-delete");
    await click("#confirm-ok");
    await flush(10);
    expect(texts()).toEqual([]);

    releaseLoad!();
    await flush(20);
    expect(toasts().filter((t) => t.startsWith("已加载分支"))).toEqual([]);
    expect(texts()).toEqual([]);
  });

  it("分支建到一半人就切走了：分支照样建出来，面板不许弹在新会话上", async () => {
    // forkFrom 的守卫只管两件事：那句提示、和把面板打开。所以要让它露出来，得让
    // `create_branch` 慢一拍。
    await bootApp();
    await click('[data-char="a"]');
    stallNext("create_branch");
    await click('[data-branch="direct:1"]');
    await click('[data-char="b"]');

    releaseLoad!();
    await flush(20);
    expect(branches["d:a"].length).toBe(1); // 分支已经写进去了，这个不回滚
    expect(q("#branch-overlay").classList.contains("hidden")).toBe(true); // 但没弹在波乙这边
    expect(toasts().filter((t) => t.includes("创建分支"))).toEqual([]);
  });

  it("分支列表慢了一拍：切走之后列表不画，面板自己收掉", async () => {
    // 这条路上 `nextBranchRender()` 没有第二次被调用，所以 renderSeq 那项是不设防的，
    // 拦住列表的是 epoch 与会话身份那一段；收掉面板的是 openBranches 末尾那句反过来
    // 写的同一个判断。
    await bootApp();
    await click('[data-char="a"]');
    stallNext("list_branches");
    await click("#branch-btn");
    await flush(4);
    expect(q("#branch-overlay").classList.contains("hidden")).toBe(false); // 先开着

    await click('[data-char="b"]');
    releaseLoad!();
    await flush(20);
    expect(q("#branch-list").innerHTML).toBe(""); // 阿甲的列表没画到波乙的面板里
    expect(q("#branch-overlay").classList.contains("hidden")).toBe(true); // 面板被收掉了
  });

  // ===== 委派器怎么读 data-* =====
  // 这两条押的是 2026-08-22 把 25 个分支的「属性名写两遍」收进 ui/actions.ts 那次改动。
  // 单元测试（src/ui/actions.test.ts）押的是那四个函数的性质，这里押的是委派器真的经由
  // 它们做事——载荷坏了就整条作废，而不是静默换一条会话 / 换一个下标。

  it("载荷的 kind 被改坏时这一下什么都不做——原先它会静默落到群那份历史上", async () => {
    // 原来五个分支写的是 `p[0] as "direct"|"group"`，而 `historyOf` 是
    // `kind==="direct"?direct:groupHistory`——**任何不是 direct 的字符串都算群聊**。
    // 所以「单聊里点收藏、但 kind 那半边是垃圾值」原先会去改群那份的第 0 条并落盘。
    // 这条用例要能分辨，groupHistory 必须是非空的：先进群一趟把它装上，再回单聊。
    await bootApp({ withGroup: true });
    await click('[data-group="g1"]');
    expect(texts().length).toBeGreaterThan(0);
    await click('[data-char="a"]');
    expect(texts()).toEqual(["A1", "A2", "A3"]);
    const groupBefore = structuredClone(groupStores.g1);

    const star = q<HTMLElement>('[data-star="direct:0"]');
    star.setAttribute("data-star", "nope:0");
    star.click();
    await flush();

    expect(store.a.some((m) => m.starred)).toBe(false); // 单聊没动
    expect(groupStores.g1).toEqual(groupBefore); // 群那份一个字都没动（原先这里会多一条 starred）

    // 下标那半边空着也一样：`Number("")` 是 0，原先会去收藏第一条。
    star.setAttribute("data-star", "direct:");
    star.click();
    await flush();
    expect(store.a.some((m) => m.starred)).toBe(false);

    // 对照组：同一颗按钮，载荷正常时必须真的收藏得上——否则上面两条只是「按钮坏了」。
    star.setAttribute("data-star", "direct:0");
    star.click();
    await flush();
    expect(store.a[0].starred).toBe(true);
  });

  it("群成员上下移：方向是按哪个属性在决定的，反了就是点上移往下走", async () => {
    // 这一支此前一条测试都没有，而它原来把属性名写了四遍
    // （matches 两个、getAttribute 两个、hasAttribute 一个），方向靠 hasAttribute 判。
    // 现在方向由「哪个 helper 返回了非 null」决定，等价性需要真点一下才算数。
    await bootApp({ withGroup: true });
    await click('[data-edit-group="g1"]');
    const order = () => [...document.querySelectorAll("#group-members .member-row")].map((r) => r.querySelector("span:last-of-type")?.textContent ?? "");
    expect(order()).toEqual(["阿甲", "波乙"]);

    await click('[data-member-down="a"]'); // 阿甲往下
    expect(order()).toEqual(["波乙", "阿甲"]);

    await click('[data-member-up="a"]'); // 再往上，回原位
    expect(order()).toEqual(["阿甲", "波乙"]);

    // 边界：第一个点上移越界，顺序不许动（i-1 是 -1，那句 j>=0 拦着）
    (q('[data-member-up="a"]') as HTMLButtonElement).disabled = false;
    await click('[data-member-up="a"]');
    expect(order()).toEqual(["阿甲", "波乙"]);
  });

  // 下面四条来自 2026-08-22 对 gate 做的一次变异体检：`scripts/verify-v02.mjs` 前 36 条
  // 检查是「功能名/文案还在源文件里吗」的字面量 grep，12 条「行为坏掉、被 grep 的字面量
  // 原样留着」的变异**一条都没让它红过**；其中 7 个功能是任何测试都没押着的。这四条把
  // 前端那半边的四个洞堵上，每条都实测过对应变异会让 vitest 红。

  it("首次运行弹隐私说明，点过之后记住，下次启动不再弹", async () => {
    // 实测：把 `maybeShowPrivacy` 里那个 `!` 去掉（判定反过来，看过的才弹），gate 56 条
    // 全绿、前端 156 条也全绿。所以这条押行为，而且必须押两个方向——只断「第一次弹」
    // 会被「永远弹」骗过，只断「点过不弹」会被「永远不弹」骗过。
    await bootApp();
    expect(q("#privacy-overlay").classList.contains("hidden")).toBe(false);

    await click("#privacy-ok");
    expect(q("#privacy-overlay").classList.contains("hidden")).toBe(true);
    // 记住这件事得落在 localStorage 上：只看遮罩藏了会漏掉「这次藏了、下次还弹」。
    expect(localStorage.getItem("privacy-notice-ack-v1")).toBe("1");

    await bootApp({ ackPrivacy: true });
    expect(q("#privacy-overlay").classList.contains("hidden")).toBe(true);
  });

  it("没连模型时首启横幅出现并说清原因，连上了就藏起来", async () => {
    // 实测：把显示条件反过来（`if(!providerReady)` 就藏），gate 与前端全套照样全绿——
    // gate 押的只是「先连接一个模型」这几个字还在 main.ts 里。
    await bootApp({ noProvider: true });
    expect(q("#setup-banner").classList.contains("hidden")).toBe(false);

    // 那句文案本来就写在 index.html 里，所以「有没有被真的赋上」得先擦掉再看。擦完让它
    // 自己重画一次：发送那条路上的守卫会调 renderSetupBanner——顺手把守卫也押住。
    q("#setup-banner-text").textContent = "";
    q<HTMLTextAreaElement>("#input").value = "喂";
    await click("#send");
    expect(q("#setup-banner-text").textContent).toBe("先连接一个模型，才能开口");
    expect(toasts().filter((t) => t.includes("先连接一个模型，才能发送")).length).toBe(1);
    expect(streamed).toEqual([]); // 没连模型就不许真发出去

    await bootApp();
    expect(q("#setup-banner").classList.contains("hidden")).toBe(true);
  });

  it("检索调试：查询词送到后端，命中画成条目，没命中给一句「没有命中」", async () => {
    // 实测：把渲染那句的三元条件改成常量 false（命令照样发、字面量原样在），gate 与
    // 前端全套全绿——那个框点下去永远空白，看不出是「没命中」还是「坏了」。
    await bootApp();
    q<HTMLInputElement>("#retrieval-query").value = "红茶";
    await click("#retrieval-run");

    // 送下去的是**当前角色** + 输入框里的词：这两个参数错了，界面上一样是「有结果」。
    expect(retrievalCalls).toEqual([{ characterId: "a", query: "红茶" }]);
    const hits = [...document.querySelectorAll("#retrieval-results .retrieval-hit")].map((e) => e.textContent ?? "");
    expect(hits.length).toBe(1);
    expect(hits[0]).toContain("茶叶手册");
    expect(hits[0]).toContain("42.4%"); // 0.4237 → 一位小数的百分比
    expect(hits[0]).toContain("红茶产自茶树的叶子");

    q<HTMLInputElement>("#retrieval-query").value = "  别的  ";
    await click("#retrieval-run");
    // 这里不用 `.at(-1)`：tsconfig 的 lib 目标里没有它（vitest 跑得过，`npm run build` 那趟 tsc 会红）。
    expect(retrievalCalls[retrievalCalls.length - 1]).toEqual({ characterId: "a", query: "别的" }); // 两头空白要掐掉
    expect(q("#retrieval-results").textContent).toBe("没有命中。");
    expect(document.querySelectorAll("#retrieval-results .retrieval-hit").length).toBe(0);
  });

  it("群聊里 @ 半个名字就弹候选，回车和点击都把整名补进输入框", async () => {
    // 实测：把 `mentionActive=mentionCandidates.length>0` 钉死成 false（两个函数、调用点、
    // data-mention-i 全都原样在），gate 与前端全套全绿——菜单再也不弹，回车直接把
    // 「@波」当消息发出去。
    await bootApp({ withGroup: true });
    await click('[data-group="g1"]');
    const input = q<HTMLTextAreaElement>("#input");
    const menu = q("#mention-menu");
    const shown = () => !menu.classList.contains("hidden");
    // 只取名字那个 span：头像 span 里也是名字首字，textContent 会连成「波波乙」。
    const names = () => [...menu.querySelectorAll(".mention-item")].map((e) => e.querySelector("span:last-of-type")?.textContent ?? "");
    const key = async (k: string) => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
      await flush();
    };
    // 光标位置是判定的输入之一（`mentionQueryAt` 只看光标左边），所以要显式摆好。
    const type = async (v: string) => {
      input.value = v;
      input.setSelectionRange(v.length, v.length);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    };

    await type("说说 @波");
    expect(shown()).toBe(true);
    expect(names()).toEqual(["波乙"]); // 半个名字要能筛掉另一个成员

    await key("Enter");
    expect(input.value).toBe("说说 @波乙 "); // 补全的是整名，后面带一个空格
    expect(shown()).toBe(false);
    expect(streamed).toEqual([]); // 这一下回车是补全，不是发送

    // 筛不出人就别挡着输入框
    await type("说说 @谁也不是");
    expect(shown()).toBe(false);

    // 光 @ 一个字符：全体成员按顺序列出，↓ 换选中项后回车拿到的是第二个
    await type("@");
    expect(names()).toEqual(["阿甲", "波乙"]);
    await key("ArrowDown");
    await key("Enter");
    expect(input.value).toBe("@波乙 ");

    // 鼠标那条路走的是 mousedown + data-mention-i，跟键盘不是同一段代码
    await type("@");
    q<HTMLElement>('[data-mention-i="0"]').dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await flush();
    expect(input.value).toBe("@阿甲 ");
    expect(shown()).toBe(false);
  });

  // 下面两条来自 2026-08-22 量「main.ts 该不该拆」时的一次覆盖率体检：外观设置（主题、
  // 字号）前端一条测试都没有——两个 picker 的处理器、`clampTheme`/`resolveTheme`、以及
  // boot 里读回偏好那两句，全都只被 gate 的字面量 grep 押着（`"data-theme"` 这种字符串
  // 原样留着，行为坏掉照样绿）。结论是这些代码要的不是搬家，是覆盖：这个台子已经够得着，
  // main.ts 一行都不用动。
  //
  // 三样东西是分开的，得分开押：`<html>` 上的属性（画面）、localStorage（下次还在）、
  // picker 上的 `active`（人看得出现在选的是哪一档）。只押第一样，「换了但不记住」全绿。
  //
  // 变异体检（改的都是 main.ts，9 条全红）：不往 `<html>` 上写、点了不落盘、boot 不读回
  // 主题、system 档钉死成浅色、`clampTheme` 什么值都收、`active` 按解析后的值点亮、
  // `applyFontScale` 不落盘、boot 不读回字号、字号 `active` 恒真。其中只有第一条 tsc 也会
  // 红（`resolveTheme` 变成没人用），另外 8 条编译器一声不响。

  it("主题：点一下当场换、落盘、重启跟着来；system 档每次都重新问系统", async () => {
    const themed = () => document.documentElement.getAttribute("data-theme");
    const active = () => activePicker("#theme-picker", "data-theme");

    await bootApp();
    // 没存过 → system 档；happy-dom 默认系统浅色，所以解析出来是 light（不是 "system"：
    // `<html>` 上只该出现解析后的两个值，样式表认的是这两个）。
    expect(localStorage.getItem("ui-theme")).toBe(null);
    expect(themed()).toBe("light");
    expect(active()).toEqual(["system"]);

    await click('#theme-picker [data-theme="dark"]');
    expect(themed()).toBe("dark");
    // 键名逐字写在这儿、不 import 常量：改键名等于把所有人已经存下的偏好丢掉，
    // 那是行为变化，测试就该拦住它。
    expect(localStorage.getItem("ui-theme")).toBe("dark");
    expect(active()).toEqual(["dark"]);

    // system 档不是「存 system 就显示某个固定值」：它每次都要重新问系统。两个方向都压——
    // 只压一个方向会被「system 恒等于 light」这种变异骗过去。
    setSystemDark(true);
    await click('#theme-picker [data-theme="system"]');
    expect(localStorage.getItem("ui-theme")).toBe("system");
    expect(themed()).toBe("dark");
    setSystemDark(false);
    await click('#theme-picker [data-theme="system"]');
    expect(themed()).toBe("light");

    // 重启：存的是 dark 就得是 dark。这是 boot 里 `uiTheme=clampTheme(localStorage…)`
    // 那一句唯一的押点——删掉它，界面上「当场换」照样对，只是重开就白回去了。
    await bootApp({ seedStorage: { "ui-theme": "dark" } });
    expect(themed()).toBe("dark");
    expect(active()).toEqual(["dark"]);

    // 存着个不认识的值（旧版本写的、或者人手改过）不许原样贴到 `<html>` 上：回落 system。
    await bootApp({ seedStorage: { "ui-theme": "深色一点" } });
    expect(themed()).toBe("light");
    expect(active()).toEqual(["system"]);
  });

  it("字号：三档各自落盘、重启跟着来，怪值回落到中", async () => {
    const scaled = () => document.documentElement.getAttribute("data-font");
    const active = () => activePicker("#font-size-picker", "data-font");

    await bootApp();
    expect(scaled()).toBe("medium");
    expect(active()).toEqual(["medium"]);

    await click('#font-size-picker [data-font="large"]');
    expect(scaled()).toBe("large");
    expect(localStorage.getItem("ct-font-scale-v1")).toBe("large");
    expect(active()).toEqual(["large"]);

    // 两档都点：只断一档会被「三个按钮都当 large」骗过去。
    await click('#font-size-picker [data-font="small"]');
    expect(scaled()).toBe("small");
    expect(localStorage.getItem("ct-font-scale-v1")).toBe("small");
    expect(active()).toEqual(["small"]);

    await bootApp({ seedStorage: { "ct-font-scale-v1": "large" } });
    expect(scaled()).toBe("large");
    expect(active()).toEqual(["large"]);

    await bootApp({ seedStorage: { "ct-font-scale-v1": "巨大" } });
    expect(scaled()).toBe("medium");
    expect(active()).toEqual(["medium"]);
  });

  // 同一次体检里另外两个没测试押着的面板。它们跟外观不一样，不只是「看着不对」：
  // 恢复备份会覆盖全部数据，换 embedding 会让整套索引失效。
  //
  // 变异体检（改 main.ts，11 条全红，tsc 一条都没红）：恢复不问确认框、恢复列表第一项而不是
  // 选中项、备份完不刷列表、没备份时按钮照样能点、恢复失败静默咽下、换了 embedding 不重建
  // 索引、模型名不掐空白、先重建再存配置、两句提示反过来、按钮一直挂着「正在重建索引…」、
  // 下拉不回填已存的接口。

  it("备份与恢复：列表来自后端，恢复必须先过确认框，送下去的是选中的那个名字", async () => {
    const options = () => [...q<HTMLSelectElement>("#backup-list").options].map((o) => o.value);
    await bootApp({ ackPrivacy: true });
    await click("#open-settings");
    await click("#settings-general-tab");
    expect(options()).toEqual(["backup-2026-08-20.zip", "backup-2026-08-19.zip"]);
    expect(q<HTMLButtonElement>("#backup-restore").disabled).toBe(false);

    // 备份完要当场刷新列表：不刷新的话，刚备出来那份得关掉设置再打开才看得见。
    await click("#backup-all");
    expect(toasts().filter((t) => t.includes("备份完成")).length).toBe(1);
    expect(options()[0]).toBe("backup-刚备的.zip");

    // 恢复是破坏性的（覆盖全部数据）。确认框说「不」，一个命令都不许发出去。
    q<HTMLSelectElement>("#backup-list").value = "backup-2026-08-19.zip";
    await click("#backup-restore");
    expect(q("#confirm-overlay").classList.contains("hidden")).toBe(false);
    await click("#confirm-cancel");
    expect(restored).toEqual([]);

    // 说「确定」才发，而且送下去的必须是下拉里选中的那个——发错名字等于恢复错备份。
    await click("#backup-restore");
    await click("#confirm-ok");
    expect(restored).toEqual(["backup-2026-08-19.zip"]);
    expect(toasts().filter((t) => t.includes("恢复完成")).length).toBe(1);

    // 失败不许静默：这条路上一句提示都没有的话，用户以为已经恢复了。
    failNext("restore_backup");
    await click("#backup-restore");
    await click("#confirm-ok");
    expect(restored).toEqual(["backup-2026-08-19.zip"]); // 抛在命令边界上，没走到记录那一步
    expect(toasts().some((t) => t.includes("落盘炸了"))).toBe(true);

    // 一份备份都没有时：别给个能点的恢复按钮。
    await bootApp({ ackPrivacy: true, noBackups: true });
    await click("#open-settings");
    await click("#settings-general-tab");
    expect(q<HTMLSelectElement>("#backup-list").textContent).toBe("暂无备份");
    expect(q<HTMLButtonElement>("#backup-restore").disabled).toBe(true);
  });

  it("外部 embedding：配置回填，应用之后必须紧接着重建索引", async () => {
    await bootApp({ ackPrivacy: true, rag: { embedding_provider_id: "p1", embedding_model: "bge-m3" } });
    await click("#open-settings");
    await click("#settings-general-tab");
    // 回填：下拉停在后端存着的那个接口上，输入框是那个模型名。不回填的话，进来看着像
    // 「没启用外部 embedding」，一点应用就把配置清回本地了。
    expect(q<HTMLSelectElement>("#rag-provider").value).toBe("p1");
    expect(q<HTMLInputElement>("#rag-model").value).toBe("bge-m3");
    // 第一项永远得是「内置本地」，否则切回来这条路在界面上不存在。
    expect([...q<HTMLSelectElement>("#rag-provider").options].map((o) => o.textContent)).toEqual(["内置本地（默认）", "P"]);

    q<HTMLInputElement>("#rag-model").value = "  text-embedding-3-small  ";
    await click("#rag-apply");
    // 两头空白要掐掉（模型名多个空格，后端那边就是另一个模型）。
    expect(ragCalls).toEqual([{ provider: "p1", model: "text-embedding-3-small" }]);
    // 换了模型必须紧接着重建：不重建，库里还是旧模型算出来的向量，检索会一直静默地用错那份。
    expect(reindexCalls).toBe(1);
    expect(toasts().some((t) => t.includes("已启用外部 embedding，重建 7 个资料块的索引"))).toBe(true);
    // 按钮上的字得还回去，不然它一直挂着「正在重建索引…」，看着像卡死了。
    expect(q<HTMLButtonElement>("#rag-apply").textContent).toBe("应用并重建索引");
    expect(q<HTMLButtonElement>("#rag-apply").disabled).toBe(false);

    // 切回内置本地：provider 是空串，提示是另一句（两句都押，不然一句改错看不出来）。
    q<HTMLSelectElement>("#rag-provider").value = "";
    await click("#rag-apply");
    expect(ragCalls[ragCalls.length - 1]).toEqual({ provider: "", model: "text-embedding-3-small" });
    expect(reindexCalls).toBe(2);
    expect(toasts().some((t) => t.includes("已切回本地向量（7 个资料块）"))).toBe(true);

    // 存配置就炸了：得给一句错误，而且不许接着重建——配置没换成，重建出来还是旧的那份。
    failNext("set_rag_config");
    await click("#rag-apply");
    expect(reindexCalls).toBe(2);
    expect(toasts().some((t) => t.includes("落盘炸了"))).toBe(true);
    expect(q<HTMLButtonElement>("#rag-apply").textContent).toBe("应用并重建索引");
  });

  it("聊天里的图：src 是异步补上的，点开看大图，点图不关、点背景才关", async () => {
    const img = () => q<HTMLImageElement>("#messages .bubble-images img");
    const shown = () => !q("#lightbox").classList.contains("hidden");

    await bootApp({ withImage: true });
    // 渲染时气泡里那个 img 是空 src 的（缓存里还没有），由 `hydrateBubbleImages` 拿
    // `load_attachment_data_url` 补上。不补的话气泡里就是个破图标。
    expect(img().getAttribute("data-att-path")).toBe(ATT_PATH);
    expect(img().getAttribute("src")).toBe(DATA_URL);

    expect(shown()).toBe(false);
    img().click();
    await flush();
    expect(shown()).toBe(true);
    expect(q("#lightbox-img").getAttribute("src")).toBe(DATA_URL);

    // 点大图本身不许关掉：不然看图时手滑一下就收了。这是那个 `e.target===lightbox`
    // 判断唯一的押点——去掉判断（点哪儿都关）画面上看不出区别，只有这一下点得出来。
    q<HTMLElement>("#lightbox-img").click();
    await flush();
    expect(shown()).toBe(true);

    // 点背景才关，而且要把 src 摘掉：留着的话下次打开会先闪一下上一张图。
    q<HTMLElement>("#lightbox").click();
    await flush();
    expect(shown()).toBe(false);
    expect(q("#lightbox-img").hasAttribute("src")).toBe(false);

    // 右上角那个关闭按钮走的是同一个处理器里的另一半判断。
    img().click();
    await flush();
    await click("#lightbox-close");
    expect(shown()).toBe(false);

    // 读不出来就把话说清楚，别留个不知道为什么空着的框。
    await bootApp({ withImage: true, failAttachment: true });
    expect(img().getAttribute("alt")).toBe("(图片加载失败)");
    expect(img().getAttribute("src")).toBe("");
  });
});
