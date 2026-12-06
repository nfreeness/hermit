# Claude Code 回归基线（main vs 当前分支）

这里的 `expected/` 是 **main**（基准提交见 `expected/meta.json`）跑出来的输出，输入在 `input/`。
`server/src/claude/regression-baseline.test.ts` 用当前分支的同一入口重跑输入并逐字段比较。
测试失败只有两种解释：本分支改了行为，或者基线本身过时；不允许直接手改 expected 让它变绿。

## 目录

| 路径 | 内容 |
| --- | --- |
| `input/transcript/*.jsonl` | 合成的 Claude jsonl：普通会话、压缩/目标/中断会话 |
| `input/events.json` | CLI 事件（init、informational、goal、子代理帧） |
| `input/titles.json` | 技能标题 seed 的输入 |
| `input/usage.json` | 账户与用量响应 |
| `input/costs.json` | 手写 tariff + token 用量 |
| `expected/` | 由 main 生成的全部期望输出 |
| `expected/meta.json` | 生成时的基准提交 |
| `collect.ts` | 生成脚本与测试共用的快照函数（唯一一份采集逻辑） |
| `generate.ts` | 从 main 检出重新生成 `expected/` |
| `api/server-messages.ts` | 按 main 的 `ServerMsg` 转写的代表性消息，编译期形状守卫 |

输入全部是合成数据：项目路径为 `/home/fixture/project-alpha`，会话 id 是固定假值，
没有真实用户名、token 或本机路径。`input/*.json` 经过仓库的 biome 格式化，语义不变；
不要为了“好看”改 jsonl 的字段顺序或时间戳，`size` 之类的摘要字段会随字节变化。

## 重新生成

在另一个检出（通常是 detached worktree 的 `main`）上运行，不要让 `--root` 指向当前分支：

```bash
git worktree add --detach /tmp/hermit-main-baseline <main-commit>
server/node_modules/.bin/tsx tests/fixtures/claude-main/generate.ts --root /tmp/hermit-main-baseline
```

脚本会：

- 读取该检出的 `git rev-parse HEAD`；与当前 worktree 同提交时直接拒绝，避免拿被测代码生成基线；
- 用 `git merge-base --is-ancestor <HEAD> main` 校验提交在 main 历史内；只换一个检出
  （例如 detached 的 v2）不算基线，直接拒绝；
- 用 `git status --porcelain` 校验检出是干净的，有未提交改动就拒绝，避免基线混入本地修改；
- 在该检出的 `node_modules/@hermit/protocol` 建相对链接，让解析器加载**它自己的** protocol；
- 用 `collect.ts` 里的同一套入口生成 `expected/`，并写 `meta.json`；
- 用本仓库的 biome 格式化 `expected/`（需要有 `node_modules`），保证重新生成后 `pnpm check` 不报格式问题。

三条守卫的自我检查（会临时建一个不在 main 历史内的 detached worktree，跑完即删）：

```bash
server/node_modules/.bin/tsx tests/fixtures/claude-main/guard-check.ts
# guard-check: detached non-main checkout rejected
```

重复运行结果逐字节一致；`meta.json` 之外没有时间戳。基准升级（比如 v2 合并后）时，
先确认差异属于已列出的正向改进，再在新基准上重跑本命令，并在结果文件里记下提交号。

## 未覆盖

`expected/` 只包含纯函数的可离线断言表面。会话操作、权限模式、计划模式、输入翻译、
扩展页与 UI 级行为仍靠双实例人工对照，见 `tmp/claude-regression.md`。
