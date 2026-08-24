# 发布检查清单（Links v3.5.x）

本文件是打包发布前的手动核对清单。自动化验证见 `npm run verify:all`；本清单覆盖自动化测不到的人工项（安装、升级、真实模型调用）。

> 2026-08-18：第二轮「专家正确性 + 用户真实体验」整改及核心人工验收完成。3.0.1 在该基线上补充 DeepSeek 一次性兼容迁移：只迁移官方地址 + 旧默认模型，自定义代理/模型不动，失败可重试，读取路径不再反复覆盖。公开分发前仍有条件项：真实视觉模型 `image_url`、外部 embedding 成功路径、受信任签名与上传凭据。
>
> **2026-08-13 晚：3.0.0 便携包自动化冒烟 13 项全过**（真实 release exe + 本地 mock 模型 + WebView2 CDP 驱动真实 UI）：便携启动与数据目录、首启隐私说明、CSP 收紧后 IPC 连通并完成流式对话、v1→v2 迁移全链路（明文 key 入 secrets.dat、tmp 清理、版本推进）、示例 seed、单聊流式与落盘、清空对话、**清空后再聊上下文非空（审查回归）**、群聊两成员依次回复、**多人连续发言气泡不串（审查回归）**、后发言者读到前者、群聊落盘、一键备份出 zip。下方清单中被覆盖的项已标注「自动化已验」；剩余人工项集中在：真实 Key、发图/视觉、安装包安装与升级、滚动手感、分支切换。
>
> **2026-08-16 本轮 release 真身冒烟通过**（包含分支 ID 修复的重新编译产物，`角色剧场_3.0.0_portable.zip` 全新解压目录 + 独立 WebView2 profile + 本地 mock 模型）：首次启动隐私层、便携 `data/`、假 Key 写入 `secrets.dat`、未配置接口提示、单聊流式/重生成/停止、记忆增删、Markdown RAG 导入/检索/删除、角色与群聊增删、顺序/继续聊及其余四种群聊模式、群聊导出/清空、删除 Brian 后关闭重启均通过；二次启动 `privacyVisible=false` 且角色数为 4。该轮脚本同时校正了当前 UI 的 Toast 与列表行选择器，并让 mock 回复避免人为触发防复读护栏。剩余人工项仍为真实 Key/视觉模型、安装包安装与升级、滚动手感和完整分支 UI 往返。
>
> **2026-08-17 最终 release CDP 验收通过**（最终构建的全新隔离副本 + 本地 mock 模型）：接口设置的 Key 留空保留与固定保存区、临时开场白动作、复制成功 Toast、会话草稿、引用、编辑后重发、分支隔离/重载/返回主线、生成中保留草稿与上滑位置、「更安静」点名回应均通过。普通双角色群聊产生 2 条自然回复、机械 `@` 为 0；关闭应用后重新启动，正确恢复 `Peter-Joe-final-verified-quiet` 会话。
>
> **2026-08-18 3.1.0 第二轮 release 真身验收通过**（`X:\codex-live-acceptance-3.1.0-20260818-163854` 全新 portable 解压目录 + 独立 WebView2 profile + 本地 mock 模型）：`phase=full` 覆盖接口保存、复制、草稿、引用、编辑重发、稳定分支隔离/重载、生成中上滑锚定、自然群聊与安静模式；关闭应用并使用同一隔离目录重启后，`phase=restore` 正确恢复 `Release-3.1.0-quiet`。
>
> **2026-08-19 3.2.0 release 真身验收通过**（`X:\codex-live-acceptance-3.2.0-20260819-000603` 全新 portable 解压目录 + 独立 WebView2 profile + 本地 mock 模型）：`phase=full` 覆盖接口保存、复制、草稿、引用、编辑重发、稳定分支隔离/重载、生成中上滑锚定、自然群聊与安静模式；关闭应用并使用同一隔离目录重启后，`phase=restore` 正确恢复 `Release-3.2.0-quiet`。隔离数据目录保持 data version 3，未引入不可回滚的数据格式变化。
>
> **2026-08-19 3.3.0 release 真身验收通过**（`app/src-tauri/target/live-acceptance-3.3.0-final` 全新 portable 解压目录 + 独立 WebView2 profile + 本地 mock 模型）：`phase=full` 与关闭重启后的 `phase=restore` 均通过，恢复 `Peter + Joe 验收群-quiet`；窗口标题已是 `Links`。同轮另有改名后的覆盖升级实测（四种场景 × 10 项断言），详见「八、升级与数据迁移」。
>
> **2026-08-19 3.3.2 真身上复验两个长期条件项**（同一个便携隔离副本 + 独立 WebView2 profile + CDP）：外部 embedding 重建索引 **22 项全过**（`scripts/verify-embedding-reindex.cjs`，真实 `BAAI/bge-m3`），发图的 `image_url` 多模态路径**应用侧 21 项全过**（`scripts/verify-vision-image.cjs`，不需要任何 Key）。*（两个脚本 2026-08-22 合并 CDP 驱动层时改成 ESM，现名 `verify-embedding-reindex.mjs` / `verify-vision-image.mjs`；这段记录的是当时真实跑过的东西，文件名原样保留。）*详见下方「四、聊天体验冒烟」与「五、新功能冒烟」里的对应条目。至此公开分发前的外部条件只剩三样：**一个有余额且带视觉模型的账号**（用来确认厂商侧真能看懂图）、受信任签名、上传与更新器托管。顺带在真身上挖出并修掉一个真 bug：视觉白名单漏了 GLM-\*V 与 Omni 两系（见 CHANGELOG `Unreleased`）。

> **2026-08-20 3.4.0 真身验收通过**（`app/src-tauri/target/live-acceptance-3.4.0-final`，最终产物的全新 portable 解压目录 + 独立 WebView2 profile + 本地 mock 模型）：`phase=full` 与关闭重启后的 `phase=restore` 均通过。本轮新增一项真身门禁「图标几何」（`scripts/verify-icons-live.mjs`），因为这一版换了图标库主版本，而空几何是编译与交互双双测不出来的失败模式。公开分发前的外部条件仍是三样：**一个有余额且带视觉模型的账号**、受信任签名、上传与更新器托管——其中更新器托管现在卡在「仓库是私有的，GitHub Releases 的资产匿名拿不到」这个岔路口，需要一次拍板。

> **2026-08-24 3.5.0 真身验收通过**（`app/src-tauri/target/live-acceptance-3.5.0-final`，最终产物的全新 portable 解压目录 + 独立 WebView2 profile + 本地 mock 模型）：`phase=full` 与关闭重启后的 `phase=restore` 均通过，两次都是**优雅关闭**。隔离数据目录 `data_version` 仍是 **4**，本版没有数据格式变化，升级路径就是普通覆盖安装。本版另有一件与产物无关但影响发布纪律的事：**仓库转为公开，并且发现 CI 从 2026-08-19 起因账单拦截一次都没跑过**——此前每次 push 那 4–9 秒的「红」全是 job 未启动，不是代码问题。转公开后 Actions 免费，CI 第一次真正执行完门禁（9 分 12 秒，绿）。公开分发前的外部条件收窄为两样：**一个有余额且带视觉模型的账号**、受信任签名——更新器托管那个岔路口已经因为仓库公开而消失，`tauri-plugin-updater` 的匿名 GET 现在能拿到 GitHub Releases 资产了。**同日完成本机 3.4.0 → 3.5.0 覆盖安装**：数据 14 个文件两次 sha256 比对全等、五个角色照常渲染；安装位置从 `%LOCALAPPDATA%\Links` 变成了 `X:\Links`（见下方 3.5.0 段末，含一处误判记录）。

## 3.5.0 真 bug 修复与门禁换判据发布收口

