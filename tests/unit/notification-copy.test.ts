import assert from 'node:assert/strict';
import test from 'node:test';
import { NOTIFICATION_PREVIEW_MAX, notificationPreview } from '../../server/src/agent/notification-preview.ts';
import {
  doneNotificationBody,
  errorNotificationBody,
  externalWaitNotificationBody,
  permissionNotificationBody,
  planNotificationBody,
  questionNotificationBody,
  sessionNotificationTitle,
} from '../../web/src/notificationCopy.ts';

test('notificationPreview strips markdown and layout whitespace', () => {
  assert.equal(notificationPreview('## 标题\n\n**完成** `测试`\n- 第一项'), '标题 完成 测试 第一项');
  assert.equal(notificationPreview('   \n  '), undefined);
  assert.equal(notificationPreview(null), undefined);
});

test('notificationPreview truncates on a character boundary', () => {
  const text = '😀'.repeat(NOTIFICATION_PREVIEW_MAX);
  const preview = notificationPreview(text);
  assert.ok(preview);
  assert.equal(preview, `${'😀'.repeat(NOTIFICATION_PREVIEW_MAX / 2 - 1)}…`);
});

test('the title is the conversation name, never a fixed app name', () => {
  assert.equal(sessionNotificationTitle('  排查通知  '), '排查通知');
  assert.equal(sessionNotificationTitle(''), '未命名会话');
  assert.equal(sessionNotificationTitle(undefined), '未命名会话');
});

test('a reply preview wins the body; status is only the fallback', () => {
  assert.equal(doneNotificationBody('  已完成迁移  '), '已完成迁移');
  assert.equal(doneNotificationBody(''), '已完成');
  assert.equal(doneNotificationBody(undefined), '已完成');
});

test('needs-reply and error bodies state the action or the reason', () => {
  assert.equal(permissionNotificationBody('Bash'), '等待你允许“Bash”');
  assert.equal(questionNotificationBody(), '等待你回答');
  assert.equal(planNotificationBody(), '等待你确认计划');
  assert.equal(externalWaitNotificationBody('approval'), '外部会话正在等待你的允许');
  assert.equal(externalWaitNotificationBody('input'), '外部会话正在等待你的输入');
  assert.equal(
    errorNotificationBody('wake_timeout', 'ignored'),
    '后台任务已结束，但 Claude Code 没有继续响应，重新发送即可继续',
  );
  assert.equal(errorNotificationBody(undefined, 'boom'), 'boom');
  assert.equal(errorNotificationBody(undefined, ''), '运行失败');
});
