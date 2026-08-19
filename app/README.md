# Links · 工程目录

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
npm run verify:accessibility
npm run verify:performance
npm run verify:all
npm run verify:security
cargo test --manifest-path src-tauri/Cargo.toml
npm run release:build
npm run release:acceptance -- phase=full port=9239 mockUrl=http://127.0.0.1:9238/v1/chat/completions
```

`release:acceptance` 连接已开启 WebView2 远程调试端口的 release 真身；验收时使用独立应用/WebView 数据目录，完整阶段与参数见 `RELEASE.md`。

## 结构

| 路径 | 内容 |
|---|---|
| `src/main.ts` | 前端 UI 编排 |
| `src/domain.ts` | 纯函数 |
| `src/session.ts` | 当前会话、分支、渲染游标与请求状态 |
| `src/ui/dom.ts` | DOM 小工具 |
| `src/ui/chat-dom.ts` | 稳定气泡定位与滚动锚点 |
| `src/ui/shell.ts` | 响应式会话抽屉状态 |
| `src/ui/icons.ts` | Lucide 线性图标渲染 |
| `src-tauri/src/` | Rust 后端 |
| `characters/` | 示例角色 |
| `evaluation/` | 评测数据 |
| `scripts/` | 自动化校验 |

构建产物：`dist/`、`src-tauri/target/`（gitignore）。  
当前 release 主程序：`src-tauri/target/release/character-theater.exe`。