- [x] `package.json`、`package-lock.json`（两处）、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 统一为 3.5.0。**本轮没有数据格式变化**（`data_version` 仍是 4），不需要 3.3.2 那样的迁移演练。
- [x] `npm run verify:all` 全绿（exit 0）：前端 **170** 项单测（8 个文件）、Rust **147** 项测试（`0 filtered out`——这一条本身是 3.5.0 才修好的，此前门禁只跑 1 个）、**61** 项特性检查、可访问性 67 按钮 / 32 控件 / 11 弹窗、性能基线（1k / 10k）、严格 Clippy `-D warnings`、`SCRIPTS_PARSE_OK 20 个脚本`、`E2E_MOCK_OK`、`PERSONA_EVAL_DATASET_OK 12 cases`、`RELEASE_METADATA_OK v3.5.0`。
- [x] 3.5.0 NSIS、MSI、portable 构建与 `npm run release:verify -- --artifacts` 产物门禁通过，产物文件名为 `Links_3.5.0_*`：
  - MSI：5,873,664 bytes，SHA-256 `9e97f054fce4edaf88e77aa08e131a8d97e3781a4394d9d46cbdde8beec895e8`。
  - NSIS：3,847,622 bytes，SHA-256 `e0cdd5d6b06189db019292c0434efb0c2783d6637b9a7cf0d96b829c568280ad`。
  - portable：5,515,914 bytes，SHA-256 `d260c61d3bb1adde313e4feab937d332461dbad647d74d7256b44058b031693d`；`PORTABLE_CONTENT_OK`。
  - **本轮一次构建成功**，没有踩 3.4.0 那个「构建完才动 `package.json`」的坑：动手前先读了 `verify-release.mjs` 的新鲜度扫描表（`index.html` / `package.json` / `src` / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` / `src-tauri/nsis-hooks.nsh` / `src-tauri/src` / `src-tauri/icons` / `characters/examples.json`），确认 `RELEASE.md` 与 `CHANGELOG.md` **不在表里**，所以文档收尾安排在构建之后写。
- [x] 真身验收在**最终产物**上跑（`src-tauri/target/live-acceptance-3.5.0-final` 全新解压目录 + 独立 WebView2 profile + 本地 mock 模型）：`phase=full` 覆盖接口保存与 Key 留空（`keyState: "Key 已保存"` + `keyFieldBlank: true`）、临时开场白动作、复制 Toast、草稿、引用、编辑重发、分支隔离/重载/返回主线（`br-1787540227-7b814113`）、生成中保留草稿与上滑锚定、自然群聊（**2 条回复、机械 `@` 为 0**）、安静模式点名回应；`phase=restore` 正确恢复 `Peter + Joe 验收群-quiet`。两个阶段的关闭都是优雅关闭。
- [x] **CI 第一次真正跑完并转绿**（`build.yml`，Windows，9 分 12 秒）。这一版之前它从 2026-08-19 起就没启动过——私有仓库 Actions 计费停了，job 直接不启动，而「红」和「没跑」在 run 列表里长得一模一样。转公开后第一次真跑，立刻红在一条**只在 CI 红、本地永远绿**的门禁 bug 上（`.gitattributes` 是 `* text=auto`，Windows runner 检出 CRLF，而门禁一条跨行正则写死了 `\n`）；修在读取处并用 `git -c core.autocrlf=true clone` 复现验证过才推。**结论：在此之前所有「CI 通过」的记述都是没有依据的，包括 3.4.0 段里那一条。**
- [x] **本机 3.4.0 → 3.5.0 覆盖安装通过**（2026-08-24）。沿用 3.4.0 那轮的纪律：确认无运行实例 → `scripts/install-state.cjs` 存前快照（`src-tauri/target/install-state-before-350.json`）→ 14 个数据文件复制到 `src-tauri/target/pre-350-backup/` 并留 sha256（`pre-350-digest.json`）→ `Links_3.5.0_x64-setup.exe /S`（exit 0）→ 后快照 → 启动一次真身 → 按 PID 优雅关闭（**全程未用 `taskkill /IM`，本机已装 exe 与隔离验收副本同名**）。
  - 数据侧：本轮**没有迁移**（`data_version` 前后都是 4），判据是「有没有被动过」——覆盖安装后 14 个文件 sha256 `changed [] added [] removed []`；启动一次真身后**再比一遍仍然全等**。
  - 真身侧：注册表 `InstallLocation` → 启动 → 经 CDP 读页面：标题 `Links`、无「启动失败」卡片、`characters.json` 里五个角色名**全部出现在侧栏**（`missingFromSidebar: []`）、94 个 `svg.ui-icon` / 271 个几何子节点 / **零空壳**。
  - 安装侧：卸载条目仍**只有一条**（`Links|Links|3.5.0|Links`），厂商键一个子项，开始菜单与桌面两个快捷方式都指向新 exe。已装 exe `FileVersion=3.5.0`、16,297,984 bytes、SHA-256 `1940C701BAA1B123B97EBE717DCC8A17670BD7153BCC58077CABDBF05EAF44B1`。
  - **⚠️ 安装目录从 `%LOCALAPPDATA%\Links` 变成了 `X:\Links`**。前快照记录的 3.4.0 装在 `C:\Users\<用户>\AppData\Local\Links`；本轮的静默安装是**从 `X:\聊天群\app` 这个 X 盘工作目录发起、且没有传 `/D=`** 的，装完后卸载条目、厂商键与两个快捷方式**全部一致地**指向 `X:\Links`，即安装本身是完整自洽的，不是半吊子。**「是不是 cwd 盘符决定了 `$INSTDIR`」这个机制没有验证过**——验证它需要再装一次，而位置已按用户意愿定在 X 盘，所以这条记为观察，不记为结论。往后要装到指定位置，显式传 `/D=<路径>`（NSIS 要求它是最后一个参数且不加引号）。
  - **一处误判，记下来防止再犯**：装完我先去 `%LOCALAPPDATA%\Links` 看，发现只剩一个陈旧的 `uninstall.exe`，据此报了「安装坏了、本机 Links 打不开」——**错的**。真实情况是新版装到了别处，而我拿「假设的路径」当判据，没顺着注册表的 `InstallLocation` 走。一次性探针 `target/check-installed-350.mjs` 已据此改成从注册表读安装位置（340 版是写死 `%LOCALAPPDATA%\Links` 的）。
  - **遗留一处孤儿**：`%LOCALAPPDATA%\Links\uninstall.exe`（3.4.0 的旧卸载器，所在目录已无应用）。**刻意没有动它**——它是 3.4.0 的卸载器，跑起来可能会去清现在属于 3.5.0 的注册表项；要清应该直接删文件与空目录，而不是执行它。

## 3.4.0 参数复验与依赖大扫除发布收口

- [x] `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 统一为 3.4.0。**本轮没有数据格式变化**（`data_version` 仍是 4），所以不需要 3.3.2 那样的迁移演练；升级路径就是普通覆盖安装。
- [x] `npm run verify:all` 与 `cargo test` 全绿：前端 65 项单测、31 项特性检查、可访问性 67 按钮 / 32 控件 / 11 弹窗、性能基线（1k / 10k 规模）、严格 Clippy `-D warnings`、Rust **111 项**测试、`RELEASE_METADATA_OK v3.4.0`。
- [x] 3.4.0 NSIS、MSI、portable 构建与 `npm run release:verify -- --artifacts` 产物门禁通过，产物文件名为 `Links_3.4.0_*`：
  - MSI：7,319,552 bytes，SHA-256 `7c377812ab304f44f03ed8a981a0a161249c588e1c33c1734f114057ff335fa3`。
  - NSIS：4,856,212 bytes，SHA-256 `ba9a30621be1aa28182931407146e53f4405ad7b08de5225f9f8e33c2d548de2`。
  - portable：7,009,947 bytes，SHA-256 `6850998b24a5dc934256b24db242179ccc8819d2aa326e6111fa74f2247b421f`；`PORTABLE_CONTENT_OK`。
  - **本轮构建了两次，发布的是第二次的产物**：第一次构建完成后决定把新的图标真身探针纳入 `verify:scripts`，那要改 `package.json`——而 `package.json` 在 `verify-release.mjs` 的产物新鲜度扫描列表里，于是旧产物立刻被判为「早于应用源码」。这条断言就是为这种情况写的（3.3.0 那轮踩过「构建完才动 `package.json`」的坑），本轮按它的指示重新构建，没有把旧包拿去发。
