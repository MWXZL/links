# 仓库导读（给协作者 / Agent）

## 权威文档

| 文件 | 职责 |
|---|---|
| `产品计划书.md` | 唯一产品/版本路线图 |
| `README.md` | 启动方式与目录说明（入口） |
| `AGENTS.md` | 本文件：代码落点与约束 |
| `app/README.md` | 工程命令简版 |
| `app/CHANGELOG.md` | 版本变更 |
| `app/RELEASE.md` | 发布检查清单 |

## 目录心智模型

```text
仓库根/
├── README.md / 产品计划书.md / AGENTS.md / 启动角色剧场.bat
└── app/                         # 唯一工程
    ├── src/                     # 前端
    │   ├── main.ts              # UI 编排入口（按区块注释分区）
    │   ├── domain.ts            # 纯函数（可单测）
    │   ├── domain.test.ts
    │   ├── api.ts / types.ts
    │   ├── styles.css
    │   └── ui/
    │       └── dom.ts           # 共用 DOM 小工具
    ├── src-tauri/src/           # Rust 后端
    │   ├── lib.rs               # 命令入口
    │   ├── ai.rs / intelligence.rs / storage.rs / ...
    ├── characters/ evaluation/ scripts/
    └── CHANGELOG.md RELEASE.md
```

## 体验硬约束（v1.2+）

- 聊天像 IM，不像导演台
- 规则在群/角色设置里定；输入区只保留说话、表情、图、@、发送/停止
- 不要加发送前「将有 N 人回应」或模式快捷条

## 不要提交

- `node_modules/`、`dist/`、`src-tauri/target/`
- 本地 `*-out.txt` / `*.pid` / `_*.cjs` / `*.bak`
