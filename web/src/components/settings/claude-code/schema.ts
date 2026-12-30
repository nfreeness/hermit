/**
 * Claude Code settings field schema: every documented settings.json key Hermit
 * exposes, its display metadata, and the localized caches derived from it.
 *
 * The caches are rebuilt on locale change, so they live beside the builders
 * instead of in the section component.
 */

import type { ClaudeSettingsScope } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { i18n } from '../../../i18n/core';
import {
  BotIcon,
  BrainIcon,
  GitBranchIcon,
  GlobeIcon,
  LayersIcon,
  SettingsIcon,
  ShieldIcon,
  SparkIcon,
  TerminalIcon,
  ToolIcon,
} from '../../Icons';

type FieldType =
  | 'switch'
  | 'text'
  | 'number'
  | 'select'
  | 'list'
  | 'lines'
  /** Structured value with no useful form; edit it in the raw JSON view. */
  | 'json';

export interface Field {
  /** Dotted path inside settings.json (`sandbox.network.allowedDomains`). */
  key: string;
  label: string;
  desc?: string;
  type: FieldType;
  options?: { value: string; label: string }[];
  placeholder?: string;
  unit?: string;
  min?: number;
  max?: number;
  /** Decimals allowed in a number field; default 0 means integers only. */
  step?: number;
  /**
   * Dotted key this one only makes sense underneath. The CLI rejects the whole
   * parent object when it is malformed, so a sub-field whose parent is unset is
   * disabled rather than allowed to write an incomplete object.
   */
  needsParent?: string;
  /** Extra keys written whenever this field is edited, to keep the parent valid. */
  pins?: Record<string, unknown>;
  /**
   * A dotted key whose whole object this field owns. Resetting it deletes that
   * object instead of just the leaf, because the object has no meaning without
   * this value — a leftover sibling is exactly what the CLI rejects.
   */
  resetClears?: string;
  /**
   * What Claude Code does when this switch is absent from every settings file.
   * Only meaningful for switches; leave unset for a default-off switch.
   */
  defaultOn?: boolean;
  /**
   * The native default depends on the account, plan, install or a server-side
   * flag. An unset switch shows off and says "未设置" instead of claiming a
   * default it cannot know.
   */
  defaultDynamic?: boolean;
  /**
   * A switch stored as one `env` entry (`env.<NAME>`). Turning it on writes
   * `"1"` and off writes `""`, which is false for both CLI checks and overrides
   * a lower scope; clearing the field removes the entry to restore inheritance.
   */
  env?: 'nonempty' | 'truthy';
  /**
   * Dotted key of a master switch that also turns this field on. The control
   * follows the effective value and stays read-only while covered.
   */
  coveredBy?: string;
}

interface Group {
  id: string;
  title: string;
  desc: string;
  icon: typeof SettingsIcon;
  fields: Field[];
}

export type SettingsView = 'common' | 'all' | 'managed';

/**
 * The everyday surface. Everything else stays one click away in 全部 or behind
 * the search box, which always searches every field.
 */
export const COMMON_KEYS = new Set([
  'model',
  'fallbackModel',
  'effortLevel',
  'alwaysThinkingEnabled',
  'fastMode',
  'permissions.defaultMode',
  'permissions.additionalDirectories',
  'permissions.blockReadsOutsideWorkingDirectories',
  'sandbox.enabled',
  'sandbox.autoAllowBashIfSandboxed',
  'autoCompactEnabled',
  'autoMemoryEnabled',
  'fileCheckpointingEnabled',
  'cleanupPeriodDays',
  'respectGitignore',
  'disableAllHooks',
  'enableWorkflows',
  'todoFeatureEnabled',
  'enableAllProjectMcpServers',
  'enabledMcpjsonServers',
  'disabledMcpjsonServers',
  'remoteControlAtStartup',
  'defaultShell',
  'respondToBashCommands',
  'attribution.commit',
  'attribution.pr',
  'attribution.sessionUrl',
  'outputStyle',
  'language',
  'editorMode',
  'verbose',
  'showThinkingSummaries',
  'showTurnDuration',
  'promptSuggestionEnabled',
  'prefersReducedMotion',
  'autoScrollEnabled',
  'autoUpdatesChannel',
  'env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'skipWebFetchPreflight',
  'autoUploadSessions',
  'inputNeededNotifEnabled',
  'apiKeyHelper',
]);

/** Only the managed policy layer supplies these; a write here is ignored. */
export const MANAGED_KEYS = new Set([
  'availableModelsMatch',
  'deniedModels',
  'modelOverrides',
  'modelPricing',
  'allowManagedPermissionRulesOnly',
  'allowManagedHooksOnly',
  'managedMcpServers',
  'allowAllClaudeAiMcps',
  'allowClaudeInChromeWithManagedMcp',
  'blockedMarketplaces',
  'disableCommandPluginSources',
  'disableSideloadFlags',
  'pluginSuggestionMarketplaces',
  'requiredMinimumVersion',
  'requiredMaximumVersion',
  'forceLoginOrgUUID',
  'allowedProviders',
  'gatewayInternalNetworks',
  'forceRemoteSettingsRefresh',
  'parentSettingsBehavior',
  'policyHelper',
  'channelsEnabled',
  'allowedChannelPlugins',
  'claudeMd',
  'attributionProjectPolicy',
]);

/** Claude Code still accepts these keys but no longer reads them. */
export const DEPRECATED_KEYS = new Set(['taskOutputMaxChars', 'includeCoAuthoredBy', 'keybindingFlavor']);

/**
 * Mirrors keys Claude Code itself reads from settings.json. Only options whose
 * semantics are documented in the CLI are listed here; anything not covered
 * stays reachable through the raw JSON editor.
 */
