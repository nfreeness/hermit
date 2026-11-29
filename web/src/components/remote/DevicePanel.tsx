import type { DeviceInfo } from '../../api';
import { Button } from '../ui/Button';
import { Tip } from '../ui/Tooltip';
import { CheckIcon, PencilIcon, PlusIcon, RefreshIcon, TrashIcon, WarningIcon, XIcon } from '../Icons';
import { dateOf, deviceName, identityLine, stateOf } from './device-format';
import { t } from '@lingui/core/macro';

interface Props {
  devices: DeviceInfo[] | null;
  count: number;
  online: number;
  error: string | null;
  canAdd: boolean;
  flashDeviceId: string | null;
  editingId: string | null;
  editLabel: string;
  savingLabel: boolean;
  onAdd: () => void;
  onEditLabel: (value: string) => void;
  onStartRename: (device: DeviceInfo) => void;
  onCancelRename: () => void;
  onSaveRename: () => void;
  onRevoke: (device: DeviceInfo) => void;
  onRetry: () => void;
}

function DeviceRowsSkeleton() {
  return (
    <div className="remote-device" aria-hidden="true">
      <span className="remote-dot" data-tone="muted" />
      <div className="remote-device-text">
        <span className="remote-skeleton-line w-40" />
        <span className="remote-skeleton-line w-25" />
      </div>
    </div>
  );
}

/**
 * The owner's device keys. Rows carry one state signal — a dot plus the last
 * seen time — instead of a badge and a sentence saying the same thing.
 */
export function DevicePanel({
  devices,
  count,
  online,
  error,
  canAdd,
  flashDeviceId,
  editingId,
  editLabel,
  savingLabel,
  onAdd,
  onEditLabel,
  onStartRename,
  onCancelRename,
  onSaveRename,
  onRevoke,
  onRetry,
}: Props) {
  return (
    <section className="remote-devices-section">
      <div className="remote-section-head">
        <h2 className="remote-section-title">{t`已配对设备`}</h2>
        <span className="remote-count">
          {t`${count} 台`}
          {count > 0 ? t` · ${online} 台在线` : ''}
        </span>
        <Button variant="primary" onClick={onAdd} disabled={!canAdd}>
          <PlusIcon size={14} />
          {t`配对设备`}
        </Button>
      </div>

      <div className="settings-card remote-devices">
        {error && (
          <div className="remote-device remote-device-error">
            <WarningIcon size={15} />
            <span className="remote-device-text">
              {t`无法加载设备列表：`}
              {error}
            </span>
            <Button variant="ghost" size="sm" onClick={onRetry}>
              <RefreshIcon size={14} />
              {t`重试`}
            </Button>
          </div>
        )}

        {/* A failed refresh does not erase the last known list: the error row
            is added above it, and the next broadcast read fills it in again. */}
        {!error && devices === null && (
          <>
            <DeviceRowsSkeleton />
            <DeviceRowsSkeleton />
          </>
        )}

        {!error && devices?.length === 0 && (
          <div className="remote-empty">
            <span>{t`暂无已配对设备`}</span>
            {!canAdd && <span className="remote-empty-note">{t`先修复上面的连接问题`}</span>}
          </div>
        )}

        {devices?.map((device) => {
          const identity = identityLine(device);
          const state = stateOf(device);
          const editing = editingId === device.id;
          return (
            <div
              className="remote-device"
              key={device.id}
              data-device-id={device.id}
              data-flash={flashDeviceId === device.id ? 'true' : undefined}
            >
              <span className="remote-dot" data-tone={state.tone} aria-hidden="true" />
              {editing ? (
                <form
                  className="remote-device-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    onSaveRename();
                  }}
                >
                  <input
                    className="hm-input"
                    value={editLabel}
                    maxLength={40}
                    onChange={(event) => onEditLabel(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') onCancelRename();
                    }}
                    aria-label={t`设备名`}
                    autoFocus
                  />
                  <Button variant="icon" type="submit" disabled={savingLabel || !editLabel.trim()} aria-label={t`保存`}>
                    <CheckIcon size={15} />
                  </Button>
                  <Button variant="icon" onClick={onCancelRename} aria-label={t`取消`}>
                    <XIcon size={15} />
                  </Button>
                </form>
              ) : (
                <>
                  <div className="remote-device-text">
                    <span className="remote-device-name">{deviceName(device)}</span>
                    <Tip
                      text={t`${identity ? `${identity} · ` : ''}添加于 ${dateOf(device.createdAt)}`}
                      side="top"
                      wide
                    >
                      <span className="remote-device-meta">{identity || t`添加于 ${dateOf(device.createdAt)}`}</span>
                    </Tip>
                  </div>
                  <span className="remote-device-state">{state.label}</span>
                  <div className="remote-device-actions">
                    <Tip text={t`重命名`} side="bottom">
                      <Button
                        variant="icon"
                        onClick={() => onStartRename(device)}
                        aria-label={t`重命名 ${deviceName(device)}`}
                      >
                        <PencilIcon size={14} />
                      </Button>
                    </Tip>
                    <Tip text={t`解除配对`} side="bottom">
                      <Button
                        variant="icon"
                        className="remote-revoke"
                        onClick={() => onRevoke(device)}
                        aria-label={t`解除与 ${deviceName(device)} 的配对`}
                      >
                        <TrashIcon size={14} />
                      </Button>
                    </Tip>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
