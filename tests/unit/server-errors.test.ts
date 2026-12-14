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
});

test('a capability the runtime does not declare reads as a sentence, not the server payload', () => {
  // A request that bypasses a hidden entry still reaches the server; the
  // rejection must explain itself in the reader's language.
  assert.equal(errorText('compact_unsupported', 'compact unsupported'), '这个运行时不支持压缩上下文');
  assert.equal(errorText('goal_unsupported', 'goal unsupported'), '这个运行时不支持目标');
  assert.equal(errorText('goal_condition_missing', 'goal condition missing'), '请填写目标条件');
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

test('server-worded notices translate from their code', () => {
  assert.equal(errorText('goal_met', 'fallback', '测试通过'), '目标已达成：测试通过');
  assert.equal(errorText('goal_failed', 'fallback', '测试失败 · 缺少依赖'), '目标未达成：测试失败 · 缺少依赖');
  // The detail is optional; the sentence stays complete without it.
  assert.equal(errorText('goal_met', 'fallback'), '目标已达成');
});