function buildGroups(): Group[] {
  return [
    {
      id: 'model',
      title: t`模型与思考`,
      desc: t`默认模型与推理、缓存设置。会话里的临时切换由 Hermit 单独记录。`,
      icon: BrainIcon,
      fields: [
        {
          key: 'model',
          label: t`默认模型`,
          desc: t`留空则跟随 CLI 默认。Hermit 会话内的临时切换不写入这里`,
          type: 'text',
          placeholder: 'claude-sonnet-5',
        },
        {
          key: 'fallbackModel',
          label: t`备用模型`,
          desc: t`主模型过载时按顺序尝试，逗号分隔`,
          type: 'list',
          placeholder: 'claude-haiku-5-5',
        },
        {
          key: 'effortLevel',
          label: t`推理强度`,
          desc: t`支持 effort 的模型生效；会话内的推理等级选择不会改写这里`,
          type: 'select',
          options: [
            { value: 'low', label: 'low' },
            { value: 'medium', label: 'medium' },
            { value: 'high', label: 'high' },
            { value: 'xhigh', label: 'xhigh' },
          ],
        },
        {
          key: 'maxEffortLevel',
          label: t`推理强度上限`,
          desc: t`上限会压住 /effort、模型默认与 CLAUDE_CODE_EFFORT_LEVEL`,
          type: 'select',
          options: [
            { value: 'low', label: 'low' },
            { value: 'medium', label: 'medium' },
            { value: 'high', label: 'high' },
            { value: 'xhigh', label: 'xhigh' },
            { value: 'max', label: 'max' },
          ],
        },
        {
          key: 'alwaysThinkingEnabled',
          label: t`始终启用思考`,
          desc: t`关闭后支持自适应思考的模型不再自动思考`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'promptCacheTtl',
          label: t`主对话缓存时长`,
          desc: t`留空按账号自动。1h 缓存写入费用更高`,
          type: 'select',
          options: [
            { value: '5m', label: t`5 分钟` },
            { value: '1h', label: t`1 小时` },
          ],
        },
        {
          key: 'subagentPromptCacheTtl',
          label: t`子代理缓存时长`,
          desc: t`子代理、后台任务与辅助请求的缓存有效期`,
          type: 'select',
          options: [
            { value: '5m', label: t`5 分钟` },
            { value: '1h', label: t`1 小时` },
          ],
        },
        {
          key: 'fastMode',
          label: t`快速模式`,
          desc: t`支持 fast mode 的模型以更快速度输出`,
          type: 'switch',
        },
        {
          key: 'fastModePerSessionOptIn',
          label: t`快速模式不跨会话保留`,
          desc: t`每个新会话都从关闭快速模式开始`,
          type: 'switch',
        },
        {
          key: 'advisorModel',
          label: t`顾问模型`,
          desc: t`服务端 advisor 工具使用的模型，留空则不启用`,
          type: 'text',
          placeholder: 'claude-opus-5-5',
        },
        {
          key: 'modelSettings',
          label: t`按模型的强度设置`,
          desc: t`以模型 ID 为键保存持久化的 effort`,
          type: 'json',
        },
        {
          key: 'availableModels',
          label: t`可用模型白名单`,
          desc: t`每行一个模型别名、版本前缀或完整 ID。留空表示不限制`,
          type: 'lines',
          placeholder: 'claude-opus-5',
        },
        {
          key: 'deniedModels',
          label: t`禁用的模型`,
          desc: t`每行一个别名或模型 ID，优先于白名单。`,
          type: 'lines',
        },
        {
          key: 'modelPicker',
          label: t`/model 选单`,
          desc: t`自定义 /model 里列出的模型与标签`,
          type: 'json',
        },
        {
          key: 'enforceAvailableModels',
          label: t`默认模型也受白名单限制`,
          desc: t`白名单非空时，默认模型不在其中就改选第一条允许的模型`,
          type: 'switch',
        },
        {
          key: 'availableModelsMatch',
          label: t`白名单匹配方式`,
          desc: t`exact 不再让一条模型 ID 放行后续版本。`,
          type: 'select',
          options: [
            { value: 'prefix', label: t`prefix（延伸版本也放行）` },
            { value: 'exact', label: t`exact（只放行列出的版本）` },
          ],
        },
        {
          key: 'modelOverrides',
          label: t`模型 ID 映射`,
          desc: t`把 Anthropic 模型 ID 映射到 Bedrock 等供应商 ID。`,
          type: 'json',
        },
        {
          key: 'modelPricing',
          label: t`自定义计价`,
          desc: t`按合约价覆盖模型的 Token 单价（美元 / 百万 Token）。`,
          type: 'json',
        },
      ],
    },
    {
      id: 'permissions',
      title: t`权限`,
      desc: t`Claude Code 的权限规则，采用 Tool(pattern) 语法。`,
      icon: ShieldIcon,
      fields: [
        {
          key: 'permissions.defaultMode',
          label: t`默认权限模式`,
          desc: t`终端里 claude 的起始模式；Hermit 新会话沿用界面选择，未选过时从 auto 开始。`,
          type: 'select',
          options: [
            { value: 'auto', label: t`自动` },
            { value: 'default', label: t`手动` },
            { value: 'acceptEdits', label: t`自动接受编辑` },
            { value: 'plan', label: t`计划模式` },
            { value: 'dontAsk', label: t`不询问` },
            { value: 'bypassPermissions', label: t`全部放行` },
          ],
        },
        {
          key: 'permissions.allow',
          label: t`始终允许`,
          desc: t`每行一条，例如 Bash(git status) 或 Read(./src/**)`,
          type: 'lines',
          placeholder: 'Bash(git status)',
        },
        {
          key: 'permissions.deny',
          label: t`始终拒绝`,
          desc: t`每行一条规则，deny 优先于 allow`,
          type: 'lines',
          placeholder: 'Read(./.env)',
        },
        {
          key: 'permissions.ask',
          label: t`始终询问`,
          desc: t`每行一条规则，命中后强制确认`,
          type: 'lines',
          placeholder: 'Bash(rm *)',
        },
        {
          key: 'permissions.additionalDirectories',
          label: t`额外可访问目录`,
          desc: t`每行一个绝对路径，超出当前工作目录的访问范围`,
          type: 'lines',
          placeholder: '/Users/me/shared',
        },
        {
          key: 'permissions.disableBypassPermissionsMode',
          label: t`禁用 bypassPermissions`,
          desc: t`Claude Code 只认 "disable" 这个值。删除即恢复允许`,
          type: 'select',
          options: [{ value: 'disable', label: t`disable（禁止跳过权限）` }],
        },
        {
          key: 'permissions.blockReadsOutsideWorkingDirectories',
          label: t`禁止读取工作目录外文件`,
          desc: t`任何权限模式下都拒绝 Read / Grep / Glob / LSP 越界读取`,
          type: 'switch',
        },
        {
          key: 'skipDangerousModePermissionPrompt',
          label: t`跳过危险模式确认`,
          desc: t`已接受过 bypassPermissions 的提示，不再弹窗`,
          type: 'switch',
        },
        {
          key: 'disableAutoMode',
          label: t`禁用 auto 权限模式`,
          desc: t`Claude Code 只认 "disable" 这个值。删除即恢复`,
          type: 'select',
          options: [{ value: 'disable', label: t`disable（不提供 auto 模式）` }],
        },
        {
          key: 'allowManagedPermissionRulesOnly',
          label: t`只认托管允许规则`,
          desc: t`忽略全局、项目、本地与 --settings 的 allow 规则。`,
          type: 'switch',
        },
        {
          key: 'allowManagedHooksOnly',
          label: t`只运行托管 hooks`,
          desc: t`只执行托管设置与托管启用插件里的 hooks。`,
          type: 'switch',
        },
        {
          key: 'allowedHttpHookUrls',
          label: t`HTTP hook 允许的地址`,
          desc: t`每行一个 URL 模式，支持 * 通配。留空不限制，空数组禁止全部`,
          type: 'lines',
          placeholder: 'https://hooks.example.com/*',
        },
        {
          key: 'httpHookAllowedEnvVars',
          label: t`HTTP hook 可读环境变量`,
          desc: t`每行一个变量名。设置后每个 hook 只能读取交集内的变量`,
          type: 'lines',
          placeholder: 'DEPLOY_TOKEN',
        },
        {
          key: 'skipAutoPermissionPrompt',
          label: t`跳过 auto 模式确认`,
          desc: t`已接受过 auto 模式说明，不再弹窗`,
          type: 'switch',
        },
        {
          key: 'useAutoModeDuringPlan',
          label: t`计划模式沿用 auto 语义`,
          desc: t`auto 可用时，计划模式下的执行也走分类器`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'autoMode.allow',
          label: t`auto 分类器允许段`,
          desc: t`每行一条，$defaults 表示沿用内置规则。只在全局或托管层生效`,
          type: 'json',
        },
        {
          key: 'autoMode.soft_deny',
          label: t`auto 分类器软拒绝段`,
          desc: t`破坏性操作，用户意图可放行。每行一条，可写 $defaults`,
          type: 'json',
        },
        {
          key: 'autoMode.hard_deny',
          label: t`auto 分类器硬拒绝段`,
          desc: t`安全边界，用户意图不可放行。每行一条，可写 $defaults`,
          type: 'json',
        },
        {
          key: 'autoMode.environment',
          label: t`auto 分类器环境段`,
          desc: t`分类器可见的环境说明，可写 $defaults`,
          type: 'json',
        },
        {
          key: 'autoMode.classifyAllShell',
          label: t`auto 模式下分类所有 shell`,
          desc: t`暂停所有 Bash 允许规则，命令一律走分类器（更安全、更慢）`,
          type: 'switch',
        },
      ],
    },
    {
      id: 'sandbox',
      title: t`沙盒`,
      desc: t`Bash 命令的文件系统与网络隔离，仅影响沙盒内执行的命令。`,
      icon: LayersIcon,
      fields: [
        {
          key: 'sandbox.enabled',
          label: t`启用沙盒`,
          desc: t`Bash 命令在受限环境中执行`,
          type: 'switch',
        },
        {
          key: 'sandbox.autoAllowBashIfSandboxed',
          label: t`沙盒命令免询问`,
          desc: t`已沙盒化的 Bash 调用不再请求权限`,
          type: 'switch',
        },
        {
          key: 'sandbox.allowUnsandboxedCommands',
          label: t`允许脱离沙盒`,
          desc: t`关闭后 dangerouslyDisableSandbox 参数被忽略`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'sandbox.failIfUnavailable',
          label: t`沙盒不可用时报错`,
          desc: t`依赖缺失时直接退出，而不是降级为无沙盒执行`,
          type: 'switch',
        },
        {
          key: 'sandbox.network.allowedDomains',
          label: t`允许访问的域名`,
          desc: t`每行一个，支持 *.example.com。自动合并 WebFetch 允许规则`,
          type: 'lines',
          placeholder: 'registry.npmjs.org',
        },
        {
          key: 'sandbox.network.deniedDomains',
          label: t`禁止访问的域名`,
          desc: t`每行一个，优先于允许列表`,
          type: 'lines',
          placeholder: '*.internal.example.com',
        },
        {
          key: 'sandbox.network.strictAllowlist',
          label: t`严格域名白名单`,
          desc: t`不在允许列表中的主机直接拒绝，而不是弹窗询问`,
          type: 'switch',
        },
        {
          key: 'sandbox.network.allowLocalBinding',
          label: t`允许绑定本机端口`,
          desc: t`仅 macOS。项目内起本地服务时需要`,
          type: 'switch',
        },
        {
          key: 'sandbox.filesystem.allowWrite',
          label: t`沙盒可写路径`,
          desc: t`每行一个路径，与 Edit(...) 允许规则合并`,
          type: 'lines',
          placeholder: './dist',
        },
        {
          key: 'sandbox.filesystem.denyWrite',
          label: t`沙盒禁写路径`,
          desc: t`每行一个路径，与 Edit(...) 拒绝规则合并`,
          type: 'lines',
        },
        {
          key: 'sandbox.filesystem.denyRead',
          label: t`沙盒禁读路径`,
          desc: t`每行一个路径，与 Read(...) 拒绝规则合并`,
          type: 'lines',
          placeholder: '~/.ssh',
        },
        {
          key: 'sandbox.filesystem.allowRead',
          label: t`禁读区内重新允许的路径`,
          desc: t`每行一个路径，优先级高于 denyRead`,
          type: 'lines',
        },
        {
          key: 'sandbox.filesystem.allowManagedReadPathsOnly',
          label: t`只允许策略声明的读取路径`,
          desc: t`忽略全局、项目与本地层声明的可读路径`,
          type: 'switch',
        },
        {
          key: 'sandbox.filesystem.disabled',
          label: t`关闭文件系统隔离`,
          desc: t`仅保留网络隔离，命令可读写任意路径`,
          type: 'switch',
        },
        {
          key: 'sandbox.network.allowUnixSockets',
          label: t`允许的 Unix socket`,
          desc: t`每行一个路径，仅 macOS 生效`,
          type: 'lines',
          placeholder: '/var/run/docker.sock',
        },
        {
          key: 'sandbox.network.allowAllUnixSockets',
          label: t`允许全部 Unix socket`,
          desc: t`仅 macOS。比逐条声明范围大得多`,
          type: 'switch',
        },
        {
          key: 'sandbox.network.allowMachLookup',
          label: t`允许的 Mach 服务`,
          desc: t`每行一个服务名，仅 macOS，可用通配前缀`,
          type: 'lines',
        },
        {
          key: 'sandbox.network.httpProxyPort',
          label: t`HTTP 代理端口`,
          desc: t`让沙盒流量走本机代理，配合自定义 CA 做 MITM`,
          type: 'number',
          min: 0,
          max: 65535,
          unit: t`端口`,
        },
        {
          key: 'sandbox.network.socksProxyPort',
          label: t`SOCKS 代理端口`,
          desc: t`本机 SOCKS5 代理端口，留空则直连`,
          type: 'number',
          min: 0,
          max: 65535,
          unit: t`端口`,
        },
        {
          key: 'sandbox.excludedCommands',
          label: t`排除出沙盒的命令`,
          desc: t`每行一条 Bash 权限规则语法。仍会走权限流程，不是安全边界`,
          type: 'lines',
          placeholder: 'Bash(docker *)',
        },
        {
          key: 'sandbox.enableWeakerNestedSandbox',
          label: t`放宽嵌套沙盒（Linux）`,
          desc: t`不挂载全新的 /proc，容器内运行沙盒命令时需要`,
          type: 'switch',
        },
        {
          key: 'sandbox.allowNestedUserNamespaces',
          label: t`允许嵌套 user namespace（Linux）`,
          desc: t`沙盒内命令可以自行创建 namespace`,
          type: 'switch',
        },
        {
          key: 'sandbox.enableWeakerNetworkIsolation',
          label: t`放宽网络隔离（macOS）`,
          desc: t`允许访问 trustd，Go 工具（gh 等）需要；会降低隔离强度`,
          type: 'switch',
        },
        {
          key: 'sandbox.allowAppleEvents',
          label: t`允许发送 Apple Events（macOS）`,
          desc: t`沙盒内调用 open、AppleScript 等需要`,
          type: 'switch',
        },
        {
          key: 'sandbox.ignoreViolations',
          label: t`忽略的违规记录`,
          desc: t`键为违规类型、值为路径列表`,
          type: 'json',
        },
      ],
    },
    {
      id: 'context',
      title: t`上下文与压缩`,
      desc: t`自动压缩、记忆与文件回滚。与 /compact、/rewind 的行为一致。`,
      icon: LayersIcon,
      fields: [
        {
          key: 'autoCompactEnabled',
          label: t`自动压缩`,
          desc: t`上下文将满时自动 compact`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'autoCompactWindow',
          label: t`自动压缩窗口`,
          desc: t`触发压缩的 Token 窗口（100000–1000000），留空按模型自适应`,
          type: 'number',
          min: 100_000,
          max: 1_000_000,
          unit: 'Token',
        },
        {
          key: 'precomputeCompactionEnabled',
          label: t`预生成压缩摘要`,
          desc: t`需要时在后台提前算好摘要，仅自动压缩开启时生效`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'idleCompaction',
          label: t`空闲时压缩`,
          desc: t`关闭后长对话不再在空闲时自动压缩`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'autoMemoryEnabled',
          label: t`自动记忆`,
          desc: t`允许 Claude 读写本项目的记忆目录`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'autoMemoryDirectory',
          label: t`记忆目录`,
          desc: t`支持 ~/ 前缀。默认为 ~/.claude/projects/<项目>/memory/`,
          type: 'text',
          placeholder: '~/.hermit-ai/memory',
        },
        {
          key: 'autoDreamEnabled',
          label: t`后台记忆整理`,
          desc: t`空闲时整合记忆内容`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'fileCheckpointingEnabled',
          label: t`文件检查点`,
          desc: t`编辑前快照，供 /rewind 回滚文件`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'cleanupPeriodDays',
          label: t`会话保留天数`,
          desc: t`超过该天数的 jsonl 会被清理，最小 1 天`,
          type: 'number',
          min: 1,
          unit: t`天`,
        },
        {
          key: 'desktopSessionCleanupPeriodDays',
          label: t`桌面端会话保留上限`,
          desc: t`0 表示桌面端会话不受 cleanupPeriodDays 清理`,
          type: 'number',
          min: 0,
          unit: t`天`,
        },
        {
          key: 'respectGitignore',
          label: t`文件选择器遵循 .gitignore`,
          desc: t`默认开启。.ignore 始终生效`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'claudeMdExcludes',
          label: t`排除的 CLAUDE.md`,
          desc: t`每行一个 glob 或绝对路径。不加载匹配到的记忆文件`,
          type: 'lines',
          placeholder: '**/monorepo/**/CLAUDE.md',
        },
        {
          key: 'plansDirectory',
          label: t`计划文件目录`,
          desc: t`相对项目根目录。留空使用 ~/.claude/plans/`,
          type: 'text',
          placeholder: '.claude/plans',
        },
      ],
    },
    {
      id: 'tools',
      title: t`工具与扩展`,
      desc: t`内置工具、技能、插件与 Workflows 的开关。`,
      icon: ToolIcon,
      fields: [
        {
          key: 'disableAllHooks',
          label: t`禁用所有 hooks`,
          desc: t`settings 与插件里定义的 hooks、statusLine 都不再执行`,
          type: 'switch',
        },
        {
          key: 'disableBundledSkills',
          label: t`禁用内置技能`,
          desc: t`只保留全局、项目与插件提供的技能`,
          type: 'switch',
        },
        {
          key: 'disableSkillShellExecution',
          label: t`禁止技能内联 shell`,
          desc: t`技能与自定义命令中的 ! 命令替换为占位符`,
          type: 'switch',
        },
        {
          key: 'enableWorkflows',
          label: t`启用 Workflows`,
          desc: t`动态多代理编排能力`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'disableWorkflows',
          label: t`禁用 Workflows`,
          desc: t`反向开关，任一来源开启都会停用。与上一项冲突时以禁用为准`,
          type: 'switch',
        },
        {
          key: 'workflowSizeGuideline',
          label: t`Workflow 规模指引`,
          desc: t`建议的代理数量档位，未设置时默认 medium`,
          type: 'select',
          options: [
            { value: 'small', label: t`small（<5 个代理）` },
            { value: 'medium', label: t`medium（<10 个代理）` },
            { value: 'large', label: t`large（<50 个代理）` },
            { value: 'unrestricted', label: 'unrestricted' },
          ],
        },
        {
          key: 'workflowKeywordTriggerEnabled',
          label: t`关键词触发 Workflow`,
          desc: t`提示词中出现关键词时自动转入 Workflow`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'ultracode',
          label: t`ultracode 常开`,
          desc: t`开启后本次会话始终按动态工作流调度。交互开关不会写回 settings`,
          type: 'switch',
        },
        {
          key: 'enableArtifact',
          label: t`启用 Artifact 工具`,
          desc: t`允许 Claude 生成可分享的 Artifact 页面`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'disableArtifact',
          label: t`禁用 Artifact 工具`,
          desc: t`旧版反向开关，true 才生效。建议改用上一项`,
          type: 'switch',
        },
        {
          key: 'todoFeatureEnabled',
          label: t`任务清单面板`,
          desc: t`TodoWrite 对应的任务跟踪面板`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'skillListingMaxDescChars',
          label: t`技能描述长度上限`,
          desc: t`发给模型时每条技能描述的最大字符数，超出会被截断`,
          type: 'number',
          min: 1,
          max: 4000,
          unit: t`字符`,
        },
        {
          key: 'skillListingBudgetFraction',
          label: t`技能列表占上下文比例`,
          desc: t`0.01 表示 1%。超出后自动缩短描述。必须大于 0`,
          type: 'number',
          min: 0.001,
          max: 1,
          step: 0.001,
          unit: t`比例`,
        },
        {
          key: 'skillOverrides',
          label: t`单个技能可见性`,
          desc: t`键为技能名，值为 on / name-only / user-invocable-only / off`,
          type: 'json',
        },
        {
          key: 'disableAgentView',
          label: t`禁用后台代理视图`,
          desc: t`关闭 claude agents、--bg、/background 与守护进程`,
          type: 'switch',
        },
        {
          key: 'disableRemoteControl',
          label: t`禁用 Remote Control`,
          desc: t`关闭 claude.ai/code 与 remote-control 入口`,
          type: 'switch',
        },
        {
          key: 'worktree.symlinkDirectories',
          label: t`worktree 软链目录`,
          desc: t`每行一个目录名，创建 worktree 时从主仓库软链，避免重复安装`,
          type: 'lines',
          placeholder: 'node_modules',
        },
        {
          key: 'worktree.sparsePaths',
          label: t`worktree 稀疏路径`,
          desc: t`每行一个路径，只用 git sparse-checkout 检出这些目录`,
          type: 'lines',
        },
        {
          key: 'worktree.baseRef',
          label: t`worktree 基点`,
          desc: t`fresh 从 origin 默认分支创建，head 带上当前未推送的提交`,
          type: 'select',
          options: [
            { value: 'fresh', label: t`fresh（origin 默认分支）` },
            { value: 'head', label: t`head（当前 HEAD）` },
          ],
        },
        {
          key: 'worktree.bgIsolation',
          label: t`后台会话隔离`,
          desc: t`worktree 阻止后台任务直接改主工作区，none 则允许`,
          type: 'select',
          options: [
            { value: 'worktree', label: 'worktree' },
            { value: 'none', label: 'none' },
          ],
        },
      ],
    },
    {
      id: 'agents',
      title: t`子代理与远程`,
      desc: t`代理、Remote Control 与跨会话消息。`,
      icon: BotIcon,
      fields: [
        {
          key: 'agent',
          label: t`主线程代理`,
          desc: t`使用某个内置或自定义代理的系统提示、工具限制与模型`,
          type: 'text',
          placeholder: 'general-purpose',
        },
        {
          key: 'teammateMode',
          label: t`teammate 执行方式`,
          desc: t`协作代理如何被拉起，auto 按环境选择`,
          type: 'select',
          options: [
            { value: 'auto', label: 'auto' },
            { value: 'tmux', label: 'tmux' },
            { value: 'iterm2', label: 'iterm2' },
            { value: 'in-process', label: 'in-process' },
          ],
        },
        {
          key: 'remoteControlAtStartup',
          label: t`启动时开启 Remote Control`,
          desc: t`每个会话自动建立 Remote Control 桥接`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'isolatePeerMachines',
          label: t`跨机器消息需确认`,
          desc: t`SendMessage 经 Remote Control 到达其他机器前需要允许`,
          type: 'switch',
        },
        {
          key: 'crossSessionInbound',
          label: t`跨会话消息处理`,
          desc: t`其他会话发来的消息：直接送达、暂存待审或拒绝`,
          type: 'select',
          options: [
            { value: 'accept', label: t`accept（直接送达）` },
            { value: 'hold', label: t`hold（暂存待审）` },
            { value: 'refuse', label: t`refuse（拒绝）` },
          ],
        },
        {
          key: 'daemonColdStart',
          label: t`后台服务冷启动`,
          desc: t`没有后台服务时临时拉起，或提示安装常驻服务`,
          type: 'select',
          options: [
            { value: 'transient', label: t`transient（临时）` },
            { value: 'ask', label: t`ask（询问是否常驻）` },
          ],
        },
        {
          key: 'remote.defaultEnvironmentId',
          label: t`云会话默认环境`,
          desc: t`Cloud 会话使用的环境 ID`,
          type: 'text',
        },
      ],
    },
    {
      id: 'mcp',
      title: t`MCP 与插件`,
      desc: t`项目 .mcp.json 的启用策略与插件宿主开关。`,
      icon: ToolIcon,
      fields: [
        {
          key: 'enableAllProjectMcpServers',
          label: t`自动启用项目 MCP`,
          desc: t`信任 .mcp.json 中声明的全部服务器`,
          type: 'switch',
        },
        {
          key: 'enabledMcpjsonServers',
          label: t`仅启用这些 MCP`,
          desc: t`每行一个服务器名。与“自动启用”同时存在时按此白名单`,
          type: 'lines',
          placeholder: 'github',
        },
        {
          key: 'disabledMcpjsonServers',
          label: t`禁用这些 MCP`,
          desc: t`每行一个服务器名，优先于启用列表`,
          type: 'lines',
          placeholder: 'playwright',
        },
        {
          key: 'disableClaudeAiConnectors',
          label: t`禁用 claude.ai 连接器`,
          desc: t`不加载账号侧的云端 MCP 连接器`,
          type: 'switch',
        },
        {
          key: 'allowedMcpServers',
          label: t`允许的 MCP 服务器`,
          desc: t`按 serverName、serverCommand 或 serverUrl 匹配`,
          type: 'json',
        },
        {
          key: 'deniedMcpServers',
          label: t`禁止的 MCP 服务器`,
          desc: t`deny 优先于 allow，跨所有作用域生效`,
          type: 'json',
        },
        {
          key: 'managedMcpServers',
          label: t`托管 MCP 服务器`,
          desc: t`组织统一下发、用户无法移除的 http / sse 服务器。`,
          type: 'json',
        },
        {
          key: 'allowManagedMcpServersOnly',
          label: t`MCP 白名单只认托管层`,
          desc: t`allowlist 只读托管设置，用户仍可添加但只有托管白名单生效`,
          type: 'switch',
        },
        {
          key: 'allowAllClaudeAiMcps',
          label: t`托管锁定时仍加载 claude.ai 连接器`,
          desc: t`managed-mcp.json 独占时放行云端 MCP。`,
          type: 'switch',
        },
        {
          key: 'allowClaudeInChromeWithManagedMcp',
          label: t`托管锁定时仍允许 Claude in Chrome`,
          desc: t`允许内置 Chrome MCP 与 managed-mcp.json 并存`,
          type: 'switch',
        },
        {
          key: 'enabledPlugins',
          label: t`启用的插件`,
          desc: t`plugin@marketplace 形式的映射`,
          type: 'json',
        },
        {
          key: 'extraKnownMarketplaces',
          label: t`额外插件市场`,
          desc: t`团队共享的市场来源`,
          type: 'json',
        },
        {
          key: 'additionalMarketplaces',
          label: t`附加插件市场`,
          desc: t`仅供当前仓库使用的插件来源`,
          type: 'json',
        },
        {
          key: 'strictKnownMarketplaces',
          label: t`市场白名单`,
          desc: t`只允许这些来源的市场`,
          type: 'json',
        },
        {
          key: 'allowedMarketplaces',
          label: t`市场白名单（新别名）`,
          desc: t`与上一项等价的别名。两者同时出现时本项被忽略`,
          type: 'json',
        },
        {
          key: 'blockedMarketplaces',
          label: t`市场黑名单`,
          desc: t`禁止添加这些来源的市场（github 可用 owner/* 通配）。`,
          type: 'json',
        },
        {
          key: 'prependPlugins',
          label: t`最早执行的托管插件`,
          desc: t`每行一个 plugin@marketplace；托管的 hooks 最先运行`,
          type: 'lines',
          placeholder: 'sec-default@builtin',
        },
        {
          key: 'appendPlugins',
          label: t`最晚执行的托管插件`,
          desc: t`每行一个 plugin@marketplace；托管的 hooks 最后运行`,
          type: 'lines',
          placeholder: 'audit@builtin',
        },
        {
          key: 'disableCommandPluginSources',
          label: t`禁用 command 插件来源`,
          desc: t`不再执行市场声明的命令来生成插件。`,
          type: 'switch',
        },
        {
          key: 'disableSideloadFlags',
          label: t`拒绝 sideload 启动参数`,
          desc: t`拒绝 --plugin-dir / --plugin-url / --agents 与 CLI 的 --mcp-config。`,
          type: 'switch',
        },
        {
          key: 'strictPluginOnlyCustomization',
          label: t`只允许插件定制`,
          desc: t`锁定 skills / agents / hooks / mcp 的非插件来源。true 锁全部，数组只锁列出的面`,
          type: 'json',
        },
        {
          key: 'pluginSuggestionMarketplaces',
          label: t`可推荐插件的市场`,
          desc: t`每行一个市场名，只允许这些市场弹出安装建议。`,
          type: 'lines',
          placeholder: 'company-tools',
        },
        {
          key: 'pluginTrustMessage',
          label: t`插件信任提示文案`,
          desc: t`追加在插件安装确认里的说明。仅策略设置生效`,
          type: 'text',
          placeholder: t`内部市场的插件均已审核。`,
        },
        {
          key: 'syncClaudeAiSkills',
          label: t`同步 claude.ai 技能`,
          desc: t`关闭后不再下载 claude.ai 上启用的技能（仅全局与本地层生效）`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'syncClaudeAiPlugins',
          label: t`同步 claude.ai 插件`,
          desc: t`关闭后不再下载 claude.ai 上启用的插件（仅全局与本地层生效）`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'hooks',
          label: 'Hooks',
          desc: t`Claude Code 原生 hooks，键为事件名`,
          type: 'json',
        },
      ],
    },
    {
      id: 'shell',
      title: t`Bash 与输出`,
      desc: t`命令输出的截断长度与 shell 行为。`,
      icon: TerminalIcon,
      fields: [
        {
          key: 'defaultShell',
          label: t`输入框 ! 命令的 shell`,
          desc: t`所有平台默认 bash`,
          type: 'select',
          options: [
            { value: 'bash', label: 'bash' },
            { value: 'powershell', label: 'powershell' },
          ],
        },
        {
          key: 'bashOutputMaxChars',
          label: t`Bash 内联输出上限`,
          desc: t`超出部分写入文件，改返回预览与路径（4000–128000）`,
          type: 'number',
          min: 4000,
          max: 128000,
          unit: t`字符`,
        },
        {
          key: 'bashEditDiffEnabled',
          label: t`Bash 编辑差异提示`,
          desc: t`Bash 改动文件时向 Claude 展示 diff`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'respondToBashCommands',
          label: t`! 命令后继续回复`,
          desc: t`关闭后只把输出加入上下文，不产生回复`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'taskOutputMaxChars',
          label: t`任务输出上限`,
          desc: t`TaskOutput 工具已移除，这个键不再有任何效果。`,
          type: 'number',
          min: 1000,
          max: 200_000,
          unit: t`字符`,
        },
      ],
    },
    {
      id: 'git',
      title: t`Git 与署名`,
      desc: t`提交与 PR 的署名行和内置 Git 指令。`,
      icon: GitBranchIcon,
      fields: [
        {
          key: 'includeCoAuthoredBy',
          label: t`保留 Co-Authored-By`,
          desc: t`建议改用 attribution。`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'includeGitInstructions',
          label: t`内置 Git 指令`,
          desc: t`在系统提示中加入提交与 PR 工作流`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'attribution.commit',
          label: t`提交署名`,
          desc: t`包含 trailer。空字符串表示不显示`,
          type: 'text',
          placeholder: 'Co-Authored-By: Claude <noreply@anthropic.com>',
        },
        {
          key: 'attribution.pr',
          label: t`PR 署名`,
          desc: t`写入 PR 描述的署名文本，空字符串表示隐藏`,
          type: 'text',
        },
        {
          key: 'attribution.sessionUrl',
          label: t`附带会话链接`,
          desc: t`在 web / Remote Control 的提交与 PR 后追加会话链接`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'attributionProject',
          label: t`归属项目`,
          desc: t`claude.ai 项目 ID 或 UUID，用于统计归属`,
          type: 'text',
          placeholder: 'claude_proj_…',
        },
        {
          key: 'prUrlTemplate',
          label: t`PR 链接模板`,
          desc: t`页脚 PR 徽章的地址，可用 {host} {owner} {repo} {number} {url}`,
          type: 'text',
          placeholder: 'https://reviews.example.com/{owner}/{repo}/pull/{number}',
        },
        {
          key: 'footerLinksRegexes',
          label: t`页脚链接规则`,
          desc: t`按正则从输出里提取链接徽章`,
          type: 'json',
        },
      ],
    },
    {
      id: 'cli',
      title: t`CLI 交互与界面`,
      desc: t`Claude Code 自身的界面偏好；Hermit 不改写这些语义。`,
      icon: SparkIcon,
      fields: [
        {
          key: 'outputStyle',
          label: t`输出风格`,
          desc: t`对应 /output-style，例如 Explanatory、Learning`,
          type: 'text',
          placeholder: 'default',
        },
        {
          key: 'language',
          label: t`回复语言`,
          desc: t`Claude 的默认回复语言，例如 简体中文`,
          type: 'text',
          placeholder: t`简体中文`,
        },
        {
          key: 'editorMode',
          label: t`输入框键位`,
          desc: t`CLI 输入框的 vi / 普通模式，不影响 Hermit 输入框`,
          type: 'select',
          options: [
            { value: 'normal', label: 'normal' },
            { value: 'vim', label: 'vim' },
          ],
        },
        {
          key: 'verbose',
          label: t`完整工具输出`,
          desc: t`CLI 中显示完整结果而非摘要`,
          type: 'switch',
        },
        {
          key: 'showThinkingSummaries',
          label: t`显示思考摘要`,
          desc: t`请求并展示模型返回的思考摘要`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'showMessageTimestamps',
          label: t`显示消息时间戳`,
          desc: t`每条消息标记到达时间`,
          type: 'switch',
        },
        {
          key: 'showTurnDuration',
          label: t`显示轮次耗时`,
          desc: t`每轮结束后显示耗时`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'promptSuggestionEnabled',
          label: t`提示词建议`,
          desc: t`每轮结束后预测下一句输入`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'spinnerTipsEnabled',
          label: t`加载提示`,
          desc: t`等待时展示使用技巧`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'prefersReducedMotion',
          label: t`减少动效`,
          desc: t`关闭 CLI 内的过渡动画`,
          type: 'switch',
        },
        {
          key: 'terminalProgressBarEnabled',
          label: t`终端进度条`,
          desc: t`长时间操作时发送 OSC 9;4 进度序列`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'autoScrollEnabled',
          label: t`自动滚动到底部`,
          desc: t`仅 fullscreen 渲染模式生效`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'wheelScrollAccelerationEnabled',
          label: t`滚轮加速`,
          desc: t`快速滚动时提升滚轮速度，仅 fullscreen 模式生效`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'tui',
          label: t`终端渲染器`,
          desc: t`fullscreen 使用无闪烁的备用屏幕与虚拟滚动`,
          type: 'select',
          options: [
            { value: 'default', label: 'default' },
            { value: 'fullscreen', label: 'fullscreen' },
          ],
        },
        {
          key: 'viewMode',
          label: t`启动时的记录视图`,
          desc: t`CLI 启动后默认展示的会话记录形态`,
          type: 'select',
          options: [
            { value: 'default', label: 'default' },
            { value: 'verbose', label: 'verbose' },
            { value: 'focus', label: 'focus' },
          ],
        },
        {
          key: 'theme',
          label: t`CLI 配色主题`,
          desc: t`只影响终端里的 claude。Hermit 的主题在外观页设置`,
          type: 'select',
          options: [
            { value: 'auto', label: 'auto' },
            { value: 'dark', label: 'dark' },
            { value: 'light', label: 'light' },
            { value: 'dark-daltonized', label: 'dark-daltonized' },
            { value: 'light-daltonized', label: 'light-daltonized' },
            { value: 'dark-ansi', label: 'dark-ansi' },
            { value: 'light-ansi', label: 'light-ansi' },
          ],
        },
        {
          key: 'timeFormat',
          label: t`时间格式`,
          desc: t`auto 跟随区域设置。也可写 strftime 模式，如 %H:%M`,
          type: 'select',
          options: [
            { value: 'auto', label: 'auto' },
            { value: '12-hour', label: '12-hour' },
            { value: '24-hour', label: '24-hour' },
            { value: '24-hour-utc', label: '24-hour-utc' },
          ],
        },
        {
          key: 'timeZone',
          label: t`时区`,
          desc: t`IANA 名称，例如 Asia/Shanghai。留空跟随系统`,
          type: 'text',
          placeholder: 'Asia/Shanghai',
        },
        {
          key: 'maxProseWidth',
          label: t`正文最大宽度`,
          desc: t`终端列数，最小 40。代码块与表格不受限`,
          type: 'number',
          min: 40,
          unit: t`列`,
        },
        {
          key: 'syntaxHighlightingDisabled',
          label: t`关闭代码高亮`,
          desc: t`diff 中不再着色`,
          type: 'switch',
        },
        {
          key: 'spellcheck.enabled',
          label: t`输入框拼写检查`,
          desc: t`需要本机安装 aspell / hunspell / ispell`,
          type: 'switch',
        },
        {
          key: 'spellcheck.language',
          label: t`拼写检查词典`,
          desc: t`传给检查器，例如 en_GB。留空用检查器默认值`,
          type: 'text',
        },
        {
          key: 'spellcheck.checker',
          label: t`拼写检查器`,
          desc: t`auto 使用 PATH 中第一个可用的检查器`,
          type: 'select',
          options: [
            { value: 'auto', label: 'auto' },
            { value: 'aspell', label: 'aspell' },
            { value: 'hunspell', label: 'hunspell' },
            { value: 'ispell', label: 'ispell' },
          ],
        },
        {
          key: 'pluginConfigs',
          label: t`插件配置`,
          desc: t`以 plugin@marketplace 为键的插件与 MCP 参数`,
          type: 'json',
        },
        {
          key: 'fileSuggestion',
          label: t`@ 文件建议命令`,
          desc: t`自定义 @ 提及的文件候选来源（"type": "command"）`,
          type: 'json',
        },
        {
          key: 'emojiCompletionEnabled',
          label: t`:emoji: 补全`,
          desc: t`关闭输入框里的 emoji 短码补全`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'showClearContextOnPlanAccept',
          label: t`接受计划时提示清空上下文`,
          desc: t`批准计划后显示清空上下文的入口`,
          type: 'switch',
        },
        {
          key: 'askUserQuestionTimeout',
          label: t`提问自动继续`,
          desc: t`Claude 的提问闲置多久后按已选项继续，默认从不`,
          type: 'select',
          options: [
            { value: '60s', label: t`60 秒` },
            { value: '5m', label: t`5 分钟` },
            { value: '10m', label: t`10 分钟` },
            { value: 'never', label: t`从不` },
          ],
        },
        {
          key: 'dialogExpiry',
          label: t`远程弹窗超时`,
          desc: t`转发到远程端的权限弹窗等待多久后按默认处理`,
          type: 'select',
          options: [
            { value: '60s', label: t`60 秒` },
            { value: '5m', label: t`5 分钟` },
            { value: '10m', label: t`10 分钟` },
            { value: 'never', label: t`从不` },
          ],
        },
        {
          key: 'autoContinueAtUsageLimit',
          label: t`用量上限后自动继续`,
          desc: t`额度用尽时等待重置并继续任务，而不是停下`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'switchModelsOnFlag',
          label: t`被标记时切换模型`,
          desc: t`消息被安全策略标记时换模型继续，关闭则暂停会话`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'feedbackDrafts',
          label: t`反馈草稿提示`,
          desc: t`Claude 生成反馈草稿时的提示方式`,
          type: 'select',
          options: [
            { value: 'notify', label: t`notify（一行提示）` },
            { value: 'quiet', label: t`quiet（仅页脚计数）` },
            { value: 'off', label: t`off（禁用工具）` },
          ],
        },
        {
          key: 'feedbackSurveyRate',
          label: t`反馈问卷频率`,
          desc: t`0–1 之间，越小越少出现，留空用默认值`,
          type: 'number',
          min: 0,
          max: 1,
          step: 0.01,
          unit: t`概率`,
        },
        {
          key: 'preferredNotifChannel',
          label: t`终端通知通道`,
          desc: t`OS 通知的发送方式，auto 按终端自动选择`,
          type: 'select',
          options: [
            { value: 'auto', label: 'auto' },
            { value: 'iterm2', label: 'iterm2' },
            { value: 'terminal_bell', label: 'terminal_bell' },
            { value: 'iterm2_with_bell', label: 'iterm2_with_bell' },
            { value: 'kitty', label: 'kitty' },
            { value: 'ghostty', label: 'ghostty' },
            { value: 'notifications_disabled', label: t`禁用通知` },
          ],
        },
        {
          key: 'terminalTitleFromRename',
          label: t`/rename 更新终端标题`,
          desc: t`关闭后终端标签保持自动生成的标题`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'autoUpdatesChannel',
          label: t`自动更新通道`,
          desc: t`CLI 自身的发布通道`,
          type: 'select',
          options: [
            { value: 'latest', label: 'latest' },
            { value: 'stable', label: 'stable' },
            { value: 'rc', label: 'rc' },
          ],
        },
        {
          key: 'spinnerVerbs',
          label: t`加载动词`,
          desc: t`自定义等待 spinner 的动词`,
          type: 'json',
        },
        {
          key: 'spinnerTipsOverride',
          label: t`自定义加载提示`,
          desc: t`替换或补充 spinner 提示`,
          type: 'json',
        },
        {
          key: 'voiceEnabled',
          label: t`语音输入`,
          desc: t`CLI 的听写模式。Hermit 输入框不读取该设置`,
          type: 'switch',
        },
        {
          key: 'voice.enabled',
          label: t`语音输入（块内开关）`,
          desc: t`与上一项等价。/voice 开关会同时改写这两处`,
          type: 'switch',
        },
        {
          key: 'voice.mode',
          label: t`语音输入模式`,
          desc: t`hold 按住说话，tap 点按开始/结束`,
          type: 'select',
          options: [
            { value: 'hold', label: t`hold（按住说话）` },
            { value: 'tap', label: t`tap（点按切换）` },
          ],
        },
        {
          key: 'voice.autoSubmit',
          label: t`语音结束后自动发送`,
          desc: t`说完即提交，而不是继续编辑（仅 hold 模式）`,
          type: 'switch',
        },
        {
          key: 'vimInsertModeRemaps',
          label: t`vim 插入模式键位`,
          desc: t`自定义插入模式下的按键映射`,
          type: 'json',
        },
        {
          key: 'axScreenReader',
          label: t`屏幕阅读器友好输出`,
          desc: t`纯文本、无装饰边框与动画。项目层与本地层不生效`,
          type: 'switch',
        },
        {
          key: 'companyAnnouncements',
          label: t`启动公告`,
          desc: t`每行一条，启动时随机展示其中一条`,
          type: 'lines',
          placeholder: t`提交前请先跑 pnpm typecheck`,
        },
        {
          key: 'minimumVersion',
          label: t`最低版本`,
          desc: t`低于该版本时提示升级，例如 2.1.0`,
          type: 'text',
          placeholder: '2.1.0',
        },
        {
          key: 'requiredMinimumVersion',
          label: t`要求的最低版本`,
          desc: t`低于该版本直接拒绝启动。`,
          type: 'text',
          placeholder: '2.1.0',
        },
        {
          key: 'requiredMaximumVersion',
          label: t`要求的最高版本`,
          desc: t`高于该版本直接拒绝启动。`,
          type: 'text',
          placeholder: '3.0.0',
        },
        {
          key: 'breakReminder',
          label: t`连续使用提醒`,
          desc: t`长时间连续使用后弹出可关闭的休息提示`,
          type: 'json',
        },
        {
          key: 'quietHours',
          label: t`静默时段提醒`,
          desc: t`在设定时段内启动时提示一次休息`,
          type: 'json',
        },
        {
          key: 'awaySummaryEnabled',
          label: t`离开后回顾`,
          desc: t`离开 5 分钟以上回来时展示会话摘要`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'modelProposedGoals',
          label: t`模型提议目标`,
          desc: t`auto 由模型判断，alwaysAsk 总是确认，disabled 关闭；仅全局或托管层`,
          type: 'select',
          options: [
            { value: 'auto', label: t`auto（模型自选）` },
            { value: 'alwaysAsk', label: t`alwaysAsk（一律确认）` },
            { value: 'disabled', label: t`disabled（关闭）` },
          ],
        },
        {
          key: 'doneMeansMerged',
          label: t`完成即 PR 可合并`,
          desc: t`开启后 Claude 会一直做到 PR 可合并或留好自包含的下一步`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'totalTokensReminder',
          label: t`剩余 Token 提示`,
          desc: t`在系统提示与工具结果后显示剩余 Token；countdown 实时，padded-countdown 按预算`,
          type: 'select',
          options: [
            { value: 'off', label: 'off' },
            { value: 'infinite', label: 'infinite' },
            { value: 'fixed', label: t`fixed（固定 5M）` },
            { value: 'countdown', label: t`countdown（实时剩余）` },
            { value: 'padded-countdown', label: t`padded-countdown（按预算）` },
          ],
        },
        {
          key: 'totalTokensReminderBudget',
          label: t`剩余 Token 预算`,
          desc: t`padded-countdown 的起始预算，默认 15000000`,
          type: 'number',
          min: 1,
          unit: 'Token',
        },
        {
          key: 'totalTokensReminderAfterUserTurn',
          label: t`每轮用户消息后也提示`,
          desc: t`关闭后只在系统提示与工具结果后出现`,
          type: 'switch',
          defaultOn: true,
        },
        {
          key: 'skipWorkflowUsageWarning',
          label: t`跳过 Workflow 用量提示`,
          desc: t`已接受过多代理 Workflow 的用量说明`,
          type: 'switch',
        },
        {
          key: 'defaultView',
          label: t`默认记录视图`,
          desc: t`chat 只看用户消息检查点，transcript 看完整记录`,
          type: 'select',
          options: [
            { value: 'chat', label: 'chat' },
            { value: 'transcript', label: 'transcript' },
          ],
        },
        {
          key: 'keybindingFlavor',
          label: t`提示行按键风格`,
          desc: t`CLI 不再读取。始终使用 readline 风格。`,
          type: 'select',
          options: [
            { value: 'classic', label: 'classic' },
            { value: 'readline', label: 'readline' },
          ],
        },
      ],
    },
    {
      id: 'network',
      title: t`网络与登录`,
      desc: t`WebFetch 预检、登录入口与遥测上报。`,
      icon: GlobeIcon,
      fields: [
        {
          key: 'env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
          label: t`关闭遥测与非必要请求`,
          desc: t`关闭遥测、特性拉取、错误上报与自动更新。模型请求里的身份字段仍会发送`,
          type: 'switch',
          env: 'nonempty',
        },
        {
          key: 'env.DISABLE_TELEMETRY',
          label: t`关闭遥测事件`,
          desc: t`停止事件日志与组织指标上报；配置和策略请求仍会发送`,
          type: 'switch',
          env: 'nonempty',
          coveredBy: 'env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
        },
        {
          key: 'env.DISABLE_GROWTHBOOK',
          label: t`关闭特性拉取`,
          desc: t`停止拉取 GrowthBook 特性开关与实验`,
          type: 'switch',
          env: 'truthy',
          coveredBy: 'env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
        },
        {
          key: 'env.DISABLE_ERROR_REPORTING',
          label: t`关闭错误上报`,
          desc: t`停止向 Sentry 发送崩溃与错误报告`,
          type: 'switch',
          env: 'nonempty',
          coveredBy: 'env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
        },
        {
          key: 'env.DISABLE_AUTOUPDATER',
          label: t`关闭自动更新`,
          desc: t`不检查也不安装 Claude Code 更新`,
          type: 'switch',
          env: 'truthy',
          coveredBy: 'env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
        },
        {
          key: 'skipWebFetchPreflight',
          label: t`跳过 WebFetch 预检`,
          desc: t`企业受限网络下可跳过域名黑名单检查`,
          type: 'switch',
        },
        {
          key: 'autoUploadSessions',
          label: t`同步会话到 claude.ai`,
          desc: t`以只读方式镜像本地会话`,
          type: 'switch',
        },
        {
          key: 'inputNeededNotifEnabled',
          label: t`等待输入时推送通知`,
          desc: t`权限请求或提问挂起时推送到手机`,
          type: 'switch',
        },
        {
          key: 'agentPushNotifEnabled',
          label: t`允许 Claude 主动推送`,
          desc: t`Claude 可在任务过程中推送通知`,
          type: 'switch',
        },
        {
          key: 'otelHeadersHelper',
          label: t`OpenTelemetry 头脚本`,
          desc: t`运行该脚本获取额外 OTel 上报头`,
          type: 'text',
          placeholder: '~/.claude/otel-headers.sh',
        },
        {
          key: 'apiKeyHelper',
          label: t`API 密钥脚本`,
          desc: t`运行该脚本输出认证值。仅在用脚本托管密钥时设置`,
          type: 'text',
          placeholder: '~/.claude/api-key.sh',
        },
        {
          key: 'proxyAuthHelper',
          label: t`代理认证脚本`,
          desc: t`运行该命令输出 Proxy-Authorization 头的值`,
          type: 'text',
          placeholder: '~/.claude/proxy-auth.sh',
        },
        {
          key: 'awsAuthRefresh',
          label: t`AWS 刷新脚本`,
          desc: t`Bedrock 认证失效时运行，用来刷新 AWS 凭据`,
          type: 'text',
          placeholder: '~/.claude/aws-refresh.sh',
        },
        {
          key: 'awsCredentialExport',
          label: t`AWS 凭据导出脚本`,
          desc: t`输出包含 AWS 凭据的 JSON，供 Bedrock 使用`,
          type: 'text',
          placeholder: '~/.claude/aws-credential-export.sh',
        },
        {
          key: 'gcpAuthRefresh',
          label: t`GCP 刷新命令`,
          desc: t`Vertex 认证失效时运行，例如 gcloud auth application-default login`,
          type: 'text',
          placeholder: 'gcloud auth application-default login',
        },
        {
          key: 'processWrapper',
          label: t`进程启动包装器`,
          desc: t`后台任务的 argv 前缀，等价于 CLAUDE_CODE_PROCESS_WRAPPER；项目与本地层不生效`,
          type: 'text',
          placeholder: '/usr/local/bin/corp-launcher',
        },
        {
          key: 'forceLoginMethod',
          label: t`强制登录方式`,
          desc: t`限制 CLI 可用的登录入口，留空不限制`,
          type: 'select',
          options: [
            { value: 'claudeai', label: t`claudeai（Pro / Max）` },
            { value: 'console', label: t`console（按量计费）` },
            { value: 'gateway', label: t`gateway（Cloud gateway）` },
          ],
        },
        {
          key: 'forceLoginGatewayUrl',
          label: t`Gateway 地址`,
          desc: t`登录页预填的 Cloud gateway 地址，配合 gateway 登录方式`,
          type: 'text',
        },
        {
          key: 'disableDeepLinkRegistration',
          label: t`不注册 claude-cli:// 协议`,
          desc: t`Claude Code 只认 "disable" 这个值。删除即恢复注册`,
          type: 'select',
          options: [{ value: 'disable', label: t`disable（不再注册）` }],
        },
        {
          key: 'forceLoginOrgUUID',
          label: t`限定组织 UUID`,
          desc: t`只允许登录到这些组织，单个 UUID 或数组。`,
          type: 'lines',
          placeholder: '00000000-0000-0000-0000-000000000000',
        },
        {
          key: 'allowedProviders',
          label: t`允许的 API 供应商`,
          desc: t`每行一个：anthropic / bedrock / vertex / foundry / anthropicAws / mantle / customEndpoint / gateway。`,
          type: 'lines',
          placeholder: 'anthropic',
        },
        {
          key: 'gatewayInternalNetworks',
          label: t`Gateway 内网网段`,
          desc: t`每行一个 IPv4 CIDR（最多 4 个）；仅这些网段接受 gateway 登录`,
          type: 'lines',
          placeholder: '203.0.113.0/24',
        },
        {
          key: 'forceRemoteSettingsRefresh',
          label: t`强制拉取托管设置`,
          desc: t`启动时阻塞直到远程托管设置拉取成功。`,
          type: 'switch',
        },
        {
          key: 'parentSettingsBehavior',
          label: t`合并 SDK 父层设置`,
          desc: t`托管层与 SDK 传入的父层如何叠加。`,
          type: 'select',
          options: [
            { value: 'first-wins', label: t`first-wins（丢弃父层）` },
            { value: 'merge', label: t`merge（合并受限项）` },
          ],
        },
        {
          key: 'managedSourcesBehavior',
          label: t`托管来源合并方式`,
          desc: t`服务端、MDM 与 managed-settings.json 的叠加方式`,
          type: 'select',
          options: [
            { value: 'first-wins', label: t`first-wins（最高优先级独占）` },
            { value: 'merge', label: t`merge（深度合并，限制项取最严）` },
          ],
        },
        {
          key: 'policyHelper',
          label: t`托管设置计算脚本`,
          desc: t`启动时运行以产出托管设置的脚本。`,
          type: 'json',
        },
        {
          key: 'policyHelpers',
          label: t`分平台托管脚本`,
          desc: t`按 macos / linux / windows / wsl 分别配置托管设置`,
          type: 'json',
        },
        {
          key: 'xaaIdp',
          label: t`XAA 身份提供方`,
          desc: t`OIDC 连接，供启用 XAA 的 MCP 共用`,
          type: 'json',
        },
        {
          key: 'wslInheritsWindowsSettings',
          label: t`WSL 继承 Windows 策略`,
          desc: t`在 WSL 中读取完整 Windows 托管策略链；需在 Windows 侧开启`,
          type: 'switch',
        },
        {
          key: 'channelsEnabled',
          label: t`允许 channel 推送`,
          desc: t`允许具备 claude/channel 能力的 MCP 服务器向会话推送消息。`,
          type: 'switch',
          defaultDynamic: true,
        },
        {
          key: 'allowedChannelPlugins',
          label: t`允许推送的 channel 插件`,
          desc: t`管理端配置的 channel 插件白名单，需开启 channelsEnabled`,
          type: 'json',
        },
        {
          key: 'sshConfigs',
          label: t`SSH 远程环境`,
          desc: t`预置的 SSH 连接列表（id / name / sshHost 等）`,
          type: 'json',
        },
        {
          key: 'sshHostCommands',
          label: t`SSH 主机命令`,
          desc: t`由本机命令输出主机名的 SSH 条目（Claude Desktop 使用）`,
          type: 'json',
        },
        {
          key: 'claudeMd',
          label: t`托管 CLAUDE.md 内容`,
          desc: t`组织统一下发的记忆文本，是单个字符串。`,
          type: 'text',
          placeholder: t`所有提交必须使用公司邮箱`,
        },
        {
          key: 'attributionProjectPolicy',
          label: t`默认署名项目`,
          desc: t`组织默认的 attributionProject。`,
          type: 'json',
        },
        {
          key: 'remoteControl.shareHostProfile',
          label: t`Remote Control 上报信息`,
          desc: t`注册时上报本机的详细程度。项目/本地层只能收紧`,
          type: 'select',
          options: [
            { value: 'off', label: t`off（不上报）` },
            { value: 'basic', label: t`basic（系统与工具）` },
            { value: 'full', label: t`full（另含 MCP 服务器名）` },
          ],
        },
        {
          key: 'remoteTools.allowUnattendedServing',
          label: t`云会话可无人值守执行`,
          desc: t`关闭后 auto 模式的云会话在本机跑命令必须逐条允许`,
          type: 'switch',
          defaultOn: true,
        },
      ],
    },
    {
      id: 'statusline',
      title: t`状态栏`,
      desc: t`终端状态栏命令；Hermit 不执行，CLI 会执行。`,
      icon: SettingsIcon,
      fields: [
        {
          key: 'statusLine.command',
          label: t`命令`,
          desc: t`接收会话 JSON 并输出一行状态。type 会自动写成 command`,
          type: 'text',
          placeholder: '~/.claude/statusline.sh',
          // `type: 'command'` is required by the CLI for the whole object to load.
          pins: { 'statusLine.type': 'command' },
          // Clearing the command deletes all of `statusLine`: the type and the
          // sub-fields mean nothing without a command, and a leftover one makes
          // the file invalid.
          resetClears: 'statusLine',
        },
        {
          key: 'statusLine.padding',
          label: t`缩进`,
          type: 'number',
          min: 0,
          max: 8,
          /*
           * The CLI drops `statusLine` outright when `command` is missing, so a
           * sub-field edited on its own would write a value the tier rejects.
           * These fields therefore only make sense once a command exists, and
           * never write on their own: `needsParent` blocks them and the type is
           * pinned by the command field.
           */
          needsParent: 'statusLine.command',
        },
        {
          key: 'statusLine.refreshInterval',
          label: t`刷新间隔`,
          desc: t`除事件驱动外每隔 N 秒重跑一次`,
          type: 'number',
          min: 0,
          max: 3600,
          unit: t`秒`,
          needsParent: 'statusLine.command',
        },
        {
          key: 'statusLine.hideVimModeIndicator',
          label: t`隐藏内置 vim 模式提示`,
          desc: t`状态栏脚本自己渲染 vim.mode 时开启`,
          type: 'switch',
          needsParent: 'statusLine.command',
        },
        {
          key: 'subagentStatusLine',
          label: t`子代理状态栏`,
          desc: t`代理面板中每行的状态命令`,
          type: 'json',
        },
      ],
    },
  ];
}

