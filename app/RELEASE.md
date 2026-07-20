# 发布检查清单（角色剧场 v1.1）

本文件是打包发布前的手动核对清单。自动化验证见 `npm run verify:all`；本清单覆盖自动化测不到的人工项（安装、升级、真实模型调用）。

> 2026-07-21：v1.1 功能与自动化验收门禁已通过（`verify:all` + `cargo test` 31 项）。版本号已对齐到 1.1.0。安装包与桌面冒烟需再跑 `npm run release:build` / `release:verify`。公开分发前仍需真实 Key 与受信任签名证书。

## 一、打包前

- [x] `npm run verify:all` 全绿（构建 + 单测 + 特性检查 + mock E2E + 评测数据集）。
- [x] `cargo test --manifest-path src-tauri/Cargo.toml` 全绿（31 项）。
- [x] `src-tauri/tauri.conf.json`、`package.json`、`Cargo.toml` 与锁文件版本均为 1.1.0。
- [x] `productName`、`identifier`、`publisher`、`copyright` 正确。
- [x] 图标齐全（`icons/` 下 32/128/128@2x/icon.ico/icon.icns）。
- [x] CSP 已收紧（非 `null`），release 程序启动后前端成功调用后端并初始化数据。
- [x] v1.1 特性检查覆盖：表情展开、发图 vision 分支、自然群聊 @ 优先插话、聊天抛光。

## 二、构建产物

- [x] `npm run release:build` 成功产出 Windows 安装包。
  - Windows：NSIS `.exe` 安装包 + MSI，带简体中文/英文语言选择。
  - macOS：`.dmg` / `.app`（未在本机构建）。
  - Linux：`.AppImage` / `.deb`（未在本机构建）。
- [x] 安装包体积合理；`npm run release:verify -- --artifacts` 通过。

## 三、全新安装（installed 模式）

- [ ] 在无历史应用数据、独立 WebView 用户目录下安装后可启动，版本为 1.1.0。
- [x] 首次启动显示隐私与费用说明，确认后第二次启动不再显示。
- [x] 数据目录落在系统应用数据目录，设置界面显示「已安装模式」和实际路径。
- [x] 自动导入当前示例角色（Peter / Joe / Quagmire / Cleveland / Brian）；通过 UI 删除其中一个后重启不复现。
- [x] 未配置任何接口时发送消息，桌面 UI 显示明确的 API Key 配置错误。

## 四、v1.1 聊天体验（至少一次桌面冒烟）

- [ ] 表情面板可插入 emoji；发给模型时为 `[表情:名称]`（可用 mock 抓请求或观察无异常报错）。
- [ ] 选择 / 粘贴 / 拖拽图片成功进入待发送区，气泡可预览与灯箱放大。
- [ ] 无视觉模型角色：只注入文字图片说明，不把二进制图塞进请求。
- [ ] 有视觉模型角色（若有真实 Key）：可走 `image_url` 多模态路径。
- [ ] Markdown 气泡、复制按钮、Toast、流式增量正常。
- [ ] 群聊 `@角色` 优先回应，其他成员仍可插话；显示「正在输入…」。

## 五、真实接口冒烟（至少一个真实 Key）

- [ ] 在「AI 接口」填入真实 Key，「测试连接」通过。
- [ ] 使用真实接口复核单聊流式回复和停止。
- [ ] 使用真实接口复核 ≥2 角色群聊和「继续聊」。
- [x] API Key 不出现在 `ai_providers.json`；便携迁移验证确认 Key 进入混淆的 `secrets.dat` 且不写系统凭据（1.0 已验，1.1 未改存储路径）。
- [x] 桌面 UI 验证长期记忆手动增删，以及 RAG Markdown 导入、检索命中和删除（1.0 已验）。

## 六、便携模式

- [x] 在 exe 同级放 `portable.txt` 后启动，数据写入 exe 同级 `data/`（1.0 已验）。
- [ ] 1.1.0 便携包启动后可发图，附件落在 `data/attachments/`。
- [x] 整个便携目录复制后可再次启动，角色数据和 `secrets.dat` 保持不变。
  - 注意：便携模式的 Key 存 `data/secrets.dat`（混淆），installed 模式存系统凭据；跨模式不自动迁移 Key，需重填。

## 七、升级与数据迁移

- [ ] 从 1.0.0 升级到 1.1.0：旧角色、会话、记忆、资料库保留。
- [x] 旧 `deepseek_key.txt` 迁移逻辑仍可重入（1.0 已验）。
- [ ] 旧会话无 `attachments` 字段时仍可正常加载。

## 八、健壮性

- [x] 自动化测试确认损坏 JSON 能从 `.backup.json` 恢复，并生成 `.corrupt-*.json`。
- [x] Rust 网络客户端测试确认连接失败返回可读错误；loopback 绕过系统代理。

## 九、发布收尾

- [x] 变更写入 `CHANGELOG.md` 的 `1.1.0` 段。
- [x] 根目录与 `app/README.md`、`产品计划书.md` 与实现一致。
- [ ] 代码签名（若有受信任证书）后上传安装包与 checksum。
