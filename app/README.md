# 角色剧场 · 工程目录

应用源码与构建都在本目录（`app/`）。

- **产品路线图（权威）**：仓库根目录 `../产品计划书.md`
- **使用/总览**：仓库根目录 `../README.md`
- **协作导读**：仓库根目录 `../AGENTS.md`
- **变更**：`CHANGELOG.md`
- **发布清单**：`RELEASE.md`

## 常用命令

```bash
npm install
npm run tauri dev
npm run verify:all
cargo test --manifest-path src-tauri/Cargo.toml
npm run release:build
```

## 结构

| 路径 | 内容 |
|---|---|
| `src/main.ts` | 前端 UI 编排入口 |
| `src/domain.ts` | 纯函数（表情/Markdown/@/会话辅助） |
| `src/ui/dom.ts` | DOM 小工具 |
| `src-tauri/src/` | Rust 后端（ai / intelligence / storage…） |
| `characters/` | 示例角色 JSON |
| `evaluation/` | 人格评测数据 |
| `scripts/` | 自动化校验 |

构建产物在 `dist/` 与 `src-tauri/target/`（已 gitignore，勿当源码）。
