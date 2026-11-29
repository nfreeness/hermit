# 会话视图以 CLI resume 为对照，允许一处有意偏离

Status: accepted (2026-11-18)
这不是现状依据；当前行为见 [CONVERSATION-INTEGRITY.md](../CONVERSATION-INTEGRITY.md)。

## 问题

Hermit 和 Claude Code 读同一份 jsonl，但 CLI 的解析规则没有公开接口。若照文件行序或最后一行猜「当前对话」，会在 rewind、compaction、分支和元数据行上解出不同的叶子；若直接把 CLI 当成黑盒，又无法覆盖 Hermit 需要显示的历史。

## 决定

视图解析（`resolveView`）以用户实际会 resume 的 CLI 版本为对照，覆盖 checkpoint、rewind、compaction、sidechain 与分支。唯一的偏离是 D1：当 checkpoint 指向元数据行时，Hermit 恢复它最深的 user/assistant 后代，避免把最后一条回复藏掉。分支身份用 tip，不持久钉选分支。

## 考虑过的方案

- **按文件最后一行或最大时间戳取叶子**：真实会话里存在 assistant 行早于父行、元数据行在末尾的情况，会解错。
- **复用 CLI 解析器**：没有可调用的接口，且会把 Hermit 绑到未公开实现。
- **持久钉选分支**：需要新的持久状态与跨端协议；当前分支只读展示，没有这个需求。

## 代价

- 需要 CLI 对照夹具，SDK 升级时重跑；不能承诺与所有 CLI 版本逐字节一致。
- 显示链需要单独拼接 preserved/rewind；分叉点以 `history` 而不是 `chain` 为判据。
- 分支切换、集中写入闸门与跨实例租约仍未实现，已在文档的「已知缺口」中列出。

## 验证

- 用 pty 跑 `claude --resume <id>` 的首屏与 Hermit 选中链对照；D1 按「Hermit 多且正确」断言。
- 属性测试：选中链终止于叶子，父链完整，追加只延长不切换。
- 真实会话夹具覆盖普通链、压缩、rewind 与重命名。
