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

- 前端入口：`app/src/main.ts`
- 领域纯函数：`app/src/domain.ts` + `domain.test.ts`
- DOM 工具：`app/src/ui/dom.ts`
- Tauri 命令：`app/src-tauri/src/lib.rs`
- 流式网络：`app/src-tauri/src/ai.rs`
- 群聊/表情/视觉：`app/src-tauri/src/intelligence.rs`

## 体验硬约束（v1.2+）

- 聊天像 IM，不像导演台
- 规则在设置里定；输入区只保留说话、表情、图、@、发送/停止
- 不要加发送前「将有 N 人回应」或模式快捷条

## 清理约定

- 只认二进制：`character-theater.exe` / 安装包 `角色剧场_1.x.x_*`
- 不提交：`node_modules/`、`dist/`、`src-tauri/target/`、`*.bak`、`_*.cjs`
- `target/release/app.exe` 是旧 0.1.0 残留，应删除（勿使用）