- [x] 真身验收在**最终产物**上重跑（`src-tauri/target/live-acceptance-3.4.0-final` 全新解压目录 + 独立 WebView2 profile + 本地 mock 模型）：`phase=full` 覆盖接口保存与 Key 留空、临时开场白动作、复制 Toast、草稿、引用、编辑重发、分支隔离/重载/返回主线、生成中保留草稿与上滑锚定、自然群聊（2 条回复、机械 `@` 为 0）、安静模式点名回应；`phase=restore` 正确恢复 `Peter + Joe 验收群-quiet`。
  - restore 这一轮的关闭动作是**强杀**（`graceful close timed out`，因为图标探针占着同一个 CDP 目标），重启后会话照样恢复——比优雅关闭更强的持久化证据。
- [x] **新增一项真身门禁：图标几何**（`scripts/verify-icons-live.mjs`，纳入 `verify:scripts` 语法门禁）。本版换了图标库主版本（`lucide` 0.544 → 1.31），而「图标名还在导出、类型也对、几何路径空了」这种失败 `tsc` 查不出来、交互验收也测不出来（按钮照样能点，只是看不见）。在 3.4.0 真身上实测 **71 个 svg / 208 个几何子节点 / 22 种图标、零空壳**，子节点标签只有 `circle`/`path`/`rect`。
  - 覆盖边界写在脚本注释里，别读成「36 个图标全验过」：它统计当前页面上实际渲染出来的那些。库级几何失效会让所有图标一起变空壳（这个样本足以否证），单个图标名被删或改名会在 `tsc` 编译 `ui/icons.ts` 的 import 时就报错（到不了这里）；真正落在缝里的只剩「偏偏那一个图标的几何空了」。
- [x] **推送完成**（2026-08-20）：`git push origin master` → `d0af2b5..e50eacd`，`build.yml` 的 push 触发分支就是 `master`，所以这次推送已经触发一次三平台 CI。**本轮没有读 CI 结果**——查 run 状态需要 PAT（只走 `GH_TOKEN` 环境变量注入、不做 `gh auth login` 持久化，见 3.3.2 段），手上没有。
- [x] **3.3.2 → 3.4.0 本机覆盖安装通过**（2026-08-20）。沿用 3.3.2 那轮的纪律：确认无运行实例 → `scripts/install-state.cjs` 存前快照（`src-tauri/target/install-state-before-340.json`）→ 14 个数据文件复制到 `src-tauri/target/pre-340-backup/` 并留 sha256（`pre-340-digest.json`）→ `Links_3.4.0_x64-setup.exe /S`（exit 0）→ 后快照 → 启动一次真身 → 按 PID 优雅关闭（**全程未用 `taskkill /IM`，本机已装 exe 与隔离验收副本同名**）。
  - 安装侧：卸载条目仍**只有一条**，`Links|Links|3.3.2|Links` → `Links|Links|3.4.0|Links`（同一安装目录）；安装目录仍只有一个且只含 `character-theater.exe` + `uninstall.exe`；厂商键一个子项；开始菜单与桌面两个快捷方式都指向新 exe。已装 exe：`FileVersion=3.4.0 ProductVersion=3.4.0`、19,850,240 bytes、SHA-256 `ddf721ce2ca352a75022e7cd435c545c70fe21cef5434eec2221939a09ebd123b`。
  - 数据侧：本轮**没有迁移**（`data_version` 前后都是 4），所以判据不是「迁移是否正确」而是「有没有被动过」——覆盖安装后 14 个文件的 sha256 `changed [] added [] removed []`；启动一次真身后**再比一遍仍然全等**（正常启动不写盘，`example_characters_v4.seeded` 挡住了重复 seed）。
  - 真身侧：不是只看「进程活着」。用真实 WebView2 profile 启动后经 CDP 读页面：标题 `Links`、无「启动失败」卡片、`characters.json` 里五个角色名**全部出现在侧栏**（`missingFromSidebar: []`）、54 个 `svg.ui-icon` / 167 个几何子节点 / 零空壳（这份是真实数据下的图标几何复核，与门禁那次跑在隔离 portable 副本上）。

## 3.3.2 迁移收尾发布收口

