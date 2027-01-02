import assert from 'node:assert/strict';
import test from 'node:test';
import { errorText } from '../../web/src/i18n/server-errors.ts';

test('known server codes replace the fallback with the localized message', () => {
  assert.equal(errorText('project_required', 'fallback'), '请选择一个已添加的项目');
  assert.equal(errorText('session_missing', 'fallback'), '会话不存在');
  assert.equal(errorText('terminal_missing', 'fallback'), '终端不存在或无权访问');
  assert.equal(
    errorText('pair_secret_required', 'fallback'),
    '公网入口开启期间请用电脑上的二维码重新配对；6 位码不能单独使用',
  );
  // The server uses this code for "this runtime does not run that mode"; the
  // translated sentence must say the same thing, not "unknown mode".
  assert.equal(errorText('permission_mode_unknown', 'fallback'), '这个运行时不支持该权限模式');
  assert.equal(errorText('server_unreachable', 'fallback'), '无法连接 Hermit 服务，请稍后重试');
});

test('a capability the runtime does not declare reads as a sentence, not the server payload', () => {
  // A request that bypasses a hidden entry still reaches the server; the
  // rejection must explain itself in the reader's language.
  assert.equal(errorText('compact_unsupported', 'compact unsupported'), '这个运行时不支持压缩上下文');
  assert.equal(errorText('goal_unsupported', 'goal unsupported'), '这个运行时不支持目标');
  assert.equal(errorText('goal_condition_missing', 'goal condition missing'), '请填写目标条件');
  assert.equal(
    errorText('goal_budget_limited', 'goal budget limited'),
    '目标已达到 token 预算上限，无法继续；请清除目标后重新创建',
  );
  assert.equal(errorText('goal_usage_limited', 'goal usage limited'), '目标受使用额度限制，暂时无法继续');
  assert.equal(errorText('goal_blocked', 'goal blocked'), '目标处于受阻状态，运行时没有恢复它');
  assert.equal(errorText('goal_resume_refused', 'goal resume refused'), '目标未能恢复为进行中状态');
  assert.equal(errorText('edit_resend_unsupported', 'edit resend unsupported'), '这个运行时不支持编辑重发');
  assert.equal(errorText('session_backend_unsupported', 'backend unsupported'), '当前会话的运行时不支持此操作');
});

test('unknown, missing and non-string codes keep the server text', () => {
  assert.equal(errorText('not_a_real_code', '服务端原文'), '服务端原文');
  assert.equal(errorText(undefined, '服务端原文'), '服务端原文');
  assert.equal(errorText(42, '服务端原文'), '服务端原文');
  assert.equal(errorText(null, '服务端原文'), '服务端原文');
});

test('detail-aware codes keep the dynamic part of the server message', () => {
  assert.equal(
    errorText('settings_write_failed', 'fallback', 'EACCES: permission denied'),
    '写入设置失败：EACCES: permission denied',
  );
  assert.equal(errorText('queue_start_failed', 'fallback', 'cwd not registered'), '队列启动失败：cwd not registered');
  assert.equal(errorText('execution_failed', 'fallback', 'error_max_turns'), '执行失败（error_max_turns）');
  // Without a detail the same code still reads as a complete sentence.
  assert.equal(errorText('settings_write_failed', 'fallback'), '写入设置失败');
});

test('detail on a code that has no detail sentence is ignored', () => {
  assert.equal(errorText('session_missing', 'fallback', 'session 123'), '会话不存在');
});

