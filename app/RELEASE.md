# 发布检查清单（角色剧场 v1.0）

本文件是打包发布前的手动核对清单。自动化验证见 `npm run verify:all`；本清单覆盖自动化测不到的人工项（安装、升级、真实模型调用）。

> 2026-07-16：Windows v1.0.0 发布候选产物已生成。自动化、干净 installed 桌面 UI、MSI 解包、NSIS 安装/卸载、升级迁移和便携复制已验证；未勾选项需要真实 Key 或受信任签名证书。

## 一、打包前

- [x] `npm run verify:all` 全绿（构建 + 单测 + 特性检查 + mock E2E + 评测数据集）。
- [x] `cargo test --manifest-path src-tauri/Cargo.toml` 全绿（23 项）。
- [x] `src-tauri/tauri.conf.json`、`package.json`、`Cargo.toml` 与锁文件版本均为 1.0.0。
- [x] `productName`、`identifier`、`publisher`、`copyright` 正确。
- [x] 图标齐全（`icons/` 下 32/128/128@2x/icon.ico/icon.icns）。
- [x] CSP 已收紧（非 `null`），release 程序启动后前端成功调用后端并初始化数据。

## 二、构建产物

- [x] `npm run release:build` 成功产出 Windows 安装包。
  - Windows：NSIS `.exe` 安装包 + MSI（若启用），带简体中文/英文语言选择。
  - macOS：`.dmg` / `.app`。
  - Linux：`.AppImage` / `.deb`。
- [x] 安装包体积合理：MSI 5.39 MiB，NSIS 3.62 MiB；发布验证会拒绝过旧或异常体积产物。

## 三、全新安装（installed 模式）

- [x] 在无历史应用数据、独立 WebView 用户目录下安装后可启动，版本为 1.0.0。
- [x] 首次启动显示隐私与费用说明，确认后第二次启动不再显示。
- [x] 数据目录落在系统应用数据目录，设置界面显示「已安装模式」和实际路径。
- [x] 自动导入当前示例角色（Peter / Joe / Quagmire / Cleveland / Brian）；通过 UI 删除其中一个后重启不复现。
- [x] 未配置任何接口时发送消息，桌面 UI 显示明确的 API Key 配置错误。

## 四、真实接口冒烟（至少一个真实 Key）

- [x] 打包后的桌面 UI 已连接本地 OpenAI-compatible mock，验证测试连接、流式单聊、立即停止、重新生成、导出和清空。
- [x] 打包后的桌面 UI 已验证群聊顺序/随机/用户指定/角色点名/主持五种模式、角色上下文和「继续一轮」。
- [ ] 在「AI 接口」填入真实 Key，「测试连接」通过。
- [ ] 使用真实接口复核单聊流式回复和停止。
- [ ] 使用真实接口复核 ≥2 角色群聊和「继续一轮」。
- [x] API Key 不出现在 `ai_providers.json`；便携迁移验证确认 Key 进入混淆的 `secrets.dat` 且不写系统凭据。
- [x] 桌面 UI 验证长期记忆手动增删，以及 RAG Markdown 导入、检索命中和删除。

## 五、便携模式

- [x] 在 exe 同级放 `portable.txt` 后启动，数据写入 exe 同级 `data/`，版本为 2。
- [x] 整个便携目录复制后可再次启动，角色数据和 `secrets.dat` 保持不变。
  - 注意：便携模式的 Key 存 `data/secrets.dat`（混淆），installed 模式存系统凭据；跨模式不自动迁移 Key，需重填。

## 六、升级与数据迁移

- [x] 用隔离的旧版角色、会话、临时文件和旧 Key 数据启动 1.0.0 release。
- [x] 启动后旧角色保留、当前示例补齐，`data_version.json` 推进到版本 2。
- [x] 旧 `deepseek_key.txt` 被迁移进便携凭据存储并删除源文件。
- [x] 连续启动两次后凭据和角色数据保持不变，迁移可重入。

## 七、健壮性

- [x] 自动化测试确认损坏 JSON 能从 `.backup.json` 恢复，并生成 `.corrupt-*.json`。
- [x] Rust 网络客户端测试确认连接失败返回可读的「无法连接」错误而非崩溃。

## 八、发布收尾

- [x] 更新 `README.md`、《产品计划书.md》和 `CHANGELOG.md` 中的版本状态。
- [x] 建立 Git 发布基线并打 `v1.0.0` 标签，版本变更记录见 `CHANGELOG.md`。
- [x] 归档本次自动化与发布验收报告（`evaluation/reports/v1.0.0-release.md`）。
- [ ] 使用受信任的代码签名证书签署 MSI 与 NSIS；当前产物为 `NotSigned`。

---

> 说明：当前默认示例为 Family Guy 五人组。Peter Griffin 同时保留人格评测夹具（`characters/peter.json` + `evaluation/peter-persona.json`）。
