# Changelog

## Unreleased

- 默认示例角色改为 Peter Griffin、Joe Swanson、Glenn Quagmire、Cleveland Brown、Brian Griffin。
- 移除赵铁嘴、小满的内置导入；升级到新示例种子时会清理这两个旧示例。

## 1.0.0 - 2026-07-16

- 支持多个 OpenAI-compatible AI 接口，以及每角色独立模型和温度。
- 支持流式单聊、群聊轮次编排、取消、重新生成、导出与本地历史。
- 加入长期记忆、本地 RAG、上下文预算、摘要和人格评测夹具。
- API Key 改用系统凭据管理器，便携模式使用本地混淆存储。
- 加入原子写入、备份恢复、版本化迁移和安装/便携数据目录。
- 默认示例改为原创角色，Peter Griffin 仅保留为测试夹具。
- 修复用户在请求监听注册期间立即点击停止时，取消信号可能丢失的竞态。
