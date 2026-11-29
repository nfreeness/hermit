# 斜杠面板列哪些命令

Status: accepted (2026-11-28)

## 决定

输入框 `/` 面板列出**全部技能**，加上**人工挑选的内置命令**。技能（用户、项目、插件）一条不筛；内置命令按黑名单隐藏，名单在 `web/src/utils/slashCommands.ts`。

隐藏分两类：

- **GUI 已有直接控件**：`clear`（新建会话 / Cmd+N）、`model`、`effort`、`fast`、`goal`、`context`、`usage`、`rename`、`autocompact`、`config`、`mcp`、`reload-plugins`、`reload-skills`、`agents`、`list-agents`。
- **只对终端或内部有意义**：`color`、`focus`、`output-style`、`debug`、`doctor`、`heapdump`、`recap`、`team-onboarding`、`auto-mode-setup`、`design*`、`__remote-workflow`、`workflow-launch-exec`。

保留的内置命令是 GUI 里没有等价入口、发出去对当前会话有用的那些：`compact`、`code-review`、`simplify`、`security-review`、`init`、`loop`、`batch`、`fewer-permission-prompts`、`run-skill-generator`、`insights`，以及内置技能 `deep-research`、`dataviz`、`update-config`、`claude-api`、`workflow-authoring`、`run`。

## 理由

- 面板要回答「现在能做什么」，不是镜像 CLI。`/clear` 在终端里省掉 Ctrl+C 重启，在 GUI 里 Cmd+N 已经是这件事；列出来就是第二套入口，还容易让人以为两者语义不同。
- SDK 只给 `builtin` 标记，不区分命令与内置技能，也没有「仅终端」字段，所以内置命令只能靠名单。名单只影响内置项：未知的新内置命令默认显示，宁可多一个入口，也不静默吞掉 CLI 新能力。
- 曾考虑全量显示、只靠搜索收窄。真实数据 67 条里 31 条属于上面两类，默认铺满一屏无效项，搜索也要先知道名字才能避开。

## 代价

新 CLI 版本若把某个内置命令改成终端专用，需要手动补进名单；技能不在此列，不受影响。
