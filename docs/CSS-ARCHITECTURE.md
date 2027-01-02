# CSS 架构

这份文档约束 Hermit 的样式层。新增组件、改主题、做客户端移植之前先读这里。

## 0. 先查这里

| 要做的事 | 落点 |
| --- | --- |
| 按钮 | `components/ui/Button.tsx` + `styles/controls.css` 的 `.btn` |
| 输入框 / 文本域 | `components/ui/Input.tsx`、`Textarea.tsx` + 共享描边契约 |
| 单选组 / 分段标签 | `components/ui/SegmentedTabs.tsx` |
| 开关 | `components/ui/Switch.tsx`（控件本体）；设置里用 `components/settings/SettingSwitch.tsx`（整行就是开关） |
| 加载占位 | `components/ui/Skeleton.tsx` + `styles/controls.css` 的 `.hm-skeleton` |
| 下拉选择 | `components/ui/Select.tsx` + `styles/menus.css` |
| 弹窗 | `components/ui/Dialog.tsx`；确认框用 `ConfirmDialog` |
| 底部动作面板 | `components/ui/Sheet.tsx` |
| 提示 | `components/ui/Toast.tsx`；阻塞判断用 `Dialog` |
| 浮层定位 | `components/ui/PopoverLayer.tsx` + `styles/menus.css` |
| 滚动容器 | `components/ui/ScrollArea.tsx` |
| 进程行 | `components/process/ProcessRow.tsx` + `styles/process.css` |
| 颜色 / 主题 | `web/tokens/*.json` → `pnpm -C web tokens` |
| 形状 / 字号 / 间距 / 阴影 | `styles/tokens.css` |
| 边框 / 分割线宽度 | `styles/tokens.css` 的 `--line-width`；中性实线用它，虚线、状态色与焦点环保留 1px |
| 页面布局 | 只组合，不定义控件外观 |

找不到对应项时，先补基础控件，再在页面使用；不要先写一次性样式。

信息结构先于控件：做界面前先回答第一眼的主操作是什么；信息按用户要做的决定组织，不按数据表或项目树堆；主操作常驻，不只在 hover 或底部提示里出现。结构自己说明用途；要靠副标题、图例或额外说明才讲得清，先改结构。文案规则见 [COPY.md](COPY.md)。

## 1. 层叠模型

`web/src/styles/index.css` 是唯一入口，`main.tsx` 只 import 它。层序按首次出现声明，**不得调整**：

| 层 | 内容 | 说明 |
|---|---|---|
| `vendor` | `@xterm/xterm/css/xterm.css` | 第三方样式最低 |
| `tokens` | `styles/tokens.css`、生成的 `tokens.*.css` | 设计 token，永远压过组件规则 |
| `components` | `styles/*.css` | 现行组件样式 |
| `overrides` | 预留 | 主题/用户皮肤 |

`index.css` 里 `tokens` 层的导入顺序是：基础浅/深色 → 结构 token（`tokens.css`）→
家族文件。家族**只换颜色**；形状、字号、间距与阴影全部在 `tokens.css` 里由所有家族共享。
家族文件排在结构 token 之后，只是为了在 `:root` 色板上覆盖颜色。

规则：

- **所有 CSS 必须通过 `index.css` 分层导入。** 未分层的样式优先级高于任何 `@layer`，会静默击穿所有层序。
- 新增样式一律写进 `styles/` 下的组件文件，按表面拆分；基础 reset 在 `styles/reset.css`，只放全局元素默认值。
- 不在组件文件里使用 `!important`。

### 叠放层级（z-index）

跨容器竞争的浮层只消费 `tokens.css` 里的 `--z-*`，不写裸数字：

| Token | 值 | 用途 |
|---|---|---|
| `--z-preview` | 76 | 文件预览 |
| `--z-lightbox` | 77 | 图片灯箱 |
| `--z-hover-card` | 99 | 悬停卡（低于菜单与 tooltip） |
| `--z-menu` | 100 | 菜单、下拉、手机动作面板 |
| `--z-tooltip` | 110 | tooltip |
| `--z-toast` | 120 | toast |
| `--z-overlay` | 130 | 拖拽遮罩 |

最大化面板（75）、对话框（90）、设置页（95）留在各自组件里，位于预览层之下；页面内部的局部堆叠（0–70）也留在组件文件。规则：**portal 到 `body` 的浮层全部高于全屏层**——预览、对话框、菜单里的控件都会挂 tooltip，否则提示会被所在容器埋掉。

## 2. Token 三层

```
primitive   --gray-0 … --gray-12 / --blue-* / --orange-*   （每个主题自带 palette）
semantic    --surface / --text-primary / --accent / --border / --success …
component   --composer-bg / --sidebar-item-active …         （尽量少）
```

- 组件只消费 semantic（必要时 component），**不直接消费 primitive**。
- 命名表达语义，不表达外观：`--surface-hover` 可以，`--gray-100` 只允许出现在 primitive 层。
- 状态层用组合表达，不新增颜色：hover / pressed 用 `color-mix()` 或 `--overlay-*` 双态 token。
- 颜色值用实色（hex / `oklch()`），不要用 `rgba(0,0,0,α)` 表达文字墨色——换主题时无法还原主题自己的 ink。

### 颜色 token 的生成

颜色 token 的单一事实源是 DTCG：

- `web/tokens/color.light.json` / `color.dark.json`：基础色板（无 family 属性时的 fallback）
- `web/tokens/family.<id>.light.json` / `family.<id>.dark.json`：家族覆盖；内置
  `graphite`、`clay` 与 29 套预设家族，预设只映射语义角色，不复制其样式或资源
- 只有一个模式的预设：完整色板写在 `family.<id>.light.json`，`family.<id>.dark.json`
  为空对象 `{}`，浅深两种模式共用同一色板；`term-ansi-*`、`chart-*` 也属于家族角色表，
  随该色板一起输出

`web/tokens/build.mjs`（Style Dictionary）生成：

