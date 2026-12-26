# 会话悬停卡的回复预览

Status: accepted (2026-12-26)
这不是现状依据；当前行为见 [USAGE.md § 2. 会话](../USAGE.md#2-会话) 与 [DESKTOP-REMOTE.md](../DESKTOP-REMOTE.md)。

## 问题

会话悬停卡此前只显示标题、项目名、相对时间与状态，知道一个会话「在运行」或「已结束」，却看不到它最后说了什么或正在回复什么。手机列表的第二行已经使用服务端 `SessionSummary.preview` 与 `SessionActivity`，桌面卡片缺的是把这同一份现成数据放进卡片正文，同时不新增每行订阅或 token 级广播。

## 决定

- **正文最多两行纯文字**：卡片头部是单行标题（过长省略）与右侧相对时间，标题下最多两行正文（`-webkit-line-clamp: 2`，空白折叠为单行）；正文下是分隔线、项目名（不含路径）与状态行。没有可显示文本时省略正文和分隔线。运行图标与状态点只在最后一行状态区，正文不放转圈或等待图标。
- **已结束用 `SessionSummary.preview`**：取服务端下发的当前分支最新一条用户或助手文本，截到 200 字，客户端折叠空白，卡片的 2 行截断只展示开头。
- **运行中优先用 `SessionActivity`**：`kind: 'reply'` 直接显示回复文本；没有回复文本时，`thinking` / `tool` / 等待模型的 `waiting` 用现有 `activityLabel` 显示纯文字步骤。`waiting` 的 `background` / `user` / `resume` 回落到 `preview`，避免与状态行重复；没有可显示的工具标签时也回落 `preview`。数据来自客户端会话实体已有的 `session.activity`，服务端约 1.2 秒节流推送，不新增订阅或协议字段。
- **卡片宽度 288px**：从 244px 放宽给正文与标题行更多空间；手机列表仍保持一行预览，不挂悬停卡。
- **复用现有基础控件**：`HoverCard` 定位、动效、键盘与分组逻辑不变；正文派生集中在 `sessionCard.ts` 的纯函数 `sessionCardBody`，由 `SessionHoverCard` 渲染。

## 考虑过的方案

- **服务端新增仅取助手回复的预览字段**：`SessionSummary.preview` 是用户/助手最新消息，若用户发完就中断会显示用户提问而不是助手回复。解析层已有仅助手预览，但把它加入所有会话摘要需要扩协议与读模型；当前先复用 `preview`，只要求严格助手回复时再补字段，否决先扩协议。
- **为本地 stream 订阅 run items 做 token 级正文**：可以更平滑、显示完整文本，但会为悬停卡增加按行的流式订阅和 token 级重渲染；服务端 `activity` 的约 1.2 秒节流对预览足够，否决。
- **正文里保留转圈 / 工具图标区分步骤**：状态行已经有运行状态下点与后台任务文案，正文只留纯文字更克制，否决双份图标。
- **卡片宽度与项目卡统一 244px**：两行正文在 244px 下可读性偏紧，会话卡放宽到 288px，项目卡保持原宽度，接受两者略不一致。

## 代价

- 已结束但最后一条是用户消息（中断、等待回复）时，预览显示用户提问；需要严格「最后助手回复」时仍要服务端补字段。
- 运行中的回复文本按服务端活动的 1.2 秒节流与前 240 字更新，不是逐 token 实时，长回复的可见前两行可能在回复超过截断后保持不动。
- 卡片加宽后靠近侧栏右缘时更容易触发向左翻转或视口内平移，沿用现有定位规则。

## 验证

- 单测：`tests/unit/session-list-running.test.ts` 覆盖 `sessionCardBody` 的回复优先、工具/思考/等待模型标签、后台与用户等待回落、无标签工具回落、空白折叠与空文本；`tests/unit/session-list-running.test.ts` 与 `tests/unit/hover-card.test.ts` 14 项通过。
- 沙箱 e2e：`pnpm exec playwright test tests/e2e/session-hover-card.spec.ts` 2 项通过，覆盖卡片 288px 宽度、预览正文、注入 `session_activity` 后实时切换回复/工具纯文字且无 SVG 图标、深色/英文/键盘与手机布局不回归。
- 全量：`pnpm verify` 通过（web 单测 1510 项、server 测试 2841 项通过 / 1 项跳过，web 构建与 release 检查通过）。
