import { useState } from 'react';
import type { NotificationPreferences } from '@hermit/protocol';
import { BellIcon } from '../Icons';
import { Button } from '../ui/Button';
import { SettingSwitch } from './SettingSwitch';
import {
  notificationCapability,
  notificationPermission,
  openNotificationSettings,
  requestNotificationPermission,
  sendTestNotification,
  type TestNotificationResult,
} from '../../notify';
import { t } from '@lingui/core/macro';

interface Props {
  notifications: NotificationPreferences;
  onChange: (patch: Partial<NotificationPreferences>) => void;
}

function describeTestResult(result: TestNotificationResult): string {
  let text: string;
  if (result.capability === 'unsupported') {
    text = result.sounded ? t`已播放提示音。当前平台没有系统通知。` : t`当前平台没有系统通知。`;
  } else if (!result.system && !result.fallback) {
    text = result.sounded
      ? t`已播放提示音。系统通知已关闭，不会弹出。`
      : t`没有可用的测试通道，请打开提示音或系统通知。`;
  } else if (result.fallback) {
    text = t`系统通知不可用或失败，已尝试浏览器通知`;
  } else if (result.showed) {
    text = t`已交给系统通知。若 Hermit 在前台，macOS 可能只显示在通知中心。`;
  } else {
    text = t`系统通知没有确认已显示`;
  }
  if (result.error) text += t`（${result.error}）`;
  if (result.appId !== 'browser' && !result.packaged) {
    text += t` 开发版使用 Electron 身份，系统通知权限独立于正式版。`;
  }
  return text;
}

export function NotificationsSection({ notifications, onChange }: Props) {
  const capability = notificationCapability();
  const systemCapable = capability !== 'unsupported';
  const [permission, setPermission] = useState(() => notificationPermission());
  const [testResult, setTestResult] = useState<TestNotificationResult | null>(null);

  const granted = permission === 'granted' || permission === 'desktop';

  /** Ask inside the click that needs it: browsers require a user gesture. */
  const ensurePermission = async (): Promise<boolean> => {
    if (granted) return true;
    if (!systemCapable) return false;
    const result = await requestNotificationPermission();
    setPermission(result);
    return result === 'granted' || result === 'desktop';
  };

  const toggleSystem = async (next: boolean) => {
    if (next && !(await ensurePermission())) return;
    onChange({ system: next });
  };

  const runTest = async () => {
    // A sound-only test must not raise a permission prompt: the user turned the
    // system channel off on purpose, and the chime does not need it.
    if (systemCapable && notifications.system && !(await ensurePermission())) return;
    setTestResult(await sendTestNotification(systemCapable ? notifications : { ...notifications, system: false }));
  };

  // Denied is worth explaining even when the switch is off: the user just
  // tried to turn it on and saw it bounce back.
  const showPermissionHint =
    systemCapable && permission !== 'desktop' && !granted && (notifications.system || permission === 'denied');

  const testLabel = !systemCapable ? t`测试提示音` : notifications.system && !granted ? t`允许并测试` : t`发送测试通知`;
  // On a platform without a system channel only the chime is left to test.
  const canTest = systemCapable ? notifications.sound || notifications.system : notifications.sound;

  return (
    <div className="settings-section">
      <header className="settings-section-head">
        <h2>{t`通知`}</h2>
        <p>{t`完成、需要回答或失败时提醒；离开 Hermit 后才弹系统通知。`}</p>
      </header>

      <h3 className="settings-subhead">{t`提醒方式`}</h3>
      <div className="settings-card">
        <SettingSwitch
          checked={notifications.sound}
          label={t`提示音`}
          description={t`完成、需要回答、失败各有不同的短音。`}
          onChange={(next) => onChange({ sound: next })}
        />
        {systemCapable && (
          <SettingSwitch
            checked={notifications.system}
            label={t`系统通知`}
            description={t`窗口不在前台时，通过系统通知中心提醒。`}
            onChange={(next) => void toggleSystem(next)}
          />
        )}
      </div>

      <h3 className="settings-subhead">{t`提醒事件`}</h3>
      <div className="settings-card">
        <SettingSwitch
          checked={notifications.needsReply}
          label={t`待处理`}
          description={t`权限请求、计划确认和提问。`}
          onChange={(next) => onChange({ needsReply: next })}
        />
        <SettingSwitch
          checked={notifications.done}
          label={t`完成通知`}
          description={t`一轮正常结束时提醒，包括外部终端和 Claude Desktop 的运行。`}
          onChange={(next) => onChange({ done: next })}
        />
        <SettingSwitch
          checked={notifications.errors}
          label={t`运行失败`}
          description={t`一轮以报错结束时提醒；主动停止不算失败。`}
          onChange={(next) => onChange({ errors: next })}
        />
      </div>

      {showPermissionHint && (
        <div className="settings-hint" role="status">
          <BellIcon size={14} />
          <span>
            {permission === 'denied'
              ? t`浏览器已拒绝通知权限，请在地址栏的站点设置中重新允许。`
              : t`浏览器尚未获得通知权限。允许后系统通知才会弹出。`}
          </span>
          {permission === 'default' && (
            <Button variant="ghost" size="sm" onClick={() => void ensurePermission()}>
              {t`允许`}
            </Button>
          )}
        </div>
      )}

      <div className="settings-actions">
        <Button variant="ghost" size="sm" disabled={!canTest} onClick={() => void runTest()}>
          {testLabel}
        </Button>
        <span className="settings-actions-note">
          {!systemCapable
            ? t`当前平台没有系统通知，只能测试提示音。`
            : !canTest
              ? t`打开“提示音”或“系统通知”后可测试。`
              : permission === 'desktop'
                ? t`点击系统通知可直接跳到对应会话。`
                : t`浏览器通知需要保持页面打开；桌面应用可在后台提醒。`}
        </span>
      </div>

      {testResult && (
        <div className="settings-hint" role="status">
          <BellIcon size={14} />
          <span>{describeTestResult(testResult)}</span>
          {permission === 'desktop' && (!testResult.showed || testResult.error) && (
            <Button variant="ghost" size="sm" onClick={() => void openNotificationSettings()}>
              {t`打开系统设置`}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
