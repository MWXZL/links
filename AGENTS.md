# 仓库导读（给协作者 / Agent）

## 权威文档

- 产品与版本计划：根目录 `产品计划书.md`（只维护这一份路线图）
- 用户/开发总览：根目录 `README.md`
- 工程命令：`app/README.md`
- 版本记录：`app/CHANGELOG.md`
- 发布清单：`app/RELEASE.md`

## 代码落点

- 前端入口：`app/src/main.ts`（UI 编排，文件偏大）
- 领域纯函数：`app/src/domain.ts` + `domain.test.ts`
- 类型：`app/src/types.ts`
- Tauri 命令聚合：`app/src-tauri/src/lib.rs`
- 智能/群聊/表情/视觉：`app/src-tauri/src/intelligence.rs`
- 网络流式：`app/src-tauri/src/ai.rs`

## 体验硬约束（v1.2+）

- 聊天像 IM，不像导演台
- 规则在群/角色设置里定；输入区只保留说话、表情、图、@、发送/停止
- 不要加发送前「将有 N 人回应」或模式快捷条

## 不要提交

- `node_modules/`、`dist/`、`src-tauri/target/`
- 本地 `*-out.txt` / `*.pid` / `_patch_*.cjs`
