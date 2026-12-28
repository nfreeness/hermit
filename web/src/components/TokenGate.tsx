import { t } from '@lingui/core/macro';
import { useEffect, useState } from 'react';
import { setToken } from '../api';
import { isDesktopShell } from '../desktop';
import { isDevBuild } from '../env';
import { isMobileApp, openMobileConnect } from '../mobile';
import { serverUrl } from '../serverBase';
import { Brand } from './Brand';

/**
 * Three audiences land here, and each has one obvious way in:
 * - the desktop shell, which should have received the token on launch;
 * - a browser on this machine, which can read the owner key;
 * - another device, which cannot read the file and must pair.
 * Pairing is hidden for the first two on purpose: it would swap the owner key
 * for a device key and move key management into the browser.
 *
 * Until the server confirms the source is remote, this shows the local form.
 * The other default would offer pairing to the owner who opened their own
 * LAN/tailnet URL, and taking it replaces the owner key.
 */
export function TokenGate({ onSubmit }: { onSubmit: () => void }) {
  const [value, setValue] = useState('');
  const [local, setLocal] = useState<boolean | null>(null);
  /**
   * With a public entry on, the MagicDNS URL on this very machine is treated as
   * remote (it shares its Host with Funnel 443). That is correct for auth, but
   * the owner deserves a way back to the local-only form.
   */
  const [publicMode, setPublicMode] = useState(false);
  /** The server's real listener port; `location.port` is 443 behind a public entry. */
  const [serverPort, setServerPort] = useState<number | null>(null);
  /** The browser refused to store the key, so reconnecting would loop. */
  const [storeError, setStoreError] = useState(false);
  const desktop = isDesktopShell;

  // The browser cannot see the address the server saw: opening the advertised
  // LAN/tailnet URL on the owner's machine must not look like another device
  // and steer the owner into pairing (which would replace the owner key).
  // Right after a restart the host allow-list may not be seeded yet, so a
  // failed probe is retried before falling back to the hostname guess.
  useEffect(() => {
    let cancelled = false;
    let attempts = 0;
    const probe = () => {
      fetch(serverUrl('/api/local'))
        .then((response) => (response.ok ? response.json() : null))
        .then((data: { local?: unknown; publicMode?: unknown; port?: unknown } | null) => {
          if (cancelled) return;
          if (typeof data?.local === 'boolean') {
            setLocal(data.local);
            setPublicMode(data.publicMode === true);
            if (typeof data.port === 'number' && data.port > 0) setServerPort(data.port);
            return;
          }
          if (attempts < 3) {
            attempts += 1;
            window.setTimeout(probe, 600);
          }
        })
        .catch(() => {
          if (cancelled || attempts >= 3) return;
          attempts += 1;
          window.setTimeout(probe, 600);
        });
    };
    probe();
    return () => {
      cancelled = true;
    };
  }, []);

  const app = isMobileApp();
  const remote = !desktop && (app || local === false);
  /** The dev supervisor keeps its state beside the normal one. */
  const tokenPath = isDevBuild ? '~/.hermit-ai-dev/token' : '~/.hermit-ai/token';
  const loopbackBrowser =
    location.hostname === 'localhost' ||
    location.hostname === '[::1]' ||
    location.hostname === '::1' ||
    location.hostname === '127.0.0.1' ||
    location.hostname.startsWith('127.');
  const localUrl = `http://localhost${
    serverPort !== null ? `:${serverPort}` : location.port ? `:${location.port}` : ''
  }`;

  const form = (
    <form
      className="gate-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!value.trim()) return;
        if (!setToken(value.trim())) {
          setStoreError(true);
          return;
        }
        setStoreError(false);
        onSubmit();
      }}
    >
      <input
        className="hm-input"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={t`粘贴令牌`}
        spellCheck={false}
        autoFocus
      />
      <button className={remote ? 'btn-ghost' : 'btn-primary'} type="submit">
        {t`进入`}
      </button>
    </form>
  );

  const storeFailed = storeError && (
    <p className="gate-hint">{t`浏览器没能保存令牌。允许本站使用存储后再试，否则每次刷新都要重新粘贴。`}</p>
  );

  return (
    <div className="gate">
      <div className="desktop-drag-strip" aria-hidden />
      <div className="gate-card">
        <Brand className="gate-brand" />
        <h1>{desktop ? t`需要访问令牌` : t`连接 Hermit`}</h1>

        {desktop ? (
          <p>
            {t`窗口没有拿到令牌，重新打开桌面应用通常就能恢复。令牌保存在运行 Hermit 的这台电脑上：`}
            <code>cat {tokenPath}</code>
          </p>
        ) : remote ? (
          <p>
            {app
              ? t`这台设备尚未连接。点击下方按钮扫描电脑上的二维码。`
              : t`这台设备尚未连接。在电脑上生成配对码后连接，或粘贴已有令牌。`}
          </p>
        ) : (
          <p>
            {t`粘贴本机令牌进入。它保存在运行 Hermit 的这台电脑上：`}
            <code>cat {tokenPath}</code>
          </p>
        )}

        {remote && (
          <>
            {publicMode && !loopbackBrowser && (
              <p className="gate-hint">{t`公网入口已开启；如果这是这台电脑，请改用 ${localUrl} 打开。`}</p>
            )}
            <button
              type="button"
              className="btn-primary gate-pair-link"
              onClick={() => {
                if (app) openMobileConnect();
                else location.assign('/pair');
              }}
            >
              {app ? t`扫码连接 / 更换服务器` : t`用配对码连接`}
            </button>
            <p className="gate-or">{t`或者，已经有令牌了：`}</p>
            {form}
            {storeFailed}
          </>
        )}

        {!remote && form}
        {!remote && storeFailed}
      </div>
    </div>
  );
}
