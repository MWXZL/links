# Links

本地桌面 AI 角色聊天：多接口、单聊/群聊、记忆、本地 RAG 与发图。

- 当前版本：**3.3.2**（安装包/便携包与 `package.json`/`Cargo.toml`/`tauri.conf.json` 已对齐）
- 当前发布：**3.3.2 迁移收尾**：3.3.1 只改了示例角色的**种子文件**，种子不回填已有安装——新增数据迁移 `v3 → v4`，把已装机器上五个示例角色人设里硬编码的那行英文规则就地换成跟随对话语言的措辞。
- 版本脉络：**1.9.0** 一次性发布 v1.2–v1.9 全部功能；**2.0.0** 对话质量；**2.1.0** 规模化性能；**3.0.0** 对话质量二期与全项目审查修复；**3.0.1** DeepSeek 一次性兼容迁移；**3.1.0** 会话状态与流式 DOM 重构；**3.2.0** IM 视觉与交互收口；**3.3.0** 命名统一为 Links 与质量门禁扩容；**3.3.1** 自用一周收集到的四处缺陷修复；**3.3.2** 把 3.3.1 语言修复的另一半（已装数据）用迁移补齐。详见 `app/CHANGELOG.md`。

## 待办提醒（勿忘）

- **智能编排语义参数待实机复验**：群聊「智能编排」的沉默裁剪只在配置了外部 embedding 接口时启用，参数（低于榜首 60% 且 <0.15 才沉默）尚未在真实 embedding 上复验——DeepSeek 没有 `/embeddings` 端点。2026-08-19 排查过本机：凭据管理器里只有 DeepSeek 一个应用 Key，`11434`/`1234`/`8080`/`5000` 均未监听、也没有 ollama 之类的本地推理二进制，所以**当前本机拿不出任何 embeddings 端点**。两条可行路径：注册一个带 embeddings 的免费额度接口（SiliconFlow 等），或本机装 Ollama 跑 `nomic-embed-text` / `bge-m3`（顺带把「自定义兼容接口」这条路也走通）。就绪后在设置「资料向量」里配好，让 Agent 用真实群聊语料复验语义余弦的区分度，必要时微调这两个参数。背景见 `app/CHANGELOG.md` Unreleased（v3.0）「智能编排实测校准」与 `产品计划书.md` v3.0 段。

## 目录心智模型

```text
聊天群/                         # 仓库根（X:\聊天群）
├── README.md                   # 本入口
├── 产品计划书.md               # 唯一产品/版本路线图
├── AGENTS.md                   # 协作与代码落点
├── 启动Links.bat               # 开发版一键启动
└── app/                        # 唯一工程
    ├── src/                    # 前端
    │   ├── main.ts             # UI 编排
    │   ├── domain.ts           # 领域纯函数（可测）
    │   ├── session.ts          # 会话身份、分支、渲染与请求状态
    │   ├── ui/dom.ts           # 通用 DOM 小工具
    │   ├── ui/chat-dom.ts      # 稳定气泡定位与滚动锚点
    │   ├── ui/icons.ts         # Lucide 线性图标渲染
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
启动Links.bat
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
app\src-tauri\target\release\bundle\nsis\Links_3.3.2_x64-setup.exe
app\src-tauri\target\release\bundle\msi\Links_3.3.2_x64_zh-CN.msi
app\src-tauri\target\release\bundle\portable\Links_3.3.2_portable.zip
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
npm run release:acceptance -- phase=full port=9239 mockUrl=http://127.0.0.1:9238/v1/chat/completions
```

`release:acceptance` 驱动已启动且开启 WebView2 远程调试端口的 release 真身；可按 `RELEASE.md` 选择 `phase`，并使用独立应用数据目录，避免触碰日常数据。

## 数据

- 安装版：系统应用数据目录 `CharacterTheater/data`
- 便携：exe 同级 `portable.txt` 或已有 `data/` → `data/`
- Key：安装模式进系统凭据；便携模式进 `data/secrets.dat`
- 聊天图片：`data/attachments/`
