import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, getToken, setToken } from './api';
import { Brand } from './components/Brand';
import { isMobileApp, openMobileConnect, saveTokenToNative } from './mobile';
import { serverOrigin } from './serverBase';
import { parsePairSearch, shouldAutoSubmit } from './pair-link';
import { t } from '@lingui/core/macro';

/**
 * Read the link once and drop both parts from the address bar before the first
 * paint: the code is short-lived and the secret is the second factor, but
 * neither should sit in history or a screenshot. Same handoff as the
 * `?token=` link, with a much smaller credential.
 */
function takePairFromUrl(): { code: string; secret: string | null } {
  const params = new URLSearchParams(location.search);
  const link = parsePairSearch(location.search);
  if (params.has('code') || params.has('k')) {
    params.delete('code');
    params.delete('k');
    const query = params.toString();
    history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}`);
  }
  return link;
}

type Phase = 'idle' | 'pairing' | 'done' | 'error';

/**
 * The browser's pairing entry point: a scanned QR link is exchanged for this
 * device's own key. A bare `/pair` visit accepts the six-digit code shown on
 * the computer, so a browser without a camera can still pair; the app pairs
 * natively and never loads this page.
 */
export function PairPage() {
  const initial = useRef<{ code: string; secret: string | null } | null>(null);
  if (initial.current === null) initial.current = takePairFromUrl();
  const link = initial.current;
  /** A typed code is the only way in when the link carries no code. */
  const [typed, setTyped] = useState('');

  const [phase, setPhase] = useState<Phase>('idle');
  const [message, setMessage] = useState('');
  /** Stable server code for the failure, so the next step never parses copy. */
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  /** Set only when the browser could not store the key it was just issued. */
  const [unsavedToken, setUnsavedToken] = useState<string | null>(null);
  const app = isMobileApp();
  const started = useRef(false);
  /**
   * A scanned link is explicit and replaces the key even when this browser has
   * one; a bare code is typed, so an existing key waits for a click instead of
   * being swapped silently.
   */
  const autoSubmit = Boolean(
    link?.code &&
      shouldAutoSubmit({
        code: link.code,
        secret: link.secret,
        alreadyConnected: Boolean(getToken()),
      }),
  );
  const needsConfirm = Boolean(link?.code) && !autoSubmit;

  const submit = useCallback(async (code: string, secret: string | null) => {
    if (started.current) return;
    started.current = true;
    setPhase('pairing');
    setMessage('');
    setErrorCode(null);
    try {
      const result = await api.pair(code, secret);
      // The device is created and the code is spent by now; this response is
      // the only copy of its key. If storage refuses it (quota, storage
      // blocked in a private window), show it instead of losing it.
      const stored = setToken(result.token);
      // `setToken` mirrors to native when it succeeds; a browser storage
      // refusal must not also lose the token for the app.
      if (!stored) saveTokenToNative(serverOrigin(), result.token);
      if (!stored) setUnsavedToken(result.token);
      setLabel(result.device.label);
      setPhase('done');
      if (stored) window.setTimeout(() => location.replace('/'), 900);
    } catch (failure) {
      started.current = false;
      setPhase('error');
      const timedOut = failure instanceof DOMException && failure.name === 'TimeoutError';
      setMessage(
        timedOut ? t`连接超时，请检查网络后重试。` : failure instanceof Error ? failure.message : String(failure),
      );
      const code = failure instanceof ApiError ? failure.body?.code : undefined;
      setErrorCode(typeof code === 'string' ? code : null);
    }
  }, []);

  const retry = useCallback(() => {
    if (link?.code) {
      void submit(link.code, link.secret);
      return;
    }
    const parsed = parsePairSearch(`?code=${encodeURIComponent(typed)}`);
    if (parsed.code) void submit(parsed.code, null);
  }, [link, submit, typed]);

  useEffect(() => {
    // Only a link that should replace or add this browser's key is submitted
    // on load; a typed code and a link that needs confirmation wait for a click.
    if (!link?.code || !autoSubmit) return;
    void submit(link.code, link.secret);
  }, [link, autoSubmit, submit]);

  return (
    <div className="gate">
      <div className="desktop-drag-strip" aria-hidden />
      <div className="gate-card">
        <Brand className="gate-brand" />
        {phase === 'done' ? (
          <>
            <h1>{t`已连接`}</h1>
            <p>
              {t`这台设备现在有自己的访问令牌：`}
              <strong>{label || t`设备`}</strong>
              {t`。`}
              {unsavedToken ? (
                <>
                  <span className="gate-hint">{t`浏览器没能自动保存它。请把这把令牌记下来，下次进入时粘贴：`}</span>
                  <code>{unsavedToken}</code>
                </>
              ) : (
                <span className="gate-hint">{t`正在进入 Hermit…`}</span>
              )}
            </p>
          </>
        ) : (
          <>
            <h1>{t`配对这台设备`}</h1>
            {link?.code ? (
              <p>
                {t`正在用二维码里的配对信息连接这台设备。`}
                <span className="gate-hint">{t`配对码 5 分钟内有效，仅可使用一次。`}</span>
              </p>
            ) : (
              <p>
                {t`在电脑上打开 Hermit 的“远程连接”，点“配对设备”，输入那里显示的 6 位配对码；也可以用手机扫描二维码。`}
              </p>
            )}
            {needsConfirm && link?.code && (
              <>
                <p className="gate-hint">{t`这台浏览器已经连接过。继续会用新的配对替换当前的访问令牌。`}</p>
                <button
                  type="button"
                  className="btn-primary gate-pair-link"
                  onClick={() => void submit(link.code, link.secret)}
                >
                  {t`替换并连接`}
                </button>
              </>
            )}
            {!link?.code && (
              <form
                className="gate-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const parsed = parsePairSearch(`?code=${encodeURIComponent(typed)}`);
                  if (!parsed.code || phase === 'pairing') return;
                  void submit(parsed.code, null);
                }}
              >
                <input
                  className="hm-input pair-code"
                  value={typed}
                  onChange={(event) => setTyped(event.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder={t`6 位配对码`}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  spellCheck={false}
                  autoFocus
                />
                <button className="btn-primary" type="submit">
                  {t`连接`}
                </button>
              </form>
            )}
            {app && (
              <button type="button" className="btn-primary gate-pair-link" onClick={openMobileConnect}>
                {t`打开扫码连接`}
              </button>
            )}
            {phase === 'pairing' && <p className="gate-hint">{t`正在连接…`}</p>}
            {phase === 'error' && message && (
              <>
                <p className="pair-error" role="alert">
                  {message}
                  {/* One uniform reason per failure; the next step is always a new code. */}
                  {errorCode === 'pair_code_invalid' && t`，请在电脑上重新生成二维码后再扫描。`}
                  {errorCode === 'pair_secret_required' && t`，公网入口开启时 6 位码不能单独使用，请改用二维码。`}
                  {errorCode === 'device_limit' && t`，请先在电脑上解除不用的设备后再重试。`}
                </p>
                {link?.code && errorCode !== 'pair_code_invalid' && errorCode !== 'pair_secret_required' && (
                  <button type="button" className="btn-ghost gate-pair-link" onClick={retry}>
                    {t`重试`}
                  </button>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