| 输入 | 输出 |
|---|---|
| `color.light.json` | `styles/tokens.light.css` → `:root` |
| `color.dark.json` | `styles/tokens.dark.css` → `:root[data-theme='dark']` |
| `color.light.json` + `family.<id>.light.json` | `styles/tokens.<id>.css` → `:root[data-theme-family='<id>']` |
| 全部四个 | `styles/tokens.<id>.dark.css` → `:root[data-theme-family='<id>'][data-theme='dark']` |

家族文件是**完整覆盖**：构建时先合并基础浅/深色，再叠加家族浅/深色，所以
家族之间不会互相漏色。家族列表由 `tokens/family.*.light.json` 派生（每个
`.light.json` 必须有同名 `.dark.json`），无需在构建脚本里登记。家族选择器
特异度 0,3,0，压过基础深色 0,2,0。

家族 CSS 不进入口样式表：`index.css` 只静态引入基础色板与结构 token；
`web/src/theme/familyCss.ts` 用 `import.meta.glob` 按需动态导入
`tokens.<id>.css` / `tokens.<id>.dark.css`，每个文件自带 `@layer tokens` 包装以
留在同一层。`main.tsx` 在第一帧渲染前等待当前 family 的 CSS，加载失败时继续用基础色板渲染；
`applyAppearance` 切换 family 时异步加载，加载完成后按计算后的 `--surface` 更新 theme-color、
`data-theme-tone` 与 `color-scheme`，并再次派发 `hermit:appearance`，让移动端状态栏、终端与
桌面标题栏等读取计算样式的消费方在家族规则就位后重读。
`web/index.html` 的预水合脚本内嵌全部家族的浅/深 `surface` 表（兼作白名单），
单元测试会对照 token 文件校验这张表与 `THEME_FAMILIES`。

每套家族还定义 5 个设置页预览 token：`preview-light-bg`、`preview-dark-bg`、
`preview-accent`、`preview-ink-light`、`preview-ink-dark`。设置页的 `Aa` 主题预览
消费当前家族的值，主题风格本身用下拉选择（`SettingPicker`），明暗三档用分段控件
（`SegmentedTabs`，带日/月/电脑图标）。`build.mjs` 同时
由这些 token 生成静态的 `styles/theme-previews.css`（按 `data-family` 与 light/dark
给出 `--theme-preview-bg/ink/accent`），下拉选项与触发器里的 `Aa` 小预览不依赖
该家族的懒加载 CSS 是否已加载。

品牌字标跟随主题的配对正文色：主侧栏 `.brand` 用 `text-primary`，不用 accent。
`brand-fg` 已移除；dev 标识统一用 `dev-accent`（基础色板固定 `#d97a45`，家族文件
不覆盖），只在开发环境替换侧栏底部升级按钮位置显示 `DEV`，字标本身与正式版一致。
Logo 明暗色版按实际表面明度（`data-theme-tone`）切换，不按 `data-theme` 模式：
`index.html` 预水合按 `surface` 表计算，`applyAppearance` 在家族 CSS 加载后按计算后的
`--surface` 更新；同一基调也驱动 `color-scheme` 与移动端状态栏图标；只有深色或只有浅色色板的
家族因此也能得到与背景一致的 Logo、原生控件和状态栏。
`Graphite` / `Clay` 与预设名一样是英文专名，不进入 i18n 文案。

独立 HTML 导出只内嵌基础色板与所选家族的规则（`EXPORT_BASE_TOKEN_CSS` +
`EXPORT_FAMILY_TOKEN_CSS[id]`），不把全部家族写进每个导出文件。

`styles/tokens.css` 只保留 shape / type / motion / layout，不得出现颜色值；唯一的例外是
`--shadow-*`，它们按 light/dark 定义，但不随家族变化。它同时给出**组件形状与阅读区排版的
唯一一套值**（菜单 `--menu-*`、弹窗 `--dialog-*`、Toast `--toast-*`、输入 `--field-radius`、
气泡 `--bubble-*`、Markdown `--md-*` 等）。改颜色改 JSON，然后运行：

```sh
pnpm -C web tokens
```

阅读区（`.markdown`）的排版是**跨家族共用的一套**，数值沿用改版时的设计基线：
正文 14.5px / 1.68，标题 h1 20 / h2 17 / h3 15.5 / h4 14.5（行高 1.35，上 18 下 8），
强调查 `strong` 700、列表 marker 用 `--text-secondary` 400、引用是 3px 实心竖条
（`border-left`，15% 墨）、行内代码 12.6px、表格 13px 仅保留横线（行分隔）且表头 `--bg-subtle`。
全部由 `--md-*` 表达；换家族只换颜色，不换字号字重与量表。
**新增家族不要覆盖这些 token**，需要改排版就改 `tokens.css`，让所有主题一起变。

对话正文里的代码块与表格在 hover / 键盘聚焦时，右上角显示复制按钮：代码复制纯文本，
表格复制 TSV（可直接粘进电子表格）。按钮只在对话中开启（`Markdown copyBlocks`），
静态导出与只读预览保持无控件。

### 形状角色

圆角只有四个角色，定义在 `tokens.css`，组件只引用角色，不写具体值：

| 角色 | 值 | 用途 |
|---|---|---|
| `--radius-control` | 8px | 所有可点击的矩形控件：按钮、输入框、下拉触发器、菜单项、侧栏条目、设置导航 |
| `--radius-surface` | 12px | 容器与浮层：弹窗、菜单面板、Toast、卡片 |
| `--radius-pill` | 9999px | 文字 chip、开关轨道、徽标 |
| `--radius-circle` | 50% | 只放图标的方形按钮、状态点、头像 |

组件 token（`--field-radius`、`--menu-item-radius`、`--sidebar-row-radius` 等）都别名到
角色，改角色即可全局生效。胶囊和圆形是**显式选项**，不是默认值；输入区里的 chip、
项目选择、发送按钮是唯一允许长期使用 pill/circle 的控件组。

`web/src/styles/controls.css` 的共享原语给原生 `button/input/select/textarea` 加了一条零特异性的兜底
（`:where(...)`），新控件即使忘了引用原语也会落到 `--radius-control`。真正防回归的是
`web/scripts/check-shape.mjs`：

- 组件文件出现裸 px / `50%` / `999px` 圆角 → 构建失败；
- 除 `tokens.css` 外出现 `--radius-full` → 构建失败；
- 图表、key cap、外观预览等装饰性几何在脚本里逐条 allowlist。