- [x] `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 统一为 3.3.2；数据格式版本 **v3 → v4**（本轮唯一的数据结构相关动作就是这条迁移）。
- [x] `npm run verify:all` 与 `cargo test` 全绿：31 项特性检查（新增 1 项，并把「种子里的语言规则必须逐字出现在迁移表里」写成断言，防止以后改种子却漏改迁移）、Rust 108 项测试（迁移模块 9 → 12）、严格 Clippy `-D warnings`、`RELEASE_METADATA_OK v3.3.2`。
- [x] 3.3.2 NSIS、MSI、portable 构建与 `npm run release:verify -- --artifacts` 产物门禁通过，产物文件名为 `Links_3.3.2_*`：
  - MSI：7,299,072 bytes，SHA-256 `d35359bfda71cc21e404273cd487c707feecd2c78f8ea1af2559f5f829f39527`。
  - NSIS：4,845,234 bytes，SHA-256 `c24a3a4757b50c20837b0e94423e2080d7b891f284df39c58a201210dd4a8e38`。
  - portable：6,990,371 bytes，SHA-256 `22eb9880b3834f064b320f9535afbad39c859d65c1c3b6741429a513ec71a6c7`；`PORTABLE_CONTENT_OK`。
  - 这次按 3.3.0/3.3.1 记下的纪律先改完全部源码与五处版本号、再跑 `release:build`，没有重复上一轮「构建完才动 `package.json`、把产物判成陈旧」的错。
- [x] **先在隔离副本上演练迁移，再动真实安装**：`Links_3.3.2_portable.zip` 解压到 `src-tauri/target/migration-rehearsal-3.3.2`，把真实 `characters.json` 复制进它的 `data/` 并把 `data_version` 按回 3，用独立 WebView2 profile 启动真身触发迁移，7 项断言全过——版本推进到 4、角色数不变、无残留 `Talk in English`、五条都换成跟随对话语言的措辞、**每个角色只有语言那一行变了其余逐字节相同**、名字/模型/接口/权重/记忆强度不变、第二次启动字节不变（幂等）。
- [x] 3.3.1 → 3.3.2 本机覆盖安装 + 真实数据迁移通过：先存快照与人设备份（`src-tauri/target/install-state-before-332.json`、`src-tauri/target/pre-332-backup/`），`Links_3.3.2_x64-setup.exe /S` 静默升级后启动一次真身触发迁移，再按 PID 优雅关闭（本机已装 exe 同名，全程未用 `taskkill /IM`）。live 数据 10 项断言全过：`data_version` 3 → 4、五个角色都在、`Talk in English` 归零、五条新措辞到位、逐字节只差那一行、其他字段不变、会话（1 个会话 6 条消息）与 providers 完好、迁移写盘留了 `characters.backup.json`、无 `.tmp`/`corrupt-` 残留。安装侧：卸载条目仍只有一条（`Links|Links|3.3.2|Links`）、安装目录仍只有一个（只含 `character-theater.exe` + `uninstall.exe`）、厂商键一个子项、开始菜单与桌面两个快捷方式都指向新 exe。后快照留在 `src-tauri/target/install-state-after-332.json`。
- [x] 迁移设计上的保守选择（写在这里免得以后当成 bug 改掉）：只做**整行逐字匹配**，匹配表列出全部三条历史原文（Peter 一条、Joe 一条、其余三人共用一条）；用户自己动过那一行就原样保留，没有角色命中时不写盘；替换后的新措辞不在匹配表里，所以重复执行天然幂等。匹配表里的字符串（含 em dash 与撇号）是从 `git show HEAD~3:app/characters/examples.json` 的字节里生成的，不靠手抄。
- 注意事项（3.3.1 那条注记至此作废）：3.3.1 的 CHANGELOG 曾写「已装好的 Peter 里仍留着那句英文指令，要彻底清掉可在『编辑角色』里删掉那一行」——3.3.2 起不需要手动操作，升级后首次启动自动清掉。
- [x] 首次推 GitHub 前的推送前检查（还没有远端，本轮只做本地能做完的部分）：
  - 全历史 83 个提交扫 8 类密钥特征（OpenAI/DeepSeek `sk-`、GitHub token、AWS、Google、Anthropic、PEM 私钥、硬编码 Bearer、非空 `api_key` 字面量）全部 clean；`secrets.dat`、`deepseek_key.txt`、`.env`、`id_rsa`、`*.pfx/p12/pem/keystore` 从未被跟踪过。仓库很小：packed 383 KiB、94 个跟踪文件，最大 blob 是 299 KiB 的 `design/shot.png`。
  - **删掉 `app/.github/workflows/ci.yml`**：GitHub Actions 只发现**仓库根** `.github/workflows/` 下的 workflow，嵌在 `app/` 里那份永远不会被执行；而且它没有 `working-directory: app`，即便被发现也会在仓库根跑 `npm ci`（那里没有 `package.json`）当场失败。它做的事是根目录 `build.yml` 的严格子集（单 Windows vs 三平台、无依赖审计）。特性检查第 16 项同步改为断言根目录 `../.github/workflows/build.yml` 存在，并加一条 `!app/.github/workflows` 反向断言，防止以后又在 `app/` 下建一个看着有、实际不跑的 CI。
  - `build.yml` 引用的四个 npm script（`verify:security`/`verify:all`/`verify:scripts`/`release:verify`）与两个脚本文件（`make-portable.mjs`/`verify-release.mjs`）全部解析得到；`npm ci --dry-run` 通过（lock 与 `package.json` 同步，这是 CI 第一步最常见的失败点）；`verify-release.mjs` 的产物新鲜度扫描在 `--artifacts` 分支内，CI 上不带该参数不会要求先有安装包。
  - 剩下的一步需要人在键盘前：`gh auth login`（gh 2.97.0 已装在 `C:\Program Files\GitHub CLI`，尚未登录）。之后 `gh repo create` + 推 `master`（`build.yml` 的 push 触发分支就是 `master`）。
- [x] **2026-08-19 推送完成并跑通首次真实 CI**：私有仓库 `MWXZL/links`，`master` 跟踪 `origin/master`。PAT 只走 `GH_TOKEN` 环境变量注入、不做 `gh auth login` 持久化（所以之后每次查 CI 都要重新提供，这是有意的取舍）。
  - **首个绿灯 run 是 `build #12`（10m36s，三平台矩阵 + 全门禁）**。它绿的原因值得记下来：它是 dependabot 把 vite PR #6 **rebase 到已含 h2 修复的 master** 之后触发的 `synchronize` run，是唯一一个 base 里带 `h2 0.4.16` 的 run。
  - `cargo audit` 是首次真实 CI 唯一的红点，且**推送前的本地门禁抓不到它**——`verify:all` 不含 advisory 扫描，公告 RUSTSEC-2026-0258 又是 2026-08-17 才发的。修复只动 `Cargo.lock` 里 h2 那一条（见 `90f06c3`）。同批还有 19 条 `unmaintained`/`unsound`（GTK3 绑定、`unic-*`、`ttf-parser`、`event-listener`），那些是 allowed warnings 不致失败。
  - dependabot 15:00 一次性开了 8 个 PR，其中 5 个 run 红（`tiktoken-rs` 0.7→0.12、`futures-util` 0.3.32→0.3.34、`lucide` 0.544→1.31、`dirs` 5→6、`tokio` 1.52.3→1.53.1）。`futures-util` 与 `tokio` 只是 patch 级不该编译失败，红的是同一个原因：它们的 base 还在 h2 修复之前，`security-audit` 判红。这 8 个 PR 是否合并需要单独决策（三个是破坏性大版本跳），本轮一律不动。
  - 同一批 PR 也把 macOS runner 并发占满了，`build #10`（h2 修复）与 `#11`（本次语义校准）排队一小时以上仍是 `in_progress`——不是卡死，是排队。

## 3.3.1 自用反馈修复发布收口

