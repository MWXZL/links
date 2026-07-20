# 角色剧场 · 工程目录

源码与构建都在 `app/`。

- 产品路线图：`../产品计划书.md`
- 总览入口：`../README.md`
- 协作导读：`../AGENTS.md`
- 变更：`CHANGELOG.md`
- 发布清单：`RELEASE.md`

## 命令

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
| `src/main.ts` | 前端 UI 编排 |
| `src/domain.ts` | 纯函数 |
| `src/ui/dom.ts` | DOM 小工具 |
| `src-tauri/src/` | Rust 后端 |
| `characters/` | 示例角色 |
| `evaluation/` | 评测数据 |
| `scripts/` | 自动化校验 |

构建产物：`dist/`、`src-tauri/target/`（gitignore）。  
当前 release 主程序：`src-tauri/target/release/character-theater.exe`。