`pnpm -C web build` 会自动运行它，也可以单独跑 `pnpm -C web check:shape`。

### 发丝线宽度

`tokens.css` 的 `--line-width` 是所有中性实线边框与填充式分割线的唯一宽度：
1x 屏为 1px，2x 及以上为 0.5px。组件写 `var(--line-width) solid var(--border-*)`，不写 `1px`。

- 用填充盒画的分割线（菜单分隔、面板接缝、Markdown `hr`、竖向轨道）尺寸也用
  `--line-width`。
- 虚线示能、状态色边框（`danger` / `warning` / `accent` 混色）与 spinner 圆环保持 1px。
- 焦点环沿用既有的 `outline` 宽度（1px 或 2px），不跟这条线。

`--hairline` 是 pane 边界专用颜色，等于 `--border-default`；手机列表再从它派生
`--mobile-separator`。换主题只换颜色，线宽由 `--line-width` 统一决定。

只有 token 表达不了的结构差异才在组件文件里写 `[data-theme-family=…]` 分支；
当前已无此类分支。

不要手改 `tokens.light.css` / `tokens.dark.css`。dark 文件只写覆盖项，未覆盖的 token 自动回落到 light。

## 3. 主题模型

主题 = **family × mode**：

- family：内置 `graphite`、`clay` 与 29 套预设（清单以 `packages/protocol` 的
  `THEME_FAMILIES` 为准）；新增家族见本节末尾
- mode：`light`、`dark`、`system`（system 解析为 light/dark）

DOM 约定：

```html
<html data-theme-family="graphite" data-theme="dark">
```

CSS 约定：

```css
:root { /* 基础 light */ }
:root[data-theme='dark'] { /* 基础 dark */ }
:root[data-theme-family='graphite'] { /* family light 覆盖 */ }
:root[data-theme-family='graphite'][data-theme='dark'] { /* family dark 覆盖 */ }
```

基础色板直接画在 `:root` 上，保证任何设备在属性写入前就有完整色板；它不对应
可选家族，只作为 family 属性缺失时的 fallback。新增家族需要加一对
`family.<id>.light.json` / `family.<id>.dark.json`（含 5 个预览 token）、把 id
加入 `THEME_FAMILIES`，并运行 `pnpm -C web tokens`；单元测试会校验 token 文件与
协议清单一致。
新增颜色 token 时先给基础色板补值；家族默认继承基础色板，只有确实需要家族差异时
才在 `family.<id>.*.json` 里覆盖（例如终端表面与墨色）。`color.light.json` 是完整集合，
深色文件只写差异。

主题定义只写 **override**，缺省值回落到基础色板。`data-theme-family` 由
`applyAppearance` 和 `index.html` 的预水合脚本共同写入，默认 `graphite`。

家族的覆盖范围**只有颜色**。`family.<id>.*.json` 只能声明色板里已有的颜色 token，
外加 `hairline` / `bubble-bg` / `md-code-bg` / `md-pre-bg` 四个颜色别名。`build.mjs` 的
`assertColorOnly` 会拒绝任何形状、字号、间距、布局或阴影 token，避免同一个控件在另一套
主题下换一副样子。字号、字重、行高、标题层级间距、代码与表格排版、组件形状和阴影都在
`tokens.css` 里对所有家族生效。

`web/src/styles` 下的组件文件不使用 `[data-theme-family='…']` 分支：家族差异一律走 token。

表面与强调色的职责：

- 表面按角色分开：`surface` 是页面底；`surface-card` 是页内卡片与内联块；
  `surface-elevated` 只给浮层、对话框、菜单等浮起控件；`surface-elevated-soft` 给气泡、
  代码块等次级内联底；`surface-card-ivory` 给表单字段与 select 触发器；`chat-input-bg`
  给输入卡片，`composer-pill-bg` 给输入区胶囊；`segmented-track-bg` / `segmented-active-bg`
  给分段控件；`sidebar-bg` 统一主侧栏、折叠浮出的侧栏与设置导航。新内联卡片用
  `surface-card`，不要用 `surface-elevated`。预设家族按各自主题纸色分别派生这些角色：
  浅色向主题纸色提亮而不向纯白洗色，深色用主题墨色逐级抬升，卡片与浮层不再共用一个值。
- `tooltip-bg` / `tooltip-fg` 是明确的反色对：所有家族与明暗模式都是深底浅字，
  前景对底色保持 AA，不拿中灰 `ink` 当底再按亮度猜黑字或白字。
- `accent-cta-bg` 是有色填充（按钮底），`accent-text` 是强调色文字与图标；填充色不直接当
  文字色用。预设家族的实心按钮前景按原始 accent 的 OKLCH 明度选（浅色/粉彩用深墨色，其余
  用白色）；选浅色前景但原 accent 对比不足时，只把 `accent-cta-bg` / `send-btn-bg` 压深到
  AA，`accent-text`、focus ring 与预览仍保留原始 accent。
- 预设家族的 `success` / `danger` / `warning` 优先取原始主题的 error / warning 等语义色，
  缺失时再由 diff / 语法色派生；软底由状态色与主题纸色混合；文本角色要在所有承载表面上
  达到 AA。`chart-1` 是主序列色，跟主题强调色走（与 focus ring 同源）；`chart-2..6` 分类色
  优先取原始 `charts.*`，否则取主题 ANSI / 语法 / 中性色。六个图表色彼此保持可区分的色差，
  并在卡片表面上保持至少 3:1；用量页的趋势、工具条与热力图都消费 `chart-1`，换主题时
  跟着主题色相走。

终端配色和语法高亮都属于主题的一部分：

- `term-bg` / `term-fg` / `term-cursor` 是终端窗格的表面与墨色，按 family × mode
  定义：家族换了背景（例如 clay 的纸色），终端必须跟着换，否则像贴了一块异物。
- `term-ansi-*`（16 个）也按 family × mode 定义：预设家族优先直取原始主题的 terminal
  ANSI；原始主题没有提供时，从该主题的状态 / 强调 / 语法色派生（缺失某个角色时按 mode
  回落基础色板）；内置 `graphite` / `clay` 沿用基础色板。ANSI 表达的程序输出语义不变，
  变的是这套主题下的配色。