- [x] `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 统一为 3.3.1；数据格式版本保持 v3（纯缺陷修复，不触碰数据结构）。
- [x] `npm run verify:all` 与 `cargo test` 全绿：前端 63 项单测（4 个文件）、30 项特性检查（新增 4 项分别锁住占位气泡打字点、图标整块可点、弹窗跟随窗口、语言规则收尾）、`ACCESSIBILITY_SMOKE_OK 67 buttons 32 controls 11 dialogs`、mock E2E、12 项人格评测、`RELEASE_METADATA_OK v3.3.1`、Rust 105 项测试与严格 Clippy `-D warnings`。性能基线：1,000 条 `history_load 5.47ms / sidebar 0.01ms / search 4.88ms / rag 2.88ms`，10,000 条 `history_load 38.57ms / sidebar 0.09ms / search 49.09ms / rag 36.50ms`。
- [x] 3.3.1 NSIS、MSI、portable 构建与 `npm run release:verify -- --artifacts` 产物门禁通过，产物文件名为 `Links_3.3.1_*`：
  - MSI：7,323,648 bytes，SHA-256 `41c32f2af8c1b0f8d1fe56efe77f216a78e3dc359d3ab41a0d78dd66f7adf51c`。
  - NSIS：4,856,277 bytes，SHA-256 `567046e2687e3d1f75eafd604818db983bdad1f652c40ccfdeeeb2befa142669`。
  - portable：7,017,540 bytes，SHA-256 `33afe87d0d9db9c97adec817e349543676b18bf18fcd57294ab8c8dab6e3e05c`；zip 内 exe、`portable.txt` 与说明文件齐全。
  - 记一次自己踩的顺序错误：先跑完 `release:build` 才把两个新脚本加进 `verify:scripts`，而 `package.json` 是产物新鲜度断言的输入之一——加完立刻把已出的三个包判成陈旧。按 3.3.0 记下的纪律重跑了一次 `release:build`，上面这组哈希与下面两条真身验证都是**重跑之后**那份产物，先前那组（MSI `23c1ffc6…` / NSIS `5fb05787…` / portable `68f5015d…`）已作废。
- [x] 全新隔离目录 `app/src-tauri/target/live-acceptance-3.3.1` 完成 release 真身 `phase=full`；关闭应用、同目录重启后 `phase=restore` 通过并恢复 `Peter + Joe 验收群-quiet`。本轮把启动步骤固化成 `scripts/acceptance-harness.cjs`（解压便携包 → 独立进程起 mock 模型 → 独立 WebView2 profile + CDP 端口拉起真实 exe → 跑 `live-release-acceptance.mjs`），踩到并写进注释的三个坑：mock 必须独立进程（同进程时 `execFileSync` 阻塞事件循环，应用只会看到「连接超时」）、清理必须按 PID 而不能按镜像名（本机已装版本 exe 同名，`taskkill /IM` 会杀掉用户正在用的应用）、重启前必须等旧 WebView2 释放调试端口（否则新实例放弃开 WebView，进程活着但永远没有 CDP）。
- [x] 四处修复在 3.3.1 真实 release 二进制上逐条量过：`scripts/verify-331-fixes.cjs` 经 CDP 量真实 DOM 与真实系统提示，11 项全过（`VERIFY_331_FIXES_OK`，结果落 `src-tauri/target/verify-331-fixes.json`）。要点：流式中独立 `typing-row` 为 0、打字点恰好 1 处且在占位气泡的 `.bubble-text` 内；置顶与编辑按钮中心加两角三点 `elementFromPoint` 都命中按钮本身（26×26 全可点）；建群弹窗两行字段 `flex-direction: row` 且同行同 `top`、`left` 互不相同，`min-width: 0` + `max-height` + 内部滚动，视口压到 900×460 后弹窗与保存键仍在窗口内；系统提示开头是`【重要】…简体中文…`、结尾是`【语言 · 最终规则】…`（两处措辞不同，只能分别断言首尾）。
  - *（3.4.0 之后：该脚本更名为 `scripts/verify-live-layout.mjs`（2026-08-22 之前是 `.cjs`），只留下需要真实排版的那一半——打字点与语言规则两半已分别搬进 `src/ui/chat-dom.test.ts` 与 `intelligence.rs` 的快测试。上面这段记录的是当时真实跑过的东西，原样保留。）*
- [x] 3.3.0 → 3.3.1 本机覆盖安装通过：`Links_3.3.1_x64-setup.exe /S` 静默升级后卸载条目仍只有一条（`Links|Links|3.3.1|Links`）、安装目录仍只有一个（`%LOCALAPPDATA%\Links`，只含 `character-theater.exe` + `uninstall.exe`）、厂商键只有一个子项、开始菜单与桌面两个快捷方式都指向新 exe（3.3.0 那次桌面快捷方式记的是 MSIX 容器重定向路径 `…\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Local\Links\…`，这次两个都落在真实路径上）。安装的 exe 版本资源为 `Links|3.3.1|3.3.1|Links`，与 `target/release/character-theater.exe` 同尺寸且仅差 3 字节（`__TAURI_BUNDLE_TYPE_VAR_` 后 `NSS` 对 `UNK`），确认就是这次构建的同一个二进制。`%APPDATA%\CharacterTheater\data` 12 个文件逐项一致、角色 5 个、data version 3、`hasSecrets=false`（装机版 Key 在凭据管理器，符合预期）。升级后启动一次真身：进程起来、WebView2 拉起 24 个子进程、退出干净，数据目录未被改写。前后快照留在 `src-tauri/target/install-state-{before,after}-331.json`。
- 本轮修复的四个问题与根因（全部来自真实自用，不是推测）：
  1. **回复多出一栏**：3.0.0 为防群聊气泡串而先渲染的空占位气泡，与独立 `typing-row` 同时存在。打字点改画进占位气泡内部（`markAwaitingBubble`），独立一行只在占位气泡滚出渲染窗口时兜底。
  2. **弹窗错版 + 不跟随窗口**：`.field` 与 `.field-row` 同为单类选择器，`.field.field-row` 缺显式 `flex-direction: row` 时沿用 `column`，被 `align-items:flex-end` 全部靠右堆叠。另给 `.modal` 补 `min-width: 0`（flex 子项默认 `min-width:auto`，超宽 `nowrap` 子元素会顶开 `width`/`max-width`）与 `max-height` + 内部滚动。
  3. **置顶/编辑只有一小片能点**：`icon()` 产出裸 `<svg class="ui-icon">`，委托点击的 `e.target` 落在 SVG 上，`t.matches("[data-pin-char]")` 静默失败。CSS 加 `pointer-events:none`，委托处理器同时 `raw.closest("button")??raw`，两层都修。
  4. **群聊里个别角色整段说英文**：语言指令只在长系统提示开头出现一次，被英文人设 + 群聊转录 + 「最近回复」冲淡。新增 `language_tail` 按近因把规则钉在提示末尾（单聊与群聊都加）。同时查明种子里五个示例人设都硬编码英文规则，**Peter 那条措辞最松**（"then just butcher it Peter-style"）而其余四人是"then answer simply in that language"——正好对应只有他整段英文。种子已改为跟随当前对话语言。
- 注意：示例角色只在首次启动 seed 进用户数据目录，种子改动**不回填已有安装**。已装的 Peter 人设里仍留着旧英文句，靠 `language_tail` 压制；要彻底清掉需在「编辑角色」里手动删该行。`characters/peter.json`（人格评测夹具）故意保留原句不改。


## 3.3.0 命名与质量门禁发布收口

- [x] `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 统一为 3.3.0；数据格式版本保持 v3（改名不触碰数据结构）。
- [x] `npm run verify:all` 与 `cargo test` 全绿（含新增的 `verify:accessibility`、`verify:performance` 与 `cargo fmt --check`）：前端 61 项单测、26 项特性检查、`ACCESSIBILITY_SMOKE_OK 67 buttons 32 controls 11 dialogs`、mock E2E、12 项人格评测、`RELEASE_METADATA_OK v3.3.0 manifests icons csp nsis-rename-hook docs`、Rust 104 项测试与严格 Clippy `-D warnings`。性能基线：1,000 条 `history_load 2.95ms / sidebar 0.00ms / search 4.48ms / rag 2.96ms`，10,000 条 `history_load 31.92ms / sidebar 0.07ms / search 41.23ms / rag 35.13ms`。
- [x] 3.3.0 NSIS、MSI、portable 构建与 `npm run release:verify -- --artifacts` 产物门禁通过，产物文件名为 `Links_3.3.0_*`：
  - MSI：7,323,648 bytes，SHA-256 `b151c3eb6031b96a5a9a65d3129245eff162cd1966e5102bb1d8528670b3ceca`。
  - NSIS：4,857,706 bytes，SHA-256 `875fc730c0933e2d69e76a39104ecbaf2618bd8198dab233ee6704e0e49da407`。
  - portable：7,018,130 bytes，SHA-256 `d2a050b8d9bf7005147728f0f541d5d04411d857f2eab4e11b645cf2c7dec7df`；zip 内 exe、`portable.txt` 与说明文件齐全。
  - 注意：`tauri build` 每次都会给 exe 补写 bundle 类型信息并触发重编译，产物不可字节复现——升级验证与真身验收必须针对本次记录的这一份产物跑，重新构建一次哈希就变。本轮先改完全部构建输入（含 `package.json` 的 `verify:scripts`）再统一 `release:build`，产物门禁的「安装包早于应用源码」断言正是这样发现过一次陈旧产物。
  - 另注：NSIS 装出来的 exe 与 portable/`target/release` 里的 exe 哈希不同，但只差 3 个字节——`__TAURI_BUNDLE_TYPE_VAR_` 后的标记（安装版 `NSS`、便携版 `UNK`，Tauri 在每个 bundler 前打标、打完还原）。两者是同一次编译的同一个二进制，不要当成构建不一致。
- [x] 旧显示名 3.2.0 → Links 3.3.0 覆盖升级验证通过（见「八、升级与数据迁移」；需要新增的 NSIS preinstall hook 才成立）。
- [x] 全新隔离目录完成 release 真身 `phase=full`；关闭应用、同目录重启后 `phase=restore` 通过。`app/src-tauri/target/live-acceptance-3.3.0-final` 全新 portable 解压副本 + 独立 WebView2 profile + 本地 mock 模型；窗口标题为 `Links`；`phase=full` 覆盖接口保存（Key 留空保留、固定保存区）、临时开场白动作、复制 Toast、草稿、引用、编辑重发、分支隔离/重载/返回主线、生成中保留草稿与上滑锚定、自然群聊（2 条回复、机械 `@` 为 0）与「更安静」点名回应；重启后 `phase=restore` 恢复 `Peter + Joe 验收群-quiet`。隔离数据目录保持 data version 3，Key 落 `secrets.dat`。