test('session control codes localize to the exact control copy', () => {
  assert.equal(errorText('session_busy', 'fallback'), '外部会话正在使用该会话，请等外部会话结束后再试');
  assert.equal(errorText('session_controlled', 'fallback'), '会话正在被占用，暂时不能在这里继续。');
  assert.equal(errorText('session_state_unknown', 'fallback'), '暂时无法确认会话状态，请稍后再试。');
  assert.equal(errorText('session_fork_unavailable', 'fallback'), '当前没有可分叉的已完成对话。');
  assert.equal(errorText('session_fork_changed', 'fallback'), '会话状态已变化，请确认后再分叉。');
  assert.equal(errorText('session_job_state_changed', 'fallback'), '任务状态已变化，请查看最新状态后重试。');
  assert.equal(
    errorText('session_background_dirty', 'fallback'),
    '任务工作区还有未提交改动，先提交或暂存后再停止或释放。',
  );
  assert.equal(errorText('session_background_action_failed', 'fallback'), '操作没有完成，请稍后重试。');
  // The legacy code stays mapped for older servers.
  assert.equal(errorText('session_background_owned', 'fallback'), '会话正在被后台任务占用，暂时不能在这里继续。');
});

test('server-worded notices translate from their code', () => {
  assert.equal(errorText('goal_met', 'fallback', '测试通过'), '目标已达成：测试通过');
  assert.equal(errorText('goal_failed', 'fallback', '测试失败 · 缺少依赖'), '目标未达成：测试失败 · 缺少依赖');
  // The detail is optional; the sentence stays complete without it.
  assert.equal(errorText('goal_met', 'fallback'), '目标已达成');
  assert.equal(errorText('peer_message_expired', 'fallback'), '其他会话的消息已过期，未送达');
  assert.equal(errorText('peer_message_expired', 'fallback', 'hermit-34'), '来自 hermit-34 的消息已过期，未送达');
  assert.equal(
    errorText('peer_message_held_mode', 'fallback', 'hermit-34'),
    '来自 hermit-34 的消息因权限模式不同被暂存，尚未送达',
  );
  assert.equal(
    errorText('peer_message_held_no_mode', 'fallback', 'hermit-34'),
    '来自 hermit-34 的消息因发送方未声明权限模式被暂存，尚未送达',
  );
  assert.equal(errorText('peer_message_held_setting', 'fallback'), '其他会话的消息因跨会话消息设置被暂存，尚未送达');
  assert.equal(errorText('peer_message_held', 'fallback', 'hermit-34'), '来自 hermit-34 的消息已被暂存，尚未送达');
  assert.equal(errorText('peer_delivery_expired', 'fallback'), '跨会话消息未送达：未获批准，已过期');
  assert.equal(
    errorText('peer_delivery_expired', 'fallback', '@peer-project-d3'),
    '发给 @peer-project-d3 的跨会话消息未送达：未获批准，已过期',
  );
  assert.equal(
    errorText('peer_delivery_denied', 'fallback', '@peer-project-d3'),
    '发给 @peer-project-d3 的跨会话消息未送达：对方用户已拒绝',
  );
  assert.equal(errorText('peer_delivery_refused', 'fallback'), '跨会话消息未送达：对方会话不接收跨会话消息');
  assert.equal(
    errorText('peer_delivery_dropped', 'fallback', '@peer-project-d3'),
    '发给 @peer-project-d3 的跨会话消息未送达：对方会话已丢弃',
  );
  assert.equal(errorText('peer_delivery_failed', 'fallback'), '跨会话消息未送达');
});

test('file_search_busy is a known code and follows the active locale', () => {
  assert.equal(errorText('file_search_busy', 'fallback'), '文件搜索繁忙，请稍后重试');
  const scope = globalThis as typeof globalThis & { __linguiTestTranslate?: (message: string) => string };
  const previous = scope.__linguiTestTranslate;
  try {
    scope.__linguiTestTranslate = (message) =>
      message === '文件搜索繁忙，请稍后重试' ? 'File search is busy, please retry later' : message;
    assert.equal(errorText('file_search_busy', 'fallback'), 'File search is busy, please retry later');
  } finally {
    if (previous === undefined) delete scope.__linguiTestTranslate;
    else scope.__linguiTestTranslate = previous;
  }
});
