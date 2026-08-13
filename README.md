# 角色剧场

本地桌面 AI 角色聊天：多接口、单聊/群聊、记忆、本地 RAG、表情与发图。

- 当前版本：**3.0.0**（安装包/便携包与 `package.json`/`Cargo.toml`/`tauri.conf.json` 已对齐）
- 版本脉络：**1.9.0** 一次性发布 v1.2–v1.9 全部功能；**2.0.0** 对话质量（记忆整理、RAG 升级、群聊智能编排）；**2.1.0** 规模化性能（轻量预览、后端搜索、分批加载）；**3.0.0** 对话质量二期（LLM 记忆提取、LLM 摘要润色、便携 zip、智能编排语义化）+ 全项目审查 31 项修复（分支数据损坏、摘要锚点、备份安全、CSP 收紧等）。**人工冒烟请只用 3.0.0**——更早的安装包都带已知严重缺陷。详见 `app/CHANGELOG.md`。

## 待办提醒（勿忘）

- **智能编排语义参数待实机复验**：群聊「智能编排」的沉默裁剪只在配置了外部 embedding 接口时启用，参数（低于榜首 60% 且 <0.15 才沉默）尚未在真实 embedding 上复验——DeepSeek 没有 `/embeddings` 端点。等在设置「资料向量」里配好 SiliconFlow / OpenAI / 通义等任一带 embeddings 的接口后，让 Agent 用真实群聊语料复验语义余弦的区分度，必要时微调这两个参数。背景见 `app/CHANGELOG.md` Unreleased（v3.0）「智能编排实测校准」与 `产品计划书.md` v3.0 段。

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
app\src-tauri\target\release\bundle\nsis\角色剧场_3.0.0_x64-setup.exe
app\src-tauri\target\release\bundle\msi\角色剧场_3.0.0_x64_zh-CN.msi
app\src-tauri\target\release\bundle\portable\角色剧场_3.0.0_portable.zip
```

（便携版解压到任意目录，双击 exe 即用，数据存同目录 `data/`。）

```text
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