## 3.2.0 IM 体验发布收口

- [x] `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 统一为 3.2.0；数据格式版本保持 v3。
- [x] 黑白灰主表面、蓝色操作反馈、线性 SVG 图标、姓名字标头像与 720px 会话抽屉完成真实 WebView2 验收。
- [x] `npm run release:build`、前端 61 项单测、26 项特性检查、mock E2E、12 项人格评测、Rust 103 项测试与严格 Clippy `-D warnings` 全绿。
- [x] 3.2.0 NSIS、MSI、portable 构建与 `npm run release:verify -- --artifacts` 产物门禁通过：
  - MSI：7,327,744 bytes，SHA-256 `c0ca3fca98c4c06bd97026ada714fa33c4fad876b646c07c796c671b0daf7f60`。
  - NSIS：4,854,125 bytes，SHA-256 `61cc439c56b0ec83ebc6ecb0ad6f75618d8b47e60d6aa12fc9f9525601cac08c`。
  - portable：7,018,787 bytes，SHA-256 `b4569d37d9de92071660802d839390b290f8c94b7b87c86764870106c2f3ee40`；zip 内 exe、`portable.txt` 与说明文件齐全。
- [x] `X:\codex-live-acceptance-3.2.0-20260819-000603` 全新隔离目录完成 release 真身 `phase=full`；关闭应用、同目录重启后 `phase=restore` 通过并恢复 `Release-3.2.0-quiet`。

## 3.1.0 结构重构发布收口

- [x] `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 统一为 3.1.0。
- [x] `SessionContext` 收拢会话身份、分支、渲染游标与 busy/request；流式气泡按稳定消息 id 定向更新。
- [x] happy-dom 回归覆盖渲染簿记、busy 状态机、滚动锚定与稳定气泡更新；前端 72 项单测通过。
- [x] `npm run verify:all`、Rust 106 项测试与严格 Clippy `-D warnings` 全绿。
- [x] 3.1.0 NSIS、MSI、portable 构建与 `npm run release:verify -- --artifacts` 产物门禁通过：
  - MSI：7,323,648 bytes，SHA-256 `aa75eab27834b297e01dfad8cd95331b52f4d2fd567040b9cf2d6cc7c8d7cfb0`。
  - NSIS：4,847,823 bytes，SHA-256 `4911a35cb03e185963757db8076dabcc71de4b53c18fcdacbffba2885a95553f`。
  - portable：7,021,215 bytes，SHA-256 `8fac686f42894bcc6dbfd3e57ecf6fbf4ee9f668de78b7ea71a4ad4456906b68`；zip 内 exe、`portable.txt` 与说明文件齐全。
- [x] `X:\codex-live-acceptance-3.1.0-20260818-163854` 全新隔离目录完成第二轮 release 真身 `phase=full`；关闭应用、同目录重启后 `phase=restore` 通过并恢复 `Release-3.1.0-quiet`。

## 3.0.1 当前发布收口

- [x] `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 统一为 3.0.1。
- [x] 数据版本升至 v3；DeepSeek 官方旧默认迁移、自定义代理/模型保留、幂等重试与迁移后手动回滚均有 Rust 回归测试。
- [x] `npm run release:acceptance` 已接入；`npm run verify:scripts` 与 `verify:all` 对验收脚本执行 `node --check`。
- [x] `npm run verify:all`、Rust 106 项全量测试、严格 Clippy `-D warnings` 全绿。
- [x] `npm run release:build` 产出 3.0.1 的 NSIS、MSI 与 portable zip。
- [x] `npm run release:verify -- --artifacts` 通过；3.0.1 真实产物如下：
  - MSI：7,323,648 bytes，SHA-256 `fea38be63ae573d300a539ce2590649e59259f21f8461de91e829cb405f18243`。
  - NSIS：4,850,072 bytes，SHA-256 `78b6253f93f03726119a484dcf8a26c6d965cb76f0fbfb5f5a9f9121736c371e`。
  - portable：7,018,967 bytes，SHA-256 `451227652faecc26342cfac33c81b8ae66f322f4df71182438e06ab0f7d1d98b`；zip 内 exe、`portable.txt` 与说明文件齐全。
- [x] 全新 portable 解压目录 + 独立 WebView2 profile 下，`phase=full` 验证接口保存、复制、草稿、引用、编辑重发、分支隔离、滚动锚定、自然群聊与安静模式；关闭重启后 `phase=restore` 正确恢复 `Release-3.0.1-quiet`。

> 下方 3.0.0 清单与哈希是历史验收基线；不得把其中的体积或 SHA-256 当作 3.0.1 产物数据。

## 一、打包前

- [x] `npm run verify:all` 全绿（构建 + 单测 + 特性检查 + mock E2E + 评测数据集）。
- [x] `cargo test --manifest-path src-tauri/Cargo.toml` 全绿（105 项）。
- [x] `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` 零警告。
- [x] `src-tauri/tauri.conf.json`、`package.json`、`Cargo.toml` 与锁文件版本均为 3.0.0。
- [x] `productName`、`identifier`、`publisher`、`copyright` 正确。
- [x] 图标齐全（`icons/` 下 32/128/128@2x/icon.ico/icon.icns）。
- [x] CSP 已收紧（非 `null`），release 程序启动后前端成功调用后端并初始化数据。
- [x] 特性检查覆盖 v1.1–v1.3 主路径（发图 vision 分支、自然群聊、接入引导、三层权重、来源折叠、状态点）；v1.4–v1.9 由前端单测与 mock E2E 覆盖。

## 二、3.0.0 构建产物（历史基线）

- [x] `npm run release:build` 成功产出 Windows 安装包与便携包（3.0.0）。
  - Windows：NSIS `.exe` 安装包 + MSI + `portable.zip`（便携版，解压即用）。
  - macOS：`.dmg` / `.app`（未在本机构建；**2026-08-21 起已从 CI 矩阵冻结**，见 `build.yml` 文件头）。
  - Linux：`.AppImage` / `.deb`（未在本机构建；**2026-08-21 起已从 CI 矩阵冻结**，见 `build.yml` 文件头）。
- [x] 安装包体积合理；`npm run release:verify -- --artifacts` 通过（含 sha256 与时间戳校验）。
- 3.0.0 MSI：7,319,552 bytes，SHA-256 `02bf5c263327dfc45fdcbe70809976b42891d05dc5a07afe88366141a935289d`。
- 3.0.0 NSIS：4,838,585 bytes，SHA-256 `f4c654af6a444cf259a132fccd4bff4d2ec062323bf9cb8f94508027823b3fcf`。
- 3.0.0 portable：7,014,986 bytes，SHA-256 `11c2db4fdf97d63245bc593fbebd3c1e86ec4b91e9efd2e02340c58b501e0af2`；zip 内 exe、`portable.txt` 与说明文件齐全。

## 三、全新安装（installed 模式）

- [x] 在无历史应用数据、独立 WebView 用户目录下用 NSIS 安装后可启动，版本为 3.0.0（2026-08-18 release 真身已验）。
- [x] 首次启动显示隐私与费用说明，确认后第二次启动不再显示（3.0.0 全新安装已验）。
- [x] 数据目录落在系统应用数据目录，设置界面显示「已安装模式」和实际路径（3.0.0 全新安装已验）。
- [x] 自动导入当前示例角色（Peter / Joe / Quagmire / Cleveland / Brian）；通过 UI 删除其中一个后重启不复现（1.1 已验）。
- [x] 未配置任何接口时 composer 先显示「先连接一个模型，才能开口」引导，点击可打开设置；发送时也有明确提示（release 真身已验）。

## 四、聊天体验冒烟（v1.1–v1.3，至少一次桌面冒烟）

- [x] 3.2.0 起不提供表情面板或表情回应入口，消息工具栏使用线性图标。
- [x] 选择 / 粘贴 / 拖拽图片均成功进入待发送区，气泡预览与灯箱放大正常（生产便携副本已验）。
- [x] 无视觉模型角色只收到文字图片说明；真实 DeepSeek 回复明确不猜图中内容，未走 `image_url`。
- [x] 有视觉模型角色：**应用侧**确实走 `image_url` 多模态路径（2026-08-19 在 3.3.2 真身上 21 项全过，见 `scripts/verify-vision-image.cjs`，现名 `.mjs`）。CDP 连上便携隔离副本，把接口指向一个把请求原样录下来的本机端点，图片从真实 `#image-input` 进入、走真实压缩与 `save_chat_image`、真实待发送区、真实 `#send`，脚本不代劳其中任何一步：视觉模型下用户消息 `content` 是 `["text","image_url"]` 数组、正好一个 `image_url`、前缀 `data:image/png;base64,`，**且 `image_url` 里的字节与 `data/attachments` 里那张图逐字节相同**（三次不同数字各跑一遍：2130 / 2113 / 2137 字节），不注入【图片说明】，用户消息连附件一起落盘。换成 `deepseek-ai/DeepSeek-V3.2` 后待发送区当场提示「当前模型无法看图，将以文字说明代替」，`content` 退回纯字符串文字说明，整个请求里既没有 `image_url` 也没有图片 base64，系统提示补上【图片说明】。
- [ ] 视觉模型**厂商侧**能否看懂图（唯一还缺的外部条件：一个有余额、且带视觉模型的账号）。2026-08-19 实测手上的 SiliconFlow Key 免费额度已耗尽：11 个视觉模型（按 `supports_vision` 的词根表从接口列出的 64 个 chat 模型里筛出，与应用判定逐字同源）、3 个对照文本模型连同 `BAAI/bge-m3` 全部返回 HTTP 402「账户余额不足」（`code: 30001`），`/user/info` 三个余额字段都是 `"0"`。**这不等于「bge-m3 变收费了」**：SiliconFlow 是先卡账户余额、再看模型单价——余额为 0 时一切推理调用都被拒，0 元的 `BAAI/bge-m3`（`/embeddings`）、`bge-large-zh-v1.5`（`/embeddings`）、`bge-reranker-v2-m3`（`/rerank`）与免费档聊天模型 `Qwen/Qwen3-8B` 拿到的是同一个 402/30001，而 `/models` 这类非推理端点仍正常 200。判据是同一个 Key 当天上午还用同一个模型、同一个端点成功跑完 110 块 1024 维向量，模型侧什么都没变。充值或换号后闭合这一条只需一步：建一个视觉模型角色，发一张内容明确的图，确认回复真的说出了图里的内容。
- [x] Markdown 加粗/行内代码与流式增量正常，生成中输入草稿不丢。
- [x] 气泡复制按钮与成功 Toast 正常；release WebView2 验证同步本地复制路径不会卡在剪贴板权限请求。
- [x] 群聊 `@角色` 优先回应，其他成员仍可插话；显示「正在输入…」；普通发言与「继续聊」复验 4 条新角色回复均自然接话、无机械 `@`。
- [x] v1.2：无可用接口时 composer 引导条出现，且可直接打开接口设置。
- [x] v1.2：重启后回到上次会话；生成中可继续打字、上滑不被强制拉回底部，且「回到底部」按钮出现。
- [x] v1.3：角色编辑器模型芯片一点即填；人设/资料权重滑块可存可读；资料权重调高时回复下「用了什么」显示更多命中。
- [x] v1.3：单聊用户消息「编辑后重发」截断其后回复；任意消息「引用」插入输入框并进入模型上下文。
- [x] v1.3：侧栏状态点（未配置 / 无视觉 / 记忆开）显示正确。

