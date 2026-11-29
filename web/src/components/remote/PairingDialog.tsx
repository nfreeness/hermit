import { useEffect, useRef, useState } from 'react';
import * as QRCode from 'qrcode';
import type { PairingCode } from '../../api';
import { pairUrlFor } from '../../pair-link';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { CheckIcon, RefreshIcon, XIcon } from '../Icons';
import type { PairingPhase } from './useRemoteConnection';
import { t } from '@lingui/core/macro';

interface Props {
  open: boolean;
  phase: PairingPhase;
  code: PairingCode | null;
  origin: string | undefined;
  remaining: number;
  busy: boolean;
  error: string | null;
  lanHttp: boolean;
  pairedLabel: string | null;
  onClose: () => void;
  onRegenerate: () => void;
}

/**
 * qrcode's canvas renderer only accepts opaque hex colours, while the theme
 * tokens are often rgba(). Composite the colour over its background on a 1×1
 * canvas and return `#rrggbb`.
 */
function flattenColor(color: string, base: string): string {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return color;
    context.fillStyle = base;
    context.fillRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return `#${[r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
  } catch {
    return color;
  }
}

/**
 * Pairing is a short, focused task: show a code, wait for a phone, close.
 * Keeping it on the page pushed the device list around and mixed the QR with
 * prose; a dialog owns the moment and can leave with an animation.
 */
export function PairingDialog({
  open,
  phase,
  code,
  origin,
  remaining,
  busy,
  error,
  lanHttp,
  pairedLabel,
  onClose,
  onRegenerate,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [qrError, setQrError] = useState(false);

  const pairUrl = pairUrlFor(origin, code);

  // One drawing per code. The ink tokens are constant across themes, so a
  // theme switch does not need a redraw.
  useEffect(() => {
    if (!open || !pairUrl) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const styles = getComputedStyle(document.documentElement);
    // Classic dark-modules-on-light code in every theme: phone cameras are
    // unreliable with an inverted QR, so this deliberately ignores the
    // surface/text tokens and uses the constant ink tokens instead.
    const light = flattenColor(styles.getPropertyValue('--preview-ink-dark').trim() || '#ffffff', '#ffffff');
    const dark = flattenColor(styles.getPropertyValue('--preview-ink-light').trim() || '#000000', light);
    try {
      void QRCode.toCanvas(canvas, pairUrl, {
        width: 216,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark, light },
      }).then(
        () => setQrError(false),
        () => setQrError(true),
      );
    } catch {
      setQrError(true);
    }
  }, [open, pairUrl]);

  if (!open) return null;

  const total = code ? Math.max(1, (Date.parse(code.expiresAt) - Date.parse(code.createdAt)) / 1000) : 300;
  const progress = code ? Math.max(0, Math.min(100, (remaining / total) * 100)) : 0;
  const expired = remaining === 0;
  const success = phase === 'success' || phase === 'closing';
  const closing = phase === 'closing';

  return (
    <Dialog
      label={t`配对设备`}
      className={`remote-pair-dialog hm-scroll-reserve${closing ? ' is-closing' : ''}`}
      scrimClassName={`remote-pair-scrim${closing ? ' is-closing' : ''}`}
      onClose={onClose}
    >
      <div className="remote-pair-head">
        <h2>{t`配对设备`}</h2>
        <Button variant="icon" onClick={onClose} disabled={closing} aria-label={t`关闭`}>
          <XIcon size={17} />
        </Button>
      </div>

      {success ? (
        <div className="remote-pair-success" aria-live="polite">
          <CheckIcon size={30} />
          <p>{pairedLabel ? t`已连接“${pairedLabel}”` : t`已连接`}</p>
        </div>
      ) : error && !code ? (
        <div className="remote-pair-error">
          <p className="remote-pair-error-title">{t`无法生成配对码`}</p>
          <p className="remote-pair-note">{error}</p>
        </div>
      ) : !code ? (
        <div className="remote-pair-body" aria-busy="true">
          <div className="remote-skeleton-line w-45" />
          <div className="remote-skeleton-line w-30" />
        </div>
      ) : (
        <div className="remote-pair-body">
          <div className="remote-pair-qr">
            <canvas ref={canvasRef} role="img" aria-label={t`配对二维码`} />
          </div>
          <div className="remote-pair-info">
            <p className="remote-pair-note">{t`用手机 App 扫描二维码连接。`}</p>
            <div className={`remote-pair-code${expired ? ' is-expired' : ''}`} aria-live="polite">
              {code.formatted}
            </div>
            <div className="remote-pair-progress">
              <span style={{ width: `${progress}%` }} />
            </div>
            <p className="remote-pair-note">{expired ? t`已过期` : t`${remaining} 秒内有效，仅可使用一次`}</p>
            {code.secretRequired && (
              <p className="remote-pair-warn">{t`公网入口已开启，必须扫描二维码；6 位码不能单独使用。`}</p>
            )}
            {qrError && (
              <p className="remote-pair-note">
                {code.secretRequired
                  ? t`二维码生成失败，请重新生成；公网入口开启时无法手动输入。`
                  : t`二维码生成失败，请手动输入配对码`}
              </p>
            )}
            {error && (
              <p className="remote-pair-warn">
                {t`无法生成新配对码：`}
                {error}
              </p>
            )}
            {lanHttp && <p className="remote-pair-warn">{t`局域网 HTTP 下配对码和令牌会明文传输`}</p>}
          </div>
        </div>
      )}

      {!success && (
        <div className="remote-pair-actions">
          <Button variant={expired || error ? 'primary' : 'ghost'} onClick={onRegenerate} disabled={busy}>
            <RefreshIcon size={14} />
            {busy ? t`生成中…` : expired || error ? t`重新生成` : t`换一个`}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t`关闭`}
          </Button>
        </div>
      )}
    </Dialog>
  );
}
