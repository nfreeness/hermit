# 文档索引

README 只放介绍、功能、快速开始和架构摘要；实现细节与规范放在 `docs/`。

## 读者入口

| 我想…… | 看 |
| --- | --- |
| 第一次贡献，想知道怎么跑、怎么提交 | [CONTRIBUTING](../CONTRIBUTING.md) |
| 了解项目是什么、怎么跑起来 | [README](../README.md) |
| 改代码前理解模块与数据流 | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 确认鉴权、终端和文件访问边界 | [SECURITY.md](SECURITY.md) |
| 报告安全漏洞 | [SECURITY](../SECURITY.md) |
| 知道某个按钮/快捷键在哪 | [USAGE.md](USAGE.md) |
| 用手机或外网访问 | [REMOTE-ACCESS.md](REMOTE-ACCESS.md) |
| 改 iOS/Android 原生壳（桥、配对、系统栏） | [MOBILE-APP.md](MOBILE-APP.md) |
| 部署、配置、找数据文件、发版、排错 | [OPERATIONS.md](OPERATIONS.md) |
| 给新功能补日志、新增或修改日志事件、查格式与脱敏边界 | [OPERATIONS.md](OPERATIONS.md#日志) |
| 跑测试、调试、提交前检查 | [DEVELOPMENT.md](DEVELOPMENT.md) |
| 看性能观察、泄漏门禁、账本与预算 | [PERF.md](PERF.md) |
| 验证改动、留验收证据 | [VERIFY.md](VERIFY.md) |
| 改样式或主题 | [CSS-ARCHITECTURE.md](CSS-ARCHITECTURE.md) |
| 改用户文案、统一术语、做多语言前的用语检查 | [COPY.md](COPY.md) |
| 看桌面壳、缓存、分页、后台任务 | [DESKTOP-REMOTE.md](DESKTOP-REMOTE.md) |
| 看桌面自动更新、发布资产与清单 | [DESKTOP-UPDATE.md](DESKTOP-UPDATE.md) |
| 看设备令牌与配对码设计 | [DEVICE-TOKENS.md](DEVICE-TOKENS.md) |
| 看会话视图解析与计划折叠 | [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md) |
| 改核心路径前确认各模块必须成立的核心体验不变量与守卫 | [EXPERIENCE.md](EXPERIENCE.md) |
| 改费用统计、接入新的用量来源 | [COSTS.md](COSTS.md) |
| 做高风险改动前的审查 | [REVIEW.md](REVIEW.md) |
| 确认某能力与 CLI 的对应关系或差异 | [CLI-PARITY.md](CLI-PARITY.md) |
| 查运行、连接、终端、设备的隐式状态与不变量 | [STATE-MACHINES.md](STATE-MACHINES.md) |
| 改多 harness 相关代码后逐项回归 | [REGRESSION.md](REGRESSION.md) |
| 查某个决定当时为什么这么定 | [decisions/](decisions/README.md) |

## 分层

- **`AGENTS.md`**：长期不变量、命令、工作流；能从代码读出来的不写。改哪里先读什么由本文件的读者入口负责。
- **`CONTRIBUTING.md`**：面向外部贡献者的入口，引用 `AGENTS.md` 与 `docs/`，不重复实现细节。
- **`SECURITY.md`**（根目录）：漏洞报告渠道；安全模型与边界仍在 `docs/SECURITY.md`。
- **`docs/`**：当前实现与规范。只写「现在是什么、边界在哪、已知缺口」；不写开发过程、进度标记、已完成计划。
- **`docs/decisions/`**：已决事项的「为什么」。带日期、状态和替代方案；不是现状依据。
- **本地个人说明**（`CLAUDE.local.md` 等，不入库）：只放个人偏好与本机操作，不复述项目规则；冲突时以 `AGENTS.md` 与 `docs/` 为准。
- **`tmp/`**：计划、调研、审查记录、复盘教训、验收证据（已 `.gitignore`，默认不读）。
- **`CHANGELOG.md`**：版本对外变化。
- **Issue / PR**：未完成项与实现过程记录。

## 读取规则

- 默认只读与本次改动相关的文档，不整目录通读。
- 只有需要知道「为什么」时才读 `decisions/`；它不能用来判断当前行为。
- `tmp/` 不作为判断依据。
- 文档与代码或测试冲突时，以代码和测试为准，并在同一次改动里修正文档。

## 写作规则

- 只写现在是什么、边界在哪、已知缺口；不写进度、计划口吻或「我们认为」。
- 不从代码、类型或检查里抄一遍逻辑；只留读不出来的约束、原因和取舍。
- 先结论后边界：首段直接说清主题和适用范围，不用「概述」「背景」。
- 新内容整合进已有文档的对应章节，不在文末追加补丁段；能用一个小节说清就不开新文件。
- 教训先留在 `tmp/` 的复盘或审查记录，不整段搬进常驻文档；升格规则或检查的条件见 [`AGENTS.md`](../AGENTS.md#文档)。

## 维护规则

- **一条事实只有一个家**：当前行为写 `docs/` 正文；决定理由写 `decisions/`；过程写 `tmp/`、issue 或 PR；版本变化写 `CHANGELOG.md`。
- 改代码导致文档失真时，同一次提交里一起改；移动内容时修复链接。相对链接与标题锚点由 `pnpm check:docs` 检查。
- 新文档先判断归属：核心体验不变量放 `EXPERIENCE.md`（具体机制仍归对应专题，不重复推导）；面向使用者的操作放 `USAGE.md` / `REMOTE-ACCESS.md` / `OPERATIONS.md`；实现细节放 `ARCHITECTURE.md` 或对应专题；规范放 `CSS-ARCHITECTURE.md` / `SECURITY.md` / `COPY.md`；审查规则放 `REVIEW.md`；CLI 能力对照放 `CLI-PARITY.md`。
- 单篇超过约 300 行再考虑拆专题，避免为了目录而目录。
- 不建全仓 `INDEX.md`；上面的读者入口只做路由，不逐文件登记。目录本身就是索引。
- 删除优先于追认：过时的规则、已完成的状态、被取代的方案直接删掉；需要留证据的放 `tmp/` 或决策记录。
- 文档不维护计数、版本号、文件清单这类会漂移的派生数据；指向唯一事实源。
- 例外文档（历史、观察记录、验收证据）第一段写 `Status: historical — not current behavior`，并链接当前 owner。
