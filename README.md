# 角色剧场

角色剧场 v1.0 是一个本地桌面 AI 角色聊天应用：角色档案决定“演谁、怎么说话”，每个角色可以选择不同的 AI 接口和模型；既能单聊，也能把多个角色拉进群聊，让角色回应人类并彼此对话。

## 当前能力

- 多 AI 接口配置：DeepSeek、OpenAI、Gemini 兼容接口、Kimi / Moonshot、通义千问、SiliconFlow、自定义 OpenAI-compatible 接口
- 每个角色独立选择接口、模型和温度，修改后下一条消息生效
- 单聊流式回复、历史保存、重新生成、删除、清空和导出
- 群聊成员管理、顺序发言、自动轮次和“继续一轮”
- 群聊中的后发言角色能看到其他角色刚才说的话

## 示例角色

首次运行会导入 5 个 Family Guy 示例角色：

- Peter Griffin
- Joe Swanson
- Glenn Quagmire
- Cleveland Brown
- Brian Griffin

规则：

- 首次运行或从旧版本升级时最多导入一次
- 与普通角色一样可以编辑、换模型、复制和删除
- 删除后不会自动重新出现
- 旧版示例角色赵铁嘴、小满会在升级到当前示例种子时移除

## 启动

前提：安装 Node.js、Rust 和 Cargo。

```bash
cd app
npm install
npm run tauri dev
```

首次启动后打开“AI 接口”，为至少一个接口填写请求地址、API Key 和默认模型；然后在角色编辑器中选择该接口和实际模型 ID。

## 数据

安装版数据保存在系统应用数据目录的 `CharacterTheater/data`。在 exe 同级放置 `portable.txt`，或使用已有 `data` 目录时，程序进入便携模式并把数据保存在 exe 同级：

```text
data/
├── ai_providers.json
├── characters.json
├── conversations.json
├── groups.json
├── group_conversations.json
└── exports/
```

安装模式下 API Key 保存在操作系统凭据管理器，不写入 `ai_providers.json`。便携模式无法使用与安装目录绑定的系统凭据，因此 Key 保存在本地混淆文件 `data/secrets.dat`。旧版 `deepseek_key.txt` 会在启动时自动迁移并删除。

## 群聊工作方式

1. 用户在群聊中发送消息。
2. 成员按群聊设置中的顺序逐个回复。
3. 每个角色使用自己的接口、模型、温度和人设。
4. 后发言角色会看到完整的近期群聊记录，所以可以直接回应其他角色。
5. 点击标题栏的继续按钮可以让角色在没有新的人类消息时继续一轮。
6. 自动轮数限制为 1—3，防止无限循环。

## 构建

```bash
npm run build
npm run verify:all
cargo test --manifest-path src-tauri/Cargo.toml
npm run release:build
```

前端产物位于 `dist/`，Tauri/Rust 产物位于 `src-tauri/target/`。

发布前人工验收项目见 `app/RELEASE.md`，版本变更见 `app/CHANGELOG.md`，完整路线图见根目录的《产品计划书.md》。