## 五、新功能冒烟（v1.4–v1.9）

- [x] v1.4：跨会话搜索命中显示片段；发送前 2000×1600 JPEG 自动压缩为 1568×1254。
- [x] v1.4：聊天字号小/中/大切换并持久化。
- [x] v1.4：群「更安静」开启后仅被 @ 成员回应，非点名成员不插话。
- [ ] **3.5.0 改动待真身确认：防复读门槛 0.76 → 0.55**（2026-08-21 量过，见 CHANGELOG 3.5.0 段）。离线实测已覆盖 23 对短句，真身上要看的是**误拦**——门槛下调后，同一角色本轮被静默跳过的情况有没有变多：让一个群连聊 10 轮以上（成员 3 人以上、开着「智能编排」和不开各来一遍），确认没有角色莫名少发言；反向确认失控循环仍被掐断（同一角色连续两轮说几乎一样的话时，第二轮应被静默跳过而不是报错停轮）。
- [x] v1.4：消息已读/送达状态、收藏与收藏列表正常。
- [x] v1.4：多选批量删除；上滑读历史时未读角标累计、回到底部清除。
- [x] v1.5：长会话增量渲染流畅；「回到底部」浮动按钮正常；一键备份产出 zip 并能从备份列表还原（角色/群、两类会话、记忆、资料、附件齐全，Key 保留）。
- [x] v1.5：对话语言中文 / English / 跟随我切换后，角色回复语言正确（含英文人设角色如 Peter）。
- [x] v1.6：角色卡导出 JSON（含人设/权重/记忆/预算）后可再导入，重名自动改名、生成新 id；新旧格式、私有记忆过滤与 id/owner 重绑均通过。
- [x] v1.7：气泡「从此分支」、分支内继续聊、切换会话后重载分支、返回主线均可用；分支内新消息不写主线。
- [x] v1.7：从分支列表删除分支时显示确认；确认后精确删除，主线与其他分支不受影响。
- [x] v1.8：新建角色选内置模板一键预填人设、开场白、头像与权重。
- [x] v1.9：1001 条会话默认只渲染最近窗口，「加载更早」与上滑续载均可展开且锚点不跳；附件回收只删除无引用图片（单聊/群聊/分支引用均保留）。
- [x] v1.9：窗口失焦收到角色新消息可构造系统通知；Windows 原生权限已授权时不会被 WebView `Notification.permission` 误判；会话置顶、深色模式、昵称头像与草稿持久化均通过。
- [x] v1.9：旧数据回归——无 `attachments` 字段与毫秒时间戳会话正常加载；「只有开场白」的旧会话按当前语言重新渲染开场白。
- [x] v2.0：记忆面板「整理」合并相似记忆并归档超 30 天低价值记忆；归档条目灰显、可恢复/删除；注入排序偏向新近记忆。
- [ ] **3.5.0 改动待真身确认：「整理」的同义合并由模型判定**（2026-08-20 换掉判据，见 CHANGELOG 3.5.0 段）。自动化侧已覆盖真实 HTTP 路径（命令层测试打本机 mock 端点，并断言**发出去的请求体**里带着编号记忆清单与判定提示词），真身上要确认的是这三件靠代码看不出来的事：
  - 配好可用接口时，两条**换句话说的同一件事**（例：手工加「用户是程序员」与「用户的职业是程序员」）点「整理」后真的被合并成一条——这一对本地判据只给 0.444，旧版本必然合并 0 条；
  - 两条**不同的事**（「用户喜欢喝咖啡」/「用户喜欢喝茶」，本地判据 0.571，是全场次高）点「整理」后**必须都还在**——错合并是破坏性的，这一项比上一项更重要；
  - 把接口停用或断网再点「整理」，提示要出现「本次只合并了逐字重复：没能调用模型判定同义记忆」，且整理本身不报错（逐字重复仍被合并）。