- `syntax-*`（comment / keyword / string / number / function / type）按
  family × mode 定义，代码高亮属于家族视觉的一部分；取值在代码块表面上保持 AA。
- `terminalTheme.ts` 只从计算样式读取 `--term-*`，TS 顶部的常量仅作为首帧回退；
  选区底色按 `--term-bg` 的实际表面基调选择（不是模式），切换家族或深浅时 xterm 会
  重新套用主题。
- `xtermPool.ts` 开 `minimumContrastRatio: 4.5`（WCAG AA）。提示符主题会用 ANSI
  `black` 当 powerline 色块的前景色，主题派生的 ANSI black 可能是中灰或接近终端底色，
  不修正会掉到不可读；xterm 按单元格自身背景调深前景，比改调色板更准，也不改变 ANSI
  的语义。
- `.hljs-*` 规则只消费 `--syntax-*`，不再写 `[data-theme='dark']` 覆盖块。

## 4. 偏好存储

偏好按「变化边界」分三层，完整字段表在 `web/src/prefs/scope.ts`（单元测试保证每个 `(key, part)` 只登记一次）：

| 作用域 | 含义 | 存储 |
| --- | --- | --- |
| account | 换设备应该一样：项目、会话、权限模式、快捷键、排序、主侧栏目的地顺序与显隐 | `~/.hermit-ai/config.json`，经 WebSocket 广播 |
| device | 这台设备怎么用：语言、外观、工作步骤展示、通知、数字键目标 | 各端 `localStorage` 单键 `hermit.prefs.v1` |
| window | 这个窗口正在看什么：当前会话、滚动、面板、终端 | `sessionStorage` / 内存 |

设备 store 的规则：

- 字段级所有权：store 里存在的字段归这台设备，服务端同名字段只在该字段从未写过时作为首次 seed（`adoptServerDefaults`）；一次 seed 后本地修改不会被后续广播覆盖。
- 写入按字段与磁盘合并，两个窗口改不同设置不会互相覆盖；每次写入带 `revision` + `source`，迟到的旧快照不会覆盖新值，同毫秒用 source 决定顺序。`storage` 事件与 `BroadcastChannel` 让同设备多窗口立即跟随，且按来源 id 去重。
- 旧 key（`hermit.appearance.v1`、`hermit.theme`、`hermit.locale.v1`）在首次读取时迁移，并继续镜像写入，旧打包客户端和首帧 boot 脚本仍可读。
- `web/index.html` 的内联 boot 脚本在 React 之前读取同一个键，保证首帧主题/字号正确；主题、字号、详细程度、通知的默认值、限制与归一化函数在 `@hermit/protocol`，不在各端重复。语言集合 `LOCALES` 也在 protocol，但语言检测与选择（`detectLocale`/`applyLocale`）在 `web/src/i18n/core.ts`，store 只负责持久化。
- Electron 客户端必须使用独立 origin（随机端口或 `app://`），否则会和浏览器共享 `localStorage`，导致无法分别设置。
- 侧栏折叠状态按「窗口 live（`sessionStorage`）+ 设备默认（各自独立的 `localStorage` 键）」保存：置顶 / 项目头、自定义分区、活动分组和手机项目手风琴都在重启后恢复；启动恢复不重开上次收起的项目。项目内的「显示全部」仍是临时状态，不持久化。

## 5. 组件复用

三层，下层可以组合上层，上层不得重写下层：

1. **基础控件**（`components/ui/`）：Button、Input、Textarea、Select、SegmentedTabs、Switch、Dialog、Sheet、Toast、Tooltip、ScrollArea、Skeleton、Kbd 等。
2. **业务组件**：Composer、SessionRow、PermissionCard 等，只组合基础控件。
3. **页面**：只做布局，不定义控件外观。

允许 `variant`（primary / ghost / danger）和 `size`，**不允许每个页面新写一套按钮**。

行内图标与文字同排时，图标盒按行盒居中：样式只写 `align-items: center`，不按当前字符串的墨迹做位移补偿，也不为单个表面写 px 微调。不同 logo 的墨迹比例（如 Claude 的宽扁标记、Codex 的方形花形）是素材本身，不做面积或高度归一化。行盒中心≈大写字高中心（13px/16.25 行高下相差 0.2px），因此标签里有没有 `g`、`p` 或括号都不影响图标位置；下伸字母落到图标下沿之外是正常排版，不要靠移动图标来“盖住”。模型 chip、侧栏和用量列表的运行时标记都按这条处理，见 `styles/workspace.css` 的 `.model-chip .engine-mark`。

悬停提示只用 `components/ui/Tooltip.tsx` 的 `Tip`，不写原生 `title`：原生提示的样式、延迟和触屏行为都不跟主题与控件走。禁用控件同样用 `Tip`，它把事件挂到 `display: contents` 包裹层；一排相邻按钮共用一个气泡时用 `TipGroup` / `TipItem`。

进程行（工具、思考、子代理、后台任务）：

