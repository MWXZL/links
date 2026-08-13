# 角色剧场

本地桌面 AI 角色聊天：多接口、单聊/群聊、记忆、本地 RAG、表情与发图。

- 当前版本：**1.9.0**（安装包与 `package.json`/`Cargo.toml`/`tauri.conf.json` 已对齐）
- 1.9.0 一次性发布 **v1.2–v1.9** 全部功能（见 `产品计划书.md` / `app/CHANGELOG.md` 1.9.0 段）：跨会话搜索、群 @ 点名、记忆、本地 RAG、增量渲染、会话分支、角色模板、角色关系图，以及语言跟随、深色模式、会话排序/置顶、草稿保留、用户身份、系统通知等 IM 体验改进。

## 目录心智模型

```text
未命名/                         # 仓库根
├── README.md                   # 本入口
├── 产品计划书.md               # 唯一产品/版本路线图
├── AGENTS.md                   # 协作与代码落点
├── 启动角色剧场.bat            # 开发版一键启动
└── app/                        # 唯一工程
    ├── src/                    # 前端
    │   ├── main.ts             # UI 编排
    │   ├── domain.ts           # 纯函数（可测）
    │   ├── ui/dom.ts           # DOM 小工具
    │   ├── api.ts / types.ts
    │   └── styles.css
    ├── src-tauri/              # Rust / Tauri
    │   └── src/                # ai / intelligence / storage…
    ├── characters/             # 示例角色
    ├── evaluation/             # 人格评测
    ├── scripts/                # verify / e2e / release
    ├── CHANGELOG.md
    └── RELEASE.md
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

首次在「AI 接口」配置 Key 并「测试连接」。

## 运行已编译的 release

请使用（不要用已删除的旧 `app.exe`）：

```text
app\src-tauri\target\release\character-theater.exe
```

或安装包：

```text
app\src-tauri\target\release\bundle\nsis\角色剧场_1.9.0_x64-setup.exe
app\src-tauri\target\release\bundle\msi\角色剧场_1.9.0_x64_zh-CN.msi
```

## 验证与发布

```bash
cd app
npm run verify:all
cargo test --manifest-path src-tauri/Cargo.toml
npm run release:build
```

## 数据

- 安装版：系统应用数据目录 `CharacterTheater/data`
- 便携：exe 同级 `portable.txt` 或已有 `data/` → `data/`
- Key：安装模式进系统凭据；便携模式进 `data/secrets.dat`
- 聊天图片：`data/attachments/`
