import { useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { Tip } from '../ui/Tooltip';
import { CopyAction, selectContents } from './CopyAction';
import { serveCommand, type Reachability } from './connection-state';
import { t } from '@lingui/core/macro';

interface Props {
  reach: Reachability;
  port: number;
  /** `tailscale serve` only helps when the tailnet is up on this machine. */
  canEnableHttps: boolean;
}

function CommandRow({ command }: { command: string }) {
  const ref = useRef<HTMLPreElement | null>(null);
  return (
    <div className="remote-command-row">
      <pre ref={ref} className="remote-command">
        <code>{command}</code>
      </pre>
      <CopyAction text={command} onFallbackSelect={() => selectContents(ref.current)} />
      <span className="remote-command-note">{t`在终端运行一次`}</span>
    </div>
  );
}

function StatusSkeleton() {
  return (
    <section className="settings-card remote-status" aria-busy="true">
      <div className="remote-status-main">
        <span className="remote-skeleton-line w-30" />
        <span className="remote-skeleton-line w-60" />
      </div>
    </section>
  );
}

/**
 * The page's one state line.
 *
 * Everything the old page said in three banners — "cannot reach", "HTTPS is
 * recommended", "network" — collapses into: can another device open this, and
 * if not, the single command or installation that changes that.
 *
 * 重新检测 is not here: it probes the network, so it sits in the network
 * section's header with the facts it produces.
 */
export function ReachabilityStrip({ reach, port, canEnableHttps }: Props) {
  const [showServe, setShowServe] = useState(false);
  const addressRef = useRef<HTMLElement | null>(null);

  if (reach.kind === 'loading') return <StatusSkeleton />;

  const tone =
    reach.kind === 'secure'
      ? 'success'
      : reach.kind === 'insecure'
        ? 'warning'
        : reach.kind === 'error'
          ? 'danger'
          : 'warning';

  if (reach.kind === 'error') {
    return (
      <section className="settings-card remote-status" aria-live="polite">
        <div className="remote-status-main">
          <div className="remote-status-line">
            <span className="remote-dot" data-tone="danger" />
            <span className="remote-status-title">{t`无法加载状态`}</span>
          </div>
          <p className="remote-status-detail">{reach.message}</p>
        </div>
      </section>
    );
  }

  if (reach.kind === 'public') {
    return (
      <section className="settings-card remote-status" aria-live="polite">
        <div className="remote-status-main">
          <div className="remote-status-line">
            <span className="remote-dot" data-tone={reach.probeOk ? 'success' : 'warning'} />
            <span className="remote-status-title">{reach.probeOk ? t`公网入口已配置` : t`公网入口无法确认`}</span>
            <span className="remote-chip secure">{t`公网`}</span>
          </div>
          <div className="remote-address">
            <code ref={addressRef}>{reach.origin}</code>
            <CopyAction text={reach.origin} onFallbackSelect={() => selectContents(addressRef.current)} />
          </div>
          <p className="remote-status-note">
            {reach.probeOk
              ? t`这台电脑的公网入口只接受扫码配对。`
              : t`这是上次检测到的地址，当前无法确认；扫码可能连接失败。`}
          </p>
        </div>
      </section>
    );
  }

  if (reach.kind === 'secure' || reach.kind === 'insecure') {
    const secure = reach.kind === 'secure';
    return (
      <section className="settings-card remote-status" aria-live="polite">
        <div className="remote-status-main">
          <div className="remote-status-line">
            <span className="remote-dot" data-tone={tone} />
            <span className="remote-status-title">{t`其他设备可以打开`}</span>
            {secure ? (
              <span className="remote-chip secure">HTTPS</span>
            ) : (
              <Tip text={t`不能安装到主屏幕或离线打开`} side="bottom">
                <span className="remote-chip">HTTP</span>
              </Tip>
            )}
          </div>
          <div className="remote-address">
            <code ref={addressRef}>{reach.origin}</code>
            <CopyAction text={reach.origin} onFallbackSelect={() => selectContents(addressRef.current)} />
          </div>
          {!secure && canEnableHttps && showServe && <CommandRow command={serveCommand(port)} />}
          {reach.kind === 'insecure' && reach.staleHost && showServe && (
            <p className="remote-status-note">
              {t`HTTPS 仍指向`} {reach.staleHost}
              {t`。上面的命令会为当前主机名新建一条。`}
            </p>
          )}
        </div>
        {!secure && canEnableHttps && (
          <div className="remote-status-actions">
            <Button size="sm" variant="ghost" onClick={() => setShowServe((value) => !value)}>
              {showServe ? t`收起` : t`开启 HTTPS`}
            </Button>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="settings-card remote-status" aria-live="polite">
      <div className="remote-status-main">
        <div className="remote-status-line">
          <span className="remote-dot" data-tone={tone} />
          <span className="remote-status-title">{reach.title}</span>
        </div>
        <p className="remote-status-detail">{reach.detail}</p>
        {reach.fix === 'install' && <p className="remote-status-note">{t`电脑和手机登录同一账号`}</p>}
        {reach.fix === 'open' && <p className="remote-status-note">{t`在菜单栏打开 Tailscale 并登录`}</p>}
        {reach.fix === 'serve' && <CommandRow command={serveCommand(port)} />}
      </div>
      {reach.fix === 'install' && (
        <div className="remote-status-actions">
          <a
            className="btn btn-primary"
            href="https://tailscale.com/download"
            target="_blank"
            rel="noreferrer noopener"
          >
            {t`安装 Tailscale`}
          </a>
        </div>
      )}
    </section>
  );
}
