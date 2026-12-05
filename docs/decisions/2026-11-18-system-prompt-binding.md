# 系统提示词按会话固化

Status: accepted (2026-11-18)
这不是现状依据；当前行为见 [ARCHITECTURE.md §5](../ARCHITECTURE.md#5-运行模型) 与 [OPERATIONS.md](../OPERATIONS.md#会话提示词绑定损坏)。

## 问题

用户可在设置里维护系统提示词，但同一会话后续每轮、队列释放、`/clear`、fork、侧边提问都要使用同一段文本。若每轮重新解析库条目，编辑或删除条目会改变已有会话的字节，破坏 CLI 的缓存前缀；若把提示词写进 jsonl，又会改用户数据。

## 决定

- 会话创建时把解析结果固化为 binding：`prompt-bindings/<sessionId>.json`；custom/append 正文按 SHA-256 存 `prompt-blobs/<hash>.txt`。
- 已有会话只走「调用方 binding → 会话 binding → absent」，不回落新会话默认；只有 draft 使用 `config.json` 的 `defaultSystemPromptIds`。
- 默认仍是 `claude_code` preset，由 CLI 按模型渲染，Hermit 不维护副本；`none` 表示不传 `systemPrompt`。
- 内置项与默认按会话后端区分：Claude 是 `claude_code` / `none`，Codex 是 `runtime_default`（不覆盖运行时自带指令），不把 Claude 的 preset 安到 Codex 上。binding 记录解析时的真实后端；早期写成 `backend: 'claude-code'` 的绑定仍可安全读取。
- fork 前先校验源 binding 的 blob 可解析；损坏的 binding 可通过 `DELETE /api/sessions/:id/system-prompt-binding` 清除。

## 考虑过的方案

- **每轮从库重新渲染**：实现简单，但编辑库会改变历史会话、破坏缓存前缀。
- **把提示词写进 jsonl**：跨端一致，但违反 `~/.claude/projects` 只读约定，且改变 CLI 自己的会话格式。
- **旧会话回落到新默认**：升级后的旧会话会悄悄换提示词，行为不可预测。

## 代价

- 需要维护 binding/blob 的校验、回收与损坏处理；删除会话时按引用回收 blob，读取失败时宁可留下无引用文件。
- 清除 Hermit binding 不会改写已经记录在 transcript 里的首轮提示词。

## 验证

- 创建会话后编辑或删除库条目，确认该会话后续字节不变。
- fork 前破坏 blob，确认在创建分叉前失败。
- 损坏 binding 时发送报错，清除后恢复；其他会话不受影响。