- [x] v2.0 条件项：外部 embedding 接口成功重建索引（2026-08-19 在 3.3.2 真身上 22 项全过，见 `scripts/verify-embedding-reindex.cjs`，现名 `.mjs`；此前一直挂着是因为 DeepSeek 不提供 `/embeddings`，本轮换用 SiliconFlow 的 `BAAI/bge-m3`）。整条链路都在真实设置页里点：接口保存后重载让「资料向量」下拉框真的从盘上长出这一项 → 导入 74,800 字纯中文语料切出 110 块 → 选接口填模型点「应用并重建索引」→ 110 块全部写入 1024 维稠密向量、`vector_source` 标成 `接口 id:模型`、稀疏向量保留 → 切回本地后 dense 被清空。
  - 判据不是「重建了 N 块」（向量错位也会报同一个 N），而是**跨语言检索**：5 个英文查询对应埋在第 5/63/64/65/100 块的 5 根中文针，重建前本地 n-gram 路径全部 0 命中（中文语料与英文查询无字符交集），重建后 5/5 命中各自那根针，分数 0.264–0.397 均高于稠密路径阈值 0.15；切回本地又回到 0 命中，证明命中靠的确实是外部向量。针位置刻意跨过 `texts.chunks(64)` 的批次边界，分批取回的向量与块对不上号时跨批的针会立刻检索不到自己。
  - Key 只从环境变量读：接口视图层不回显，且整个数据目录里逐文件扫过没有明文 Key（只以混淆形式落在 `secrets.dat`）。
  - 这一条**当前已不可原样复跑**：同一个 Key 之后连 `BAAI/bge-m3` 也返回 402 余额不足——不是这个模型变收费了，是 SiliconFlow 在余额为 0 时拒绝一切推理调用（详见上面「四、聊天体验冒烟」里视觉那条的说明）。重跑需要一个有余额的、提供 `/embeddings` 的账号。
- [x] v2.0：外部 embedding 断网或错模型时导入/检索自动回退本地向量，已有资料不报废。
- [x] v2.0：资料库导入文本 PDF 正常切块检索；扫描件 PDF 给出「没有可提取的文本」提示。
- [x] v2.0：群设置开「智能编排」后，跑题成员本轮沉默、被 @ 成员仍最先回应；关掉后恢复全员顺序。
- [x] v3.0：记忆面板「智能提取」从当前会话提出合理记忆并带「智能提取」标签；19 条历史被摘要并由 LLM 润色，下一轮仍能正确回答早期暗号 `ORBIT-7391`。
- [x] v3.0 审查修复回归：CSP 收紧后 release 包可对话；清空会话后再聊仍有上下文；群聊多人连续气泡不串；上滑阅读时回复完成不拽回底部；分支切换会话、重载和返回主线互不污染。
- [x] 2026-08-16 自动化回归：停止在等待响应头、非 SSE 正文与 SSE 中段均快速返回；主线/分支摘要互不推进；删除角色/群完整级联；角色卡记忆新旧格式；保存失败后队列可继续。
- [x] v2.1：多会话数据下启动后侧栏预览与排序正常（最后一条消息、时间、置顶）；仅开场白的旧会话显示「打个招呼吧」，不伪装成已有会话预览。
- [x] v2.1：侧栏搜索正常命中消息内容并显示片段；清空搜索恢复列表。
- [x] v2.1：1001 条会话「加载更早」按钮与上滑到顶自动续载均正常，加载后阅读位置不跳动。

## 六、真实接口冒烟（至少一个真实 Key）

- [x] 在「AI 接口」使用已保存真实 Key，「测试连接」通过（DeepSeek，819ms；未读取或输出 Key）。
- [x] 使用真实接口复核单聊流式回复和停止（长回复保留部分内容，停止后输入状态与发送按钮恢复）。
- [x] 使用真实接口复核 ≥2 角色群聊和「继续聊」（Peter + Joe；点名优先、气泡不串、自然接话均通过）。
- [x] API Key 不出现在 `ai_providers.json`；便携迁移验证确认 Key 进入混淆的 `secrets.dat` 且不写系统凭据（1.0 已验，之后未改存储路径）。
- [x] 桌面 UI 验证长期记忆手动增删，以及 RAG Markdown 导入、检索命中和删除（1.0 已验）。

## 七、便携模式

- [x] 在 exe 同级放 `portable.txt` 后启动，数据写入 exe 同级 `data/`（1.0 已验）。
- [x] 3.0.0 便携 zip 解压后启动进入便携模式（数据落 exe 同级 `data/`、Key 走 `secrets.dat`、迁移与对话正常；本轮 release 真身自动化已验）。
- [x] 便携模式发图、附件落 `data/attachments/`（生产副本当前 3 PNG + 1 JPG，均为非空文件）。
- [x] 整个便携目录复制后可再次启动，角色数据和 `secrets.dat` 保持不变。
  - 注意：便携模式的 Key 存 `data/secrets.dat`（混淆），installed 模式存系统凭据；跨模式不自动迁移 Key，需重填。

## 八、升级与数据迁移

- [x] 从 1.1.0 覆盖升级到 3.0.0：旧角色、人设、权重、预算、会话、记忆与资料库均保留（2026-08-18 NSIS 实装已验）。
- [x] **改名为 Links 后首次发版必验**：从旧显示名版本（3.2.0「角色剧场」）覆盖升级。注意 Tauri 的 NSIS 安装识别键是 **PRODUCTNAME + MANUFACTURER，不是 identifier**——`com.character.theater` 没变并不能让新包认出旧安装。无 hook 实测确认会并存两份（两条卸载条目、两个安装目录、旧名快捷方式仍指向旧 exe），仅数据目录安全。3.3.0 新增 `src-tauri/nsis-hooks.nsh` 的 `NSIS_HOOK_PREINSTALL`：枚举旧厂商键 `Software\Character Theater` 的子键拿到旧安装位置（不写旧名字面量，文件保持纯 ASCII），静默卸载旧版并清掉残留的 `uninstall.exe`、目录、卸载条目与厂商键。四种场景各 10 项断言全过：旧版未运行升级、**旧版运行中**升级（旧卸载器静默 kill 进程，1.4s 完成不挂起）、全新安装、同版本重装；每次都只剩一条 `Links 3.3.0` 卸载条目、一个 `%LOCALAPPDATA%\Links`、一个 `Software\Links`、两个指向新 exe 的 `Links.lnk`，且 `CharacterTheater/data` 原地保留（5 个角色、升级前写入的标记文件、data version 3）。MSI 侧 `upgradeCode` 未变，本就按主版本升级识别。便携包不涉及注册表。
- [x] 旧 `deepseek_key.txt` 迁移逻辑仍可重入（1.0 已验）。
- [x] 旧会话无 `attachments` 字段时仍可正常加载。
- [x] 旧会话毫秒时间戳在加载时自动归一化为秒（无需手工迁移，见 1.9.0 修复项）。

## 九、健壮性

- [x] 自动化测试确认损坏 JSON 能从 `.backup.json` 恢复，并生成 `.corrupt-*.json`。
- [x] Rust 网络客户端测试确认连接失败返回可读错误；loopback 绕过系统代理。
- [x] 备份/恢复 zip 往返有后端单测覆盖（`backup_restore_roundtrips`），并经 release UI 验证角色、群、两类会话、记忆、资料与附件全量恢复且 Key 不被覆盖。

## 十、发布收尾

- [x] 变更写入 `CHANGELOG.md` 的 `3.0.0` 段。
- [x] 根目录与 `app/README.md`、`产品计划书.md` 与实现一致。
- [ ] 代码签名（若有受信任证书）后上传安装包与 checksum。
