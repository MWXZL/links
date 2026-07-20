# 角色剧场

本地桌面 AI 角色聊天应用：多接口、单聊/群聊、记忆与本地 RAG。

当前代码基线：**v1.1.0 安装包已产出**；工作区含 **v1.2 上手与聊天手感**（尚未打版本号）。

## 目录怎么读

```text
未命名/                      # 仓库根
├── README.md                # 你正在看的入口
├── 产品计划书.md            # 唯一产品/版本路线图（权威）
├── 启动角色剧场.bat         # 开发版一键启动（进入 app/ 跑 tauri dev）
└── app/                     # 实际工程（前端 + Tauri/Rust）
    ├── README.md            # 开发说明（简版，细节以本文件+计划书为准）
    ├── CHANGELOG.md         # 版本变更
    ├── RELEASE.md           # 发布检查清单
    ├── src/                 # 前端
    ├── src-tauri/           # Rust 后端
    ├── characters/          # 示例角色种子
    ├── evaluation/          # 人格评测夹具
    └── scripts/             # verify / e2e / release 脚本
```

## 启动（开发）

前提：Node.js、Rust、Cargo。

```bat
启动角色剧场.bat
```

或：

```bash
cd app
npm install
npm run tauri dev
```

首次请在「AI 接口」配置 Key 并「测试连接」。

## 验证与发布

```bash
cd app
npm run verify:all
cargo test --manifest-path src-tauri/Cargo.toml
npm run release:build
```

- 路线图与优先级：`产品计划书.md`
- 变更记录：`app/CHANGELOG.md`
- 发布人工清单：`app/RELEASE.md`

## 数据

- 安装版：系统应用数据目录 `CharacterTheater/data`
- 便携：exe 同级 `portable.txt` 或已有 `data/` → 数据在 exe 旁 `data/`
- Key：安装模式进系统凭据；便携模式进 `data/secrets.dat`
- 聊天图片：`data/attachments/`
