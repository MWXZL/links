# 仓库导读（协作者 / Agent）

## 权威文档

| 文件 | 职责 |
|---|---|
| `产品计划书.md` | 唯一产品与版本路线图 |
| `README.md` | 启动、目录、如何运行 release |
| `AGENTS.md` | 本文件：代码落点与硬约束 |
| `app/README.md` | 工程命令简版 |
| `app/CHANGELOG.md` | 版本变更 |
| `app/RELEASE.md` | 发布检查清单 |

## 代码落点

- 前端入口：`app/src/main.ts`（0 个 export、97 处 `addEventListener` 在加载时执行，所以只能整体测：`app/src/main.e2e.test.ts` 把真 `index.html` 塞进 happy-dom、`vi.doMock("./api")` 换掉后端，**点击委派挂在 `document` 上**所以真按钮能真点。改动涉及点击链或会话切换的，在那里加一条用例；别把 DOM 换成手写副本，门禁会红）
- 会话状态：`app/src/session.ts` + `session.test.ts`（epoch 守卫 + 一切指向「当前会话某条消息」的游标；这些游标**不要**再放回 `main.ts` 的模块级全局，它们存的是下标，切会话必须一起清零）
- 领域纯函数：`app/src/domain.ts` + `domain.test.ts`
- 气泡标记：`app/src/ui/bubble.ts` + `bubble.test.ts`（消息 `<article>` 与全部 `data-*` 的**唯一产地**；新增按钮要同时登记进 `bubble.test.ts` 的 `registered` 表并在 `main.ts` 委派器里接上处理器，否则门禁变红——少一边不会编译错，按钮只是点了没反应。属性名要写成**字面量**（`'data-'+kind` 这种拼出来的名字门禁看不见，看不见就不放行），且一个标签只准带委派器用到的**一个** `data-*`——委派链里多数分支命中即 `return`，两个撞在一个标签上会吃掉它下面的分支。本模块不得 import `session`，环境依赖一律走 `BubbleEnv` 参数）
- DOM 工具：`app/src/ui/dom.ts`
- Tauri 命令：`app/src-tauri/src/lib.rs`
- 流式网络：`app/src-tauri/src/ai.rs`
- 群聊/视觉/系统提示装配：`app/src-tauri/src/intelligence.rs`（单聊与群聊的提示词都在这里拼，`lib.rs` 只负责取数据后调用；语言规则钉尾等收尾步骤只有 `finish_system_prompt` 一处）

## 体验硬约束（v1.2+）

- 聊天像 IM，不像导演台
- 规则在设置里定；输入区只保留说话、图、@、发送/停止
- 不要加发送前「将有 N 人回应」或模式快捷条

## 清理约定

- 只认二进制：`character-theater.exe` / 安装包 `Links_1.x.x_*`
- 不提交：`node_modules/`、`dist/`、`src-tauri/target/`、`*.bak`、`_*.cjs`
- `target/release/app.exe` 是旧 0.1.0 残留，应删除（勿使用）