- 实现按上下文分开：子代理/后台任务由 `components/process/ProcessRow.tsx` 实现，样式在 `styles/process.css`；对话里的工具卡与思考块是各自的 `.tool-*` / `.thinking-*` 行。共同点是 16px 前导槽与单行省略，行高、字号和箭头槽随上下文（工具卡与思考行都是 24px / 13px / 18px，ProcessRow 用 13px 正文 / 16px 箭头），前导字形统一由 `components/process/ProcessIcon.tsx` 按 `processGlyph.ts` 的表取。对话里的过程分组头 `.turn-segment-head` 同样是 24px，前导字形由 `ProcessIcon` 按状态取：已结束的分组固定用分组字形，运行中的分组换成当前步骤的类别字形，展开箭头是标题之后独立的槽位。
- 一行只回答「是什么、是否在运行、运行了多久」：类别图标、状态标记（仅运行中或异常）、标签、用时、展开/跳转箭头。类型只由类别图标表示，不再放类型 chip。
- 对话里的工具/思考行、右栏任务列表都按这一列对齐；Token、工具次数、完整摘要和输出都属于详情，不回到行里。命令/监视任务展开时，`.process-item.expanded` 是整张卡片：行和 `.process-expanded` 共用一块背景与宽度，只有可点击的行在 hover 时加深；卡片内先显示 `$ command`，再显示输出尾部。
- 列表上下文（`.process-list`）把次要行折到标签下方。
- 思考块的折叠行是标题 + 单行摘要，展开体是该块的紧凑 Markdown；规则见 [CONVERSATION-INTEGRITY.md](CONVERSATION-INTEGRITY.md#46-过程行)。

按钮现状：

- 视觉契约在 `styles/controls.css`：`.btn` + `.btn-primary` / `.btn-ghost` / `.btn-icon`。
- React 封装在 `components/ui/Button.tsx`，新代码用 `<Button variant="…" />`。
- 旧的 `.primary-btn` / `.ghost-btn` / `.icon-btn` 已全量改名为 `btn-*`，不要再新增旧式命名。
- `size="sm"` 仍输出 `.small` 修饰类，因为若干页面级上下文规则（`.modal-actions .btn-ghost.small` 等）依赖它；新代码用 `size` 属性，不要直接写这个类名。

输入框现状（标准描边输入框）：

- 视觉契约是同一条 `:is(.hm-input, .hm-textarea, .settings-input, .settings-textarea)`：
  边框、底色、文字色、placeholder、聚焦只变边框色、无 outline。
- React 封装 `components/ui/Input.tsx`、`Textarea.tsx`；**页面只加尺寸/宽度/等宽字体**，
  不再重复声明边框、背景、focus。
- 焦点环是全站统一策略：默认不显示，只有用户按 Tab 进入键盘导航后，`layout.css`
  才给 `:focus-visible` 元素画 1px `--focus-ring`；点击/触摸会立刻清掉。输入框聚焦只
  变边框色，组件不要再自带 outline（浏览器即使对点按的文本框也匹配 `:focus-visible`，
  所以由 `focus-modality.ts` 用 `data-focus-modality` 记录最近一次输入方式）。
- 单行输入 / 搜索框 / 下拉触发器（`.hm-input`、`.settings-input`、`.search-box`、
  `.select-trigger`）的圆角统一取 `--field-radius`：clay 是药丸，graphite 皮肤是圆角矩形。
- 嵌入式的搜索框（`.search-box input`、`.files-search input`）和行内改名/标题输入
  （`.rename-input`、`.head-title-input`）是不同控件形态，保留各自规则，不要硬套 `.hm-input`。

分段标签现状：

- 视觉契约在 `styles/controls.css`：`.hm-segmented` + `.hm-segmented-item` / `.hm-segmented-indicator`。
  外框带描边，选中药丸是唯一的滑动元素，切换靠 transform 动画而不是每个格子自己换底色。
- React 封装 `components/ui/SegmentedTabs.tsx`，支持 `small`、逐项 `disabled` 与 `tip`；
  扩展、费用、Claude Code 设置范围、工作步骤展示和外观明暗都走这一套，页面不再自建标签栏。

加载占位现状：

- `components/ui/Skeleton.tsx` 输出一条 `.hm-skeleton`，宽高和圆角由调用方按目标内容给。
  页面用它拼出即将渲染的卡片、行和表，而不是在空页中央放 spinner。
- 骨架的数量、分栏和高度跟真实内容对齐（统计卡按页面列数、列表按可见行数），数据到了
  只换内容，布局不移动；有旧数据可显示时不盖骨架。
- 容器标 `role="status"` + `aria-busy="true"`，文案放在 `aria-label`；微光动画在
  `prefers-reduced-motion` 下关闭。

弹窗现状：

- `components/ui/Dialog.tsx` 统一「遮罩 + 面板」：遮罩点击关闭、面板阻止冒泡、
  `role="dialog"` / `aria-modal` / `aria-label` 或 `aria-labelledby`。遮罩和面板用
  `createPortal` 挂到 `document.body`：手机壳的滑动轨道（`.mobile-swipe-track`）带
  `translate3d`，会成为 `position: fixed` 的包含块，弹窗留在原树里会被整列推出屏幕。
- 面板表面契约 `.hm-dialog`（边框、`--dialog-radius`、`--surface-elevated`、`--shadow-dialog`）；
  具体宽度/内边距/动画仍由 `.confirm-dialog`、`.modal`、`.cs-raw-modal`
  这类调用方类叠加（同属 `components` 层，靠后导入者生效）。遮罩统一走 `.modal-scrim`
  的 `--overlay-modal`，不要在调用方另写颜色或模糊。
- 行为由 Dialog 拥有，调用方不再各写一遍：Esc / Tab 只在栈顶弹窗生效（capture 阶段并
  `stopPropagation`，不会同时触发页面的「退出设置」）；焦点进面板、关闭后还给打开者；
  `initialFocus` 指定安全默认项（确认框给「取消」，分区命名框给名称输入框）。
- 多个弹窗可叠放：非栈顶弹窗标 `aria-hidden`，只有栈顶能关；标题 id 用 `useId`，
  不允许写死（页面上可能同时挂两个 `ConfirmDialog`）。
- 退场视觉走 `components/ui/overlayGhost.ts`：`Dialog`、`PopoverLayer`、`Sheet` 在
  layout cleanup 中把当前节点克隆为冻结快照（固定 rect、复制表单值与滚动位置、去掉 id、
  禁用继承动画），挂到 `body` 的 `inert` / `aria-hidden` 容器里做 140ms 的 WAAPI 淡出。
  关闭瞬间语义已清，ghost 只负责视觉；按 kind 的注册表让快速重开只清同类旧 ghost。
  `prefers-reduced-motion`、`document.hidden` 或零尺寸/不相交的源不生成 ghost；Sheet
  下拉超过阈值时已由滑出承担退场，不再生成 ghost。附件删除 ghost 复用同一冻结机制，
  只在发送清空、切会话或组件卸载时立即清理；图片 chip 的新增进场动画由
  `composer.css` 的 `.image-chip.is-entering` 负责，reduced-motion 下关闭。

状态提示（Notice）与 Toast 现状：

- `components/ui/Notice.tsx` 是常驻状态提示的唯一表面：会话内联错误、输入框上方未确认
  草稿、聊天区顶部叠层里的连接与会话状态、浮层 Toast 共用 `.hm-notice`。
- 聊天区顶部提示叠层（`.transcript-notices`）居中于聊天区，按顺序纵向排列连接状态与会话
  状态；叠层把聊天区中心线和自身底边写到 `--top-notices-center` / `--top-notices-bottom`，
  浮层 Toast 用同一中心线并据此下移，既不左右错开也不与顶部提示重叠。测量排除祖先
  过渡/动画中的 `transform` 位移，并在动画结束后重测，手机页面滑入期间也按落定布局定位。
- 视觉契约 `.hm-notice`：无边框、浅色填充（`--surface-chip`），浮层用
  `--surface-elevated` + `--shadow-popover`；固定 38px 最小高度与 `--radius-surface`
  圆角，加不加按钮形状一致；图标只读中性色，语义由图标形状、文案与
  `role`/`aria-live` 表达；操作用 `Button variant="quiet" size="sm"`（24px 无边框浅底）。
  历史 transcript 提示（`historyNotice`/`interruptNotice` 与消息行里的 notice）用
  `live={false}`，避免虚拟滚动重新挂载时作为 live region 重复播报旧提示。
- 关闭按钮（X）只在「用户可以真正关掉」时有意义：常驻状态提示不给自己加 X（由状态
  变化、重试或操作解决）；Toast 只在错误或带操作（撤销、刷新，含归档提示里的行内操作）
  时显示 X，自动消失的普通成功/信息提示不显示。
- `components/ui/Toast.tsx` 负责语义与计时：`tone="info"` → `role="status"`，
  `tone="error"` → `role="alert"`；到点自动消失，调用方只保留 message 状态。
  Toast 表面复用 `Notice`，`.hm-toast` 只负责浮层定位与进出场动画；设置页用
  `.cs-toast` 保留内容区内的 sticky 位置。
- 提示不是越多越好：只给需要用户操作或解释阻塞的状态；瞬时结果走 Toast，
  进度在延迟后短暂出现；不提示「已到最早」之类的正常边界。

**浮层选择**（按需要用户做什么决定）：

| 需要 | 用什么 |
| --- | --- |
| 必须做决定或输入才能继续、不可撤销的操作 | `Dialog` |
| 操作已完成、只需告知 | `Toast`（info） |
| 操作被拒绝，且不需要用户改输入 | `Toast`（error） |
| 用户需要修改的输入出错 | 原地错误（`.form-error` 等），不要用 Toast |
| 选项/导航 | `styles/menus.css` 的浮层，不弹窗 |
| Claude Code 的权限询问与提问 | 留在对话流内（`PermissionCards` / `QuestionWizard`），不弹 modal |

下拉框现状：

- 面板/行高/滚动条的共享契约在 `styles/menus.css`，每个浮层用自己的域类
  （`.ctx-menu`、`.select-popover`、`.model-popover`、`.slash-palette` 等），
  新浮层把域类加进同一组 `:is()` 规则，不新增第三套。行内文字列由
  `--menu-inline-inset` 统一：表头、搜索框、分隔线和底部按钮与行标题共用同一条
  左右边界；行的 hover 底色仍落在更宽的面板内边。
- **定位与尺寸统一走 `components/ui/PopoverLayer.tsx`**：body portal + fixed
  坐标，floating-ui 负责 `offset` / `flip` / `shift` / `size`。`size` 把锚点旁边
  实际可用的空间写成 `--pop-available-width/height`，`menus.css` 的共享规则用它和
  设计上限取 `min()`：面板只会缩、不会越出 `.app-shell`，放不下的列表在面板内部
  滚动。`--app-view-height` 同时覆盖手机键盘，因此不能用 `100vh` 做上限。
  上下文用量面板（`.context-popover`）也在这组契约里：分类行再多也只在面板内滚动，
  不会被 `.app-shell` 的 `overflow: hidden` 从上方裁掉。
- 浮层不再各自写 `window.innerHeight` 钳制或固定 `max-height`；新浮层只声明设计
  上限（`maxWidth` / `maxHeight`），需要“至少和触发器一样宽”时传
  `minWidthFromAnchor`，需要整宽时传 `matchAnchorWidth`。手机现有的贴底规则保留：
  `phonePlacement="css"` 时由样式表定位，不写内联坐标。
- 子菜单和父菜单一样是独立的 `PopoverLayer`（锚到父行），父面板滚动不会剪掉子菜单；
  外部点击判定用 `ui/floatingLayers.ts`，portal 内的点击仍算“在里面”。同一菜单里的
  兄弟子菜单互斥（`ui/SubmenuGroup.tsx`）：悬停切换到另一项时旧面板立即关闭且不留
  淡出克隆；指针离开触发行或面板、又不是进入对方时立即关闭。长列表的
  滚动区只包住行，表头、搜索和底栏固定（`.model-popover-scroll`）。
- `components/ui/Select.tsx` 是表单型下拉的封装，浮层用 `.select-popover` / `.select-option`，同样走这组契约。
- 从侧栏行直接打开的会话/项目右键菜单用 `.ctx-menu.is-compact`：行高与字号收紧到侧栏的
  26px / 13px，其余（面板、hover、快捷键层级）仍是共享契约。改共享值会影响所有下拉，
  所以这类密度差异只能加在 `.is-compact` 上。
- 菜单是入口的补充，不是按钮的镜像：同一动作在当前端已有常驻可见按钮时不进菜单
  （桌面的「在对话中查找」留在会话头部按钮和 `⌘F`，桌面会话菜单不再重复；手机没有该按钮，
  底部动作面板保留）。行内 hover 快捷按钮不算常驻入口。会话菜单固定分四组
  「会话与位置 → 打开与引用 → 派生 → 生命周期」，各端只按能力删行、不重排；
  分组与顺序由 `web/src/components/sessionMenuGroups.ts` 单点定义，分隔符从非空组派生。

滚动容器现状：按内容特征分三种策略。

- 打开后内容长度会变且会持续滚动的区域（页面、列表、流式输出、队列）预留滚动条槽位
  （`scrollbar-gutter: stable`；居中内容用 `stable both-edges`），滚动条出现时行宽不跳。
- 打开时内容已定的区域（固定菜单、空态、按需滑出的固定面板）不预留，滚动条按需显示。
- 浮层里的过滤列表（`/`、`@`、模型选择）不预留：输入会把它缩到折叠线以下，
  没溢出时留一条空槽只会让行尾少 8px；滚动条按需出现，与面板高度变化同时发生。
- 横向标签条隐藏滚动条，内容仍可滚动。

实现上：

- 页面/面板的滚动区优先用 `components/ui/ScrollArea.tsx`；控件内部的滚动（textarea、菜单、代码块等）可以直接写 `overflow-y: auto`。
  它同时决定滚动条宽度档位：内容区 10px（2px 透明边 + 6px 滑块）；菜单/输入框 8px（2px 透明边 + 4px 滑块）。
- `ScrollArea` 默认 `scroll="reserve"`；居中内容用 `align="center"`（`stable both-edges`，只在 `reserve` 时生效），左对齐面板用默认 `stable`；
  打开时内容已定用 `scroll="auto"`，横向标签条用 `scroll="hidden"`（非 `ScrollArea` 容器直接加 `.hm-scroll-hidden`）。
  只横向滚动用 `axis="x"`，它始终不预留纵向槽。
- 非 `ScrollArea` 的滚动容器复用同一组策略类：`.hm-scroll-reserve`、`.hm-scroll-center`、`.hm-scroll-auto`、`.hm-scroll-hidden`；
  容器自己的规则只声明 `overflow`，不再写 `scrollbar-gutter`。
- `.hm-scroll` 默认 `overscroll-behavior: contain`：浮层滚到底不带动后面的内容。
  嵌在内容流里的截断滚动框（如对话里折叠的过程体、计划正文）加 `.hm-scroll-chain`，
  回到 `auto`，滚到边界后把滚轮交还给外层对话区。
- 需要隐藏滚动条的容器（右栏/终端标签条、主侧栏导航、手机用量分段条）统一带 `.hm-scroll-hidden`；
  它只隐藏滚动条，不声明槽位。
- 菜单共享面板使用初始值 `auto`，不声明槽位；边输入边过滤的 `.slash-palette`、`.mention-panel`
  和模型弹层的内层列表也用 `auto`，没有溢出时不占固定 8px，行宽随滚动条出现而移动。
- 手机不在策略层整体降级：对话区 `both-edges` 与底部 dock 的 `--scrollbar-gutter-width` 内缩配对，
  去掉预留会让消息列比输入区宽；唯一例外是手机壳根会话列表（`.mobile-sessions-page .sidebar-scroll`），
  它没有需要对齐的 dock，直接使用 `auto`。
- 对话区把 `.chat-bottom` 绝对定位在 `.chat-pane-inner` 底部，`ResizeObserver` 把它的
  实际高度写入 `--chat-dock-height`，`.messages` 用同值做 `padding-bottom`。滚动条因此
  贯穿到 pane 底部；dock 左右各让出 `--scrollbar-gutter-width`（10px），与
  `stable both-edges` 一起保持内容左右对称。
- 输入框上下的所有条幅（目标/后台任务条、权限卡、批准卡、提问向导、composer 本身）
  共用 `--chat-gutter` 做左右内边距、`--chat-dock-width` 做宽度上限，内容宽度恒等于
  对话列。手机只改这两个变量（`--chat-gutter: 9px`、`--chat-dock-width: 100%`），
  不在各容器上逐个覆盖 padding。
- 视觉契约在 `styles/scroll-area.css`；菜单的 8px 是滚动条尺寸，不是槽位承诺，仍由 `menus.css` 定义。
  `scrollbar-gutter` 只允许出现在 `scroll-area.css` 的策略类与 `textarea`、`menus.css` 中值为 `auto` 的规则、
  `mobile-shell.css` 的手机壳例外中；其他文件或策略类的新增会被门禁拦下。
  滚动条几何由 `scripts/check-scrollbar.mjs` 守卫（`pnpm -C web check:scrollbar`，`build` 也会跑）：
  所有 thumb 左右透明边必须对称且为 2px，内容区 10px 槽 = 2px + 6px + 2px，侧栏不得另写 thumb 覆盖。

窗口骨架现状：

- `.app-shell` / `.workspace` 在 `styles/layout.css`：三栏结构是主侧栏、分隔条与主内容区；主内容区再分 `.workspace-body`（`.chat-pane` + `.right-shell`）和下方 `.terminal-shell`。没有全局标题栏、独立 rail 或 `.app-card`；各列自己铺背景和分隔边。主侧栏顶栏 `.sidebar-topbar`、品牌行 `.sidebar-head`、会话列 header 与右栏 tab bar 各自是 44px 行；展开时顶栏承载侧栏开关与非设置视图的后退/前进，会话/页面 header 不重复这些控件。右栏最大化隐藏 `.chat-pane` 并让右栏撑满 `.workspace-body`，终端让出高度；主侧栏保持自己的列。
- 主侧栏导航（`sidebar.css` 的 `.sidebar-views` / `.sidebar-nav-*`）：固定「新会话」在顶，可配置目的地按 `sidebarNavOrder` / `sidebarNavHidden` 渲染；「更多」触发面板（`.sidebar-more-menu`）列出隐藏目的地与「自定义侧栏」，悬停打开后首次点击保持打开、再次点击关闭；其表面与层级走 `styles/menus.css` 共享菜单契约（`var(--pop-z, var(--z-menu))`），不写局部 `z-index`。自定义态以 `Dialog` 模态卡片（`.sidebar-nav-customize` + `.sidebar-nav-customize-scrim`）浮在可配置区上方，卡片位置与宽度按渲染出的 `.sidebar-views` 测量，保留背后的「新会话」；卡片走 `.hm-dialog` 共享表面，提供圆形复选显隐、拖拽插入线、可聚焦手柄上的上下方向键排序与「恢复默认」，遮罩盖住其余区域并阻止操作；底部 `.sidebar-foot` 左右分列设置与更新按钮，与列表之间不画分割线，由列表底部遮罩渐隐衔接。浮层与行高按现有控件和 token 约束绘制。
- `styles/desktop.css` 只处理窗口 chrome：侧栏顶栏与品牌行、会话/页面 header、右栏 tab bar 的拖拽区，macOS 红绿灯与 Windows 标题按钮留白，`no-drag`；`styles/mobile.css` 处理触控设备（≤860px 且 `pointer: coarse`）上的全屏工作台；终端在工作台里，没有单独的底部抽屉。`styles/mobile-shell.css` 承载手机壳本身：底部 tab bar、根页 44px 三栏导航条、推入页头部、设置索引、安全区、对话推入/退出动画，以及手机上的扁平列表。窄桌面窗口保留桌面壳，由 `layout.css` 的浮动侧栏与右栏最大化承接。页面和面板不重复声明这些位置。
- 平台样式分层：`layout.css` 管桌面壳骨架，`desktop.css` 只管 macOS 窗口 chrome，`mobile.css` 与 `mobile-shell.css` 管手机布局。原生 App 与手机浏览器共用后两层，不要为 iOS/Android 各写一套；原生注入的系统栏尺寸只通过 `--hermit-inset-*` 进入 CSS。
- 手机壳的根页面是会话列表、扩展、用量、设置；对话、设置分区和远程连接是推入页并隐藏底栏。设置索引与远程页复用现有 section 组件，只把卡片表面换成扁平行；远程页在手机上强制只读（`RemoteView phoneView`），不出现配对、重命名或撤销其他设备；App 里只有「更换服务器」与「退出这台设备」。用量与扩展的宽表在手机上渲染为 `.costs-list` / `.ext-hooks` 行，时间范围条横向滚动并由 `SegmentedTabs` 把选中项滚入视野；技能详情复用 `Dialog` 铺满可视视口。
- 会话动作面板（`.session-sheet`）只负责容器：单一 `--bg` 背景、顶部圆角、行间发丝分隔、无外框和嵌套浮层；动作行由共享的 `SessionMenu` 渲染，手机端用 `sheet` 变体；项目面板复用同一个 `ui/Sheet.tsx` 外壳。长按会话行、项目行的判定阈值与点击抑制在 `Sidebar.tsx`，不在原生壳里做第二套手势；手机列表不渲染行尾操作按钮。列表加号菜单是挂到 `body` 的 `.mobile-plus-layer` / `.mobile-plus-menu`，避开导航条的 `backdrop-filter` 堆叠上下文；深色表面取 `--tooltip-bg`，箭头按加号中心定位。
- 手机右栏面板顶端复用 44px `.mobile-nav-head`，导航条里直接放标签条和加号、右侧是收起按钮；标签条加 `is-phone` 隐藏桌面全屏/收起按钮，收起按钮与对话页工作台按钮落在同一像素，展开前后不跳位。
- `App.tsx` 按窗口宽度派生面板可见性：≤960px 自动收右栏、≤720px 自动收左侧栏，且不写持久化的开合 flags。窄窗手动打开右栏直接进入最大化，退出最大化即收起，不再保留紧凑浮层；左侧手动打开是浮动层（`.sidebar-floating`），定位、遮罩与动画在 `layout.css`。浮层从 pane header 下方开始（`top: calc(var(--titlebar-height) + 4px)`，左/下各内缩 4px，带圆角与投影），header 上的展开按钮始终可见可点；hover 预览，点击钉住，点外部或 `Esc` 关闭。浮层关闭时侧栏列直接落到零宽（`sidebar-snap`），不会从浮层宽度动画收缩而推动对话区。会话页与扩展 / 用量 / 远程整页目的地都共享同一主侧栏列，整页视图不再有独立的 rail 预览逻辑；设置页全屏且不挂载主侧栏；右栏停靠时 tab strip 留在右栏内，最大化时仍由右栏承载。浮层不显示侧栏顶栏，从品牌行开始；文字、列表和滚动区与停靠列水平对齐，竖直位置相对品牌行对齐。
- 桌面壳的整页视图（扩展、用量、远程）保留主侧栏，并在主内容区顶部渲染 `WorkspacePageHeader`（侧栏展开时为空白拖拽行，收起时显示展开开关），桌面窗口被缩放变窄时保留，见 `html:not(.desktop-shell)`；设置页是独立的全屏 `.settings-page`（通顶左侧导航列 + 内容区），`.settings-topbar` 在导航列顶部、44px 标题栏带下方放整行可点击的返回行（返回图标与标题），不挂载主侧栏。手机壳不渲染桌面主侧栏，根页面和推入页都用 44px 导航条并各自处理 `safe-area-inset-top`；非会话页的标题放在等宽左右栏之间的中栏，确保视觉居中。触控目标统一按 `(pointer: coarse)` 的 44px 命中区补足，视觉尺寸不变。

新增样式写进 `styles/` 下的分层全局 CSS，不使用 CSS Modules（未分层样式会绕过层序与 token 约束）。旧全局类名保留，新增类名必须带语义前缀（`hm-` 或组件域前缀）。

## 6. 校验

- `node scripts/check-css-hardcoded.mjs`：列出组件样式里的硬编码颜色。
- `node scripts/check-css-hardcoded.mjs --strict`：发现硬编码即失败，可用于门禁。
- `pnpm -C web check:cursor`：`web/src` 里出现手型光标（`cursor: pointer` 或内联 `cursor: 'pointer'`）即失败；`build` 会跑。点击性靠 hover 颜色表达，见 `styles/reset.css`。
- mask 渐变里的 `#000` 是遮罩 alpha，不是主题颜色，脚本会跳过整个声明；其他刻意的固定色用 `/* hardcoded-ok */` 标注。
- 至少用 Playwright 截默认家族两套模式，以及新增或改动家族的 light / dark 关键页，人工验收对比度。

### UI 改动的验证底线

- 浅色与深色各看一遍，至少覆盖当前默认家族的两套模式。
- 交互态：hover、focus-visible、active、disabled、空态、加载、错误。
- 宽度：常规桌面、≤960px、≤720px；触屏另看手机壳和 iPad 横屏。
- 改了基础控件就检查它的所有调用方；只改页面时不得新增控件外观或重复声明边框、背景、focus。
- 没实际看过的项要说明，不写「已验证」。