/** Dotted key -> field, for resolving dependencies between fields. */
function buildFieldIndex(): Map<string, Field> {
  return new Map(GROUPS.flatMap((group) => group.fields).map((field) => [field.key, field]));
}

/** Dotted key -> label, for naming a field another one depends on. */
function buildFieldLabels(): Map<string, string> {
  return new Map([...buildFieldIndex().values()].map((field) => [field.key, field.label]));
}

function buildScopes(): { id: ClaudeSettingsScope; label: string; hint: string }[] {
  return [
    { id: 'user', label: t`全局`, hint: t`对所有项目生效（~/.claude/settings.json）` },
    { id: 'project', label: t`项目`, hint: t`只影响选中的项目，随仓库共享（.claude/settings.json）` },
    { id: 'local', label: t`本机`, hint: t`只影响选中的项目和这台机器，通常不入库（.claude/settings.local.json）` },
  ];
}

function buildViews(): { id: SettingsView; label: string }[] {
  return [
    { id: 'common', label: t`常用` },
    { id: 'all', label: t`全部` },
    { id: 'managed', label: t`组织托管` },
  ];
}

/** Haystack the env editor matches against when the search box is used. */
function buildEnvGroupText(): string {
  return t`环境变量 env environment variable 变量`;
}

export let GROUPS = buildGroups();
export let FIELDS_BY_KEY = buildFieldIndex();
export let FIELD_LABELS = buildFieldLabels();
export let SCOPES = buildScopes();
export let VIEWS = buildViews();
export let ENV_GROUP_TEXT = buildEnvGroupText();
i18n.on('change', () => {
  GROUPS = buildGroups();
  FIELDS_BY_KEY = buildFieldIndex();
  FIELD_LABELS = buildFieldLabels();
  SCOPES = buildScopes();
  VIEWS = buildViews();
  ENV_GROUP_TEXT = buildEnvGroupText();
});
