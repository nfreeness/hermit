---
name: verify
description: 在真实运行的 Hermit 上验证改动并留下证据。用于改动完成后的 UI/交互、server、桌面壳、移动壳验收：启动 dev、走真实流程、截图、检查 console 与 API。Use after a change affects behavior, layout, or a native shell and needs verification.
---

执行前先读仓库根目录的 [docs/VERIFY.md](../../../docs/VERIFY.md)，按其中的通用规则、改动面清单和报告格式操作；验证步骤与验收标准以它为准，不要在这里另写一套。

本文只补充 agent 的执行纪律：

- 浏览器验证用一个脚本跑完整条流程：先用一次 `evaluate` 摸清 DOM 与选择器（选择器从组件源码确认，不靠猜），再连续做多个交互与断言，只截最终状态和异常状态的图；窄/宽、浅/深等状态在同一个脚本里切换。不要一步一个脚本，每次往返都要等模型。
- 同一检查连续三轮修不过就停，报告失败输出和已排除的假设；不要改测试、跳过、sleep 或重试让它变绿。
