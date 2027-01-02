import { t } from '@lingui/core/macro';
import type { NoticeCode, ServerErrorCode, TermErrorCode } from '@hermit/protocol';

/**
 * Localized text for the server's stable error codes.
 *
 * The server sends a Chinese message next to every code. That message stays the
 * fallback: an unknown code (a newer server, an older client) and any error the
 * server did not code keep rendering exactly what the server said, so this
 * table can grow without breaking older pairs.
 *
 * Codes whose server message carried dynamic information accept `detail`
 * (a parse error, a filesystem message, a CLI subtype). Codes without a
 * detail-aware sentence ignore it.
 *
 * Every entry is a thunk: `t` must run when the text is rendered, not when the
 * module loads, or switching language would keep the first locale.
 */
type Translate = (detail?: string) => string;

const serverErrors: Record<ServerErrorCode, Translate> = {
  // Requests and sessions.
  project_required: () => t`请选择一个已添加的项目`,
  project_not_registered: () => t`项目不在 Hermit 的项目列表中`,
  project_missing: () => t`项目不在主侧栏中或目录不存在`,
  project_path_invalid: () => t`项目路径必须是字符串`,
  project_merge_invalid: () => t`合并路径无效`,
  project_merge_chain: () => t`项目合并只支持一层，不能形成链`,
  project_merge_limit: () => t`项目合并数量已达上限`,
  project_merge_source_unknown: () => t`要合并的项目路径未知`,
  project_merge_target_unknown: () => t`目标项目路径未知`,
  project_merged: () => t`该项目已合并到其他项目，请先取消合并`,
  session_missing: () => t`会话不存在`,
  transcript_pool_unavailable: () => t`会话读取暂时不可用，请稍后重试`,
  transcript_pool_busy: () => t`会话读取排队已满，请稍后重试`,
  transcript_job_canceled: () => t`会话读取已取消`,
  transcript_job_failed: () => t`会话读取失败，请稍后重试`,
  transcript_changed: () => t`会话内容正在写入，请重试`,
  transcript_read_failed: () => t`会话读取失败`,
  export_format_invalid: () => t`不支持的导出格式`,
  export_failed: () => t`导出失败`,
  session_title_required: () => t`标题不能为空`,
  session_running: () => t`会话正在运行，先停止再删除`,
  session_busy: () => t`外部会话正在使用该会话，请等外部会话结束后再试`,
  /** Kept so older servers' payloads still localize; new servers emit control codes. */
  session_background_owned: () => t`会话正在被后台任务占用，暂时不能在这里继续。`,
  session_controlled: () => t`会话正在被占用，暂时不能在这里继续。`,
  session_state_unknown: () => t`暂时无法确认会话状态，请稍后再试。`,
  session_fork_unavailable: () => t`当前没有可分叉的已完成对话。`,
  session_fork_changed: () => t`会话状态已变化，请确认后再分叉。`,
  session_job_state_changed: () => t`任务状态已变化，请查看最新状态后重试。`,
  session_background_dirty: () => t`任务工作区还有未提交改动，先提交或暂存后再停止或释放。`,
  session_background_action_failed: () => t`操作没有完成，请稍后重试。`,
  session_side_question_busy: () => t`当前会话有侧边提问正在进行，请稍候`,
  session_relocating: () => t`会话正在移动，请稍后再试`,
  edit_confirming: () => t`正在确认上一次编辑生效，请稍后再试`,
  edit_confirm_failed: () => t`这次编辑没有生效，已恢复原会话`,
  session_project_missing: () => t`会话所属项目不在列表中`,
  session_stop_timeout: () => t`停止运行超时，请稍后再试`,
  session_terminal_busy: () => t`外部会话正在使用该会话，请等外部会话结束后再试`,
  waiting_episode_invalid: () => t`等待状态标识无效`,
  session_fork_failed: () => t`分叉会话失败`,
  session_rename_failed: () => t`重命名会话失败`,
  session_delete_failed: () => t`删除会话失败`,
  session_relocate_running: () => t`会话正在运行，先停止再移动`,
  session_relocate_same_project: () => t`会话已经在这个项目中`,
  session_relocate_failed: () => t`移动会话失败`,
  session_backend_unsupported: () => t`当前会话的运行时不支持此操作`,
  session_archived: () => t`归档会话不能移入分区`,
  section_missing: () => t`分区不存在，可能已在其他设备删除`,
  section_limit: () => t`分区数量已达上限`,
  section_duplicate: () => t`已有同名分区`,
  section_name_required: () => t`分区名称不能为空`,
  section_order_invalid: () => t`分区顺序已变化，请刷新后重试`,
  sidebar_limit: () => t`侧栏排序数据已达上限`,
  run_not_active: () => t`运行已结束`,
  run_resource_limit: () => t`运行占用的资源超过上限，已停止`,
  run_exists: () => t`这次运行已存在`,
  run_id_invalid: () => t`无效的运行 id`,
  queue_missing: () => t`找不到会话队列`,
  queue_start_failed: (detail) => (detail ? t`队列启动失败：${detail}` : t`队列启动失败`),
  queue_empty: () => t`队列为空或消息已失效`,
  queued_message_expired: () => t`这条排队消息已失效`,
  queued_message_required: () => t`排队消息不能为空`,
  message_required: () => t`消息不能为空`,
  question_required: () => t`问题不能为空`,
  question_expired: () => t`这个问题已失效`,
  permission_request_expired: () => t`这条权限请求已失效`,
  approval_expired: () => t`这个确认请求已失效`,
  approval_option_invalid: () => t`这个计划选项已失效`,
  permission_mode_unknown: () => t`这个运行时不支持该权限模式`,
  permission_mode_disabled: () => t`这个权限模式已被设置禁用`,
  permission_mode_not_applied: () => t`权限模式没有生效`,
  permission_mode_persist_failed: () => t`保存会话权限模式失败`,
  exit_plan_not_in_plan: () => t`当前不在计划模式`,
  model_required: () => t`模型不能为空`,
  effort_level_unknown: () => t`未知的推理等级`,
  effort_state_unknown: () => t`暂时读不到推理等级状态，请稍后重试`,
  fast_mode_state_unknown: () => t`暂时读不到快速模式状态，请稍后重试`,
  ultracode_state_unknown: () => t`暂时读不到 Ultracode 状态，请稍后重试`,
  fast_mode_invalid: () => t`快速模式必须是布尔值或 null`,
  ultracode_invalid: () => t`Ultracode 必须是布尔值或 null`,
  models_need_turn: () => t`需要先发送一轮消息才能获取模型列表`,
  task_id_invalid: () => t`无效的任务 id`,
  task_ended: () => t`这个任务已经结束`,
  task_stop_failed: () => t`停止任务失败`,
  task_stop_unsupported: () => t`这个运行时不能停止这个任务`,
  attachments_limit: () => t`一次最多附带 10 张图片`,
  attachment_ref_invalid: () => t`无效的图片引用`,
  attachment_missing: () => t`图片附件不存在，请重新上传`,
  extension_icon_missing: () => t`插件图标不存在`,

  // Runs that ended without usable text.
  runtime_start_timeout: () => t`等待运行时启动超时，请稍后重试`,
  runtime_start_failed: () => t`无法启动运行时，请检查运行时是否可用`,
  execution_failed: (detail) => (detail ? t`执行失败（${detail}）` : t`执行失败`),
  turn_no_reply: () => t`Claude Code 提前结束了请求，重新发送即可继续`,
  compact_failed: (detail) => (detail ? t`压缩上下文失败：${detail}` : t`压缩上下文失败`),
  process_ended: () => t`Claude Code 进程意外结束，本轮可能被中断，重新发送即可继续`,
  wake_timeout: () => t`后台任务已结束，但 Claude Code 没有继续响应，重新发送即可继续`,
  run_crashed: (detail) => (detail ? t`运行失败：${detail}` : t`运行失败`),
  // 当前运行时不声明对应能力，入口在服务端就被拒绝。
  edit_resend_unsupported: () => t`这个运行时不支持编辑重发`,
  edit_resend_failed: () => t`这条消息已经不在会话历史里，无法重新生成`,
  compact_unsupported: () => t`这个运行时不支持压缩上下文`,
  goal_unsupported: () => t`这个运行时不支持目标`,
  goal_condition_missing: () => t`请填写目标条件`,
  goal_attachments_unsupported: () => t`目标是完成条件，只接受文字；请先移除图片`,
  goal_session_reference_unsupported: () => t`目标条件不能引用其他会话，请改为文字描述`,
  goal_compact_busy: () => t`目标正在运行，等当前回合结束后再压缩，或先暂停目标`,
  goal_budget_limited: () => t`目标已达到 token 预算上限，无法继续；请清除目标后重新创建`,
  goal_usage_limited: () => t`目标受使用额度限制，暂时无法继续`,
  goal_blocked: () => t`目标处于受阻状态，运行时没有恢复它`,
  goal_resume_refused: () => t`目标未能恢复为进行中状态`,

  // HTTP-level failures.
  body_empty: () => t`空的请求体`,
  request_too_large: () => t`请求体过大`,
  request_malformed: () => t`请求格式错误`,
  internal_error: () => t`服务器内部错误`,
  unauthorized: () => t`未授权，请重新配对`,
  server_unreachable: () => t`无法连接 Hermit 服务，请稍后重试`,
  remote_probe_failed: () => t`无法探测远程入口`,
  upload_too_large: () => t`单次上传不能超过 20MB`,
  upload_failed: () => t`上传失败`,
  image_empty: () => t`图片为空`,
  image_too_large: () => t`单张图片不能超过 10MB`,
  image_type_unsupported: () => t`只支持 jpeg/png/gif/webp 图片`,
  local_only: () => t`只能在运行 Hermit 的这台机器上操作`,
  local_owner_required: () => t`只有运行 Hermit 的本机主人可以停止服务`,
  server_busy: () => t`还有正在运行的会话或任务，确认后才能停止服务`,
  server_draining: () => t`服务正在停止，请稍候`,
  devices_unavailable: () => t`设备列表暂时无法加载，请稍后重试`,
  devices_load_failed: () => t`加载设备列表失败`,
  device_info_load_failed: () => t`加载设备信息失败`,
  device_rename_failed: () => t`重命名设备失败`,
  device_revoke_failed: () => t`解除配对失败，请检查状态目录是否可写`,
  device_save_failed: () => t`保存设备失败，请稍后重试`,
  device_missing: () => t`设备不存在`,
  device_name_required: () => t`设备名不能为空`,
  device_limit: () => t`设备数量已达上限，请先在电脑上解除不用的设备`,
  pairing_revoke_forbidden: () => t`只能解除自己的配对，或在运行 Hermit 的这台电脑上操作`,
  pair_code_invalid: () => t`配对码无效或已过期`,
  pair_secret_required: () => t`公网入口开启期间请用电脑上的二维码重新配对；6 位码不能单独使用`,
  local_token_not_revocable: () => t`本机令牌不能撤销，只能轮换`,
  token_env_managed: () => t`令牌由 HERMIT_TOKEN 环境变量管理，请修改环境变量后重启`,
  file_outside_project: () => t`路径超出项目范围`,
  path_forbidden: () => t`该路径受保护，不能打开或预览`,
  file_unreadable: () => t`没有权限读取该文件`,
  dir_missing: () => t`目录不存在`,
  not_directory: () => t`不是目录`,
  dir_unreadable: () => t`没有权限读取该目录`,
  dir_read_failed: () => t`无法读取目录`,
  file_missing: () => t`文件不存在`,
  file_ambiguous: () => t`有多个同名文件，请用完整路径`,
  file_search_busy: () => t`文件搜索繁忙，请稍后重试`,
  open_failed: () => t`无法打开或定位文件`,
  diff_missing: () => t`该回合没有这个文件的 diff`,
  not_file: () => t`不是文件`,
  not_git_repo: () => t`不是 git 仓库`,
  settings_scope_invalid: () => t`设置范围无效`,
  settings_project_required: () => t`项目级设置需要先选择项目`,
  settings_patch_invalid: () => t`设置内容格式无效`,
  settings_empty: () => t`没有要保存的设置`,
  settings_write_failed: (detail) => (detail ? t`写入设置失败：${detail}` : t`写入设置失败`),
  settings_restore_failed: (detail) => (detail ? t`恢复失败：${detail}` : t`恢复失败`),
  settings_file_relaxed: () => t`这个文件含注释或尾逗号，Claude Code 会整份忽略。请先用原始 JSON 编辑器改成标准 JSON`,
  settings_file_unparseable: (detail) =>
    detail ? t`现有设置文件无法解析，先用原始编辑器修复：${detail}` : t`现有设置文件无法解析，先用原始编辑器修复`,
  settings_conflict: () => t`设置文件已被其他窗口或外部编辑器修改，请重新加载后再改`,
  settings_rejected: () => t`Claude Code 会丢弃这个文件里的全部设置，改动已撤销`,
  extension_type_unknown: () => t`未知的扩展类型`,
  extension_id_required: () => t`缺少扩展 id`,
  extension_backend_unknown: () => t`未知的运行时`,
  extension_action_unsupported: () => t`这个运行时不支持这项操作`,
  extension_unavailable: () => t`无法读取扩展`,
  extension_reload_failed: () => t`无法重新加载 MCP 配置`,
  plugin_id_required: () => t`缺少插件 id`,
  skill_read_failed: () => t`无法读取技能文件`,
  plugin_read_failed: () => t`无法读取插件详情`,
  extension_update_failed: () => t`无法修改扩展`,
  plugin_uninstall_failed: () => t`无法卸载插件`,
  config_version_conflict: () => t`配置文件已被外部修改，刷新后再试；这次写入没有覆盖它`,
  config_value_invalid: () => t`这个配置值不能写入`,
  config_write_failed: () => t`无法写入配置`,
  costs_range_required: () => t`自定义时段需要 start 和 end（YYYY-MM-DD）`,
  costs_source_invalid: () => t`未知的费用来源`,
  costs_unavailable: () => t`无法读取费用数据`,
  costs_summary_unavailable: () => t`费用摘要暂时不可用，请稍后重试`,
  costs_patch_required: () => t`需要 overrides 或 routes`,
  usage_unavailable: () => t`加载订阅额度失败`,
  side_question_busy: () => t`当前会话已有一个侧边提问在进行`,
  side_question_failed: (detail) => (detail ? t`侧边提问失败：${detail}` : t`侧边提问失败`),
  side_question_timeout: () => t`侧边提问超时，会话已释放，请重试`,
  side_question_unsupported: () => t`这个运行时不支持侧边提问`,
  subagent_missing: () => t`找不到这个子代理`,
  output_missing: () => t`找不到这个任务的输出`,
  row_missing: () => t`找不到这条原始记录`,
  // System prompts.
  system_prompt_unknown: () => t`提示词不存在`,
  system_prompt_builtin: () => t`内置提示词不可修改`,
  system_prompt_is_default: () => t`这是默认提示词，请先更换默认值`,
  system_prompt_too_large: () => t`单条提示词不能超过 64 KiB`,
  system_prompt_limit: () => t`提示词数量或总容量已达上限`,
  system_prompt_name_invalid: () => t`提示词名称需为 1–80 个字符`,
  system_prompt_text_empty: () => t`提示词内容不能为空`,
  system_prompt_reserved_marker: () => t`提示词包含保留标记`,
  system_prompt_store_corrupt: () => t`提示词库已损坏，已暂停编辑`,
  system_prompt_blob_write_failed: () => t`提示词文本写入失败`,
  system_prompt_blob_missing: () => t`会话的提示词文本不存在`,
  system_prompt_blob_corrupt: () => t`会话的提示词文本已损坏`,
  system_prompt_binding_write_failed: () => t`会话提示词绑定写入失败`,
  system_prompt_binding_corrupt: () => t`会话提示词绑定已损坏`,
  // Config recovery.
  config_recovery_pending: () => t`配置已被外部修改，请先处理配置恢复`,
  config_recovery_stale: () => t`配置状态已变化，请刷新后重试`,
  config_not_adoptable: () => t`当前配置无法作为外部修改保留`,
  config_backup_unavailable: (detail) =>
    detail ? t`无法保存配置备份，配置未修改：${detail}` : t`无法保存配置备份，配置未修改`,
  config_revision_limit_reached: () => t`配置修订版本已达上限，已拒绝写入`,
};

const terminalErrors: Partial<Record<TermErrorCode, Translate>> = {
  terminal_forbidden: () => t`终端不存在或无权访问`,
  terminal_missing: () => t`终端不存在或无权访问`,
  terminal_limit: () => t`终端数量已达上限`,
  terminal_limit_window: () => t`该窗口的终端数量已达上限`,
  terminal_exists: () => t`终端已存在`,
  terminal_id_invalid: () => t`无效的终端 id`,
  terminal_not_attached: () => t`请先连接终端`,
  terminal_start_failed: () => t`终端启动失败`,
  terminal_server_closing: () => t`服务正在关闭，无法新建终端`,
  input_too_large: () => t`终端输入过大`,
};

/**
 * Notices the server words itself. `detail` carries the condition (and, for a
 * failed goal, the reason), never a pre-built sentence.
 */
const noticeText: Record<NoticeCode, Translate> = {
  goal_met: (detail) => (detail ? t`目标已达成：${detail}` : t`目标已达成`),
  goal_failed: (detail) => (detail ? t`目标未达成：${detail}` : t`目标未达成`),
  peer_message_expired: (detail) => (detail ? t`来自 ${detail} 的消息已过期，未送达` : t`其他会话的消息已过期，未送达`),
  peer_message_held: (detail) =>
    detail ? t`来自 ${detail} 的消息已被暂存，尚未送达` : t`其他会话的消息已被暂存，尚未送达`,
  peer_message_held_mode: (detail) =>
    detail ? t`来自 ${detail} 的消息因权限模式不同被暂存，尚未送达` : t`其他会话的消息因权限模式不同被暂存，尚未送达`,
  peer_message_held_no_mode: (detail) =>
    detail
      ? t`来自 ${detail} 的消息因发送方未声明权限模式被暂存，尚未送达`
      : t`其他会话的消息因发送方未声明权限模式被暂存，尚未送达`,
  peer_message_held_setting: (detail) =>
    detail
      ? t`来自 ${detail} 的消息因跨会话消息设置被暂存，尚未送达`
      : t`其他会话的消息因跨会话消息设置被暂存，尚未送达`,
  peer_delivery_expired: (detail) =>
    detail ? t`发给 ${detail} 的跨会话消息未送达：未获批准，已过期` : t`跨会话消息未送达：未获批准，已过期`,
  peer_delivery_denied: (detail) =>
    detail ? t`发给 ${detail} 的跨会话消息未送达：对方用户已拒绝` : t`跨会话消息未送达：对方用户已拒绝`,
  peer_delivery_refused: (detail) =>
    detail
      ? t`发给 ${detail} 的跨会话消息未送达：对方会话不接收跨会话消息`
      : t`跨会话消息未送达：对方会话不接收跨会话消息`,
  peer_delivery_dropped: (detail) =>
    detail ? t`发给 ${detail} 的跨会话消息未送达：对方会话已丢弃` : t`跨会话消息未送达：对方会话已丢弃`,
  peer_delivery_failed: (detail) => (detail ? t`发给 ${detail} 的跨会话消息未送达` : t`跨会话消息未送达`),
};

export function errorText(code: unknown, fallback: string, detail?: string): string {
  if (typeof code !== 'string') return fallback;
  if (Object.hasOwn(serverErrors, code)) {
    return serverErrors[code as ServerErrorCode](detail);
  }
  if (Object.hasOwn(terminalErrors, code)) {
    const translate = terminalErrors[code as TermErrorCode];
    if (translate) return translate(detail);
  }
  if (Object.hasOwn(noticeText, code)) {
    return noticeText[code as NoticeCode](detail);
  }
  return fallback;
}
