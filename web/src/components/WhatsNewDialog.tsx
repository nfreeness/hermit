import { useEffect, useState } from 'react';
import { XIcon } from './Icons';
import { Markdown } from './Markdown';
import { Button } from './ui/Button';
import { Dialog } from './ui/Dialog';
import { Tip } from './ui/Tooltip';
import { desktopBridge, type DesktopWhatsNew } from '../desktop';
import { t } from '@lingui/core/macro';

/**
 * What changed since the version this machine last ran.
 *
 * Main decides whether there is anything to show and keeps the seen marker;
 * this component only renders what it returned. The first launch on a machine
 * has no baseline, so main returns nothing and records the current version.
 */
export function WhatsNewDialog() {
  const [notes, setNotes] = useState<DesktopWhatsNew | null>(null);

  useEffect(() => {
    const bridge = desktopBridge?.whatsNew;
    if (!bridge || desktopBridge?.isPrimaryWindow === false) return;
    let cancelled = false;
    void bridge
      .get()
      .then((value) => {
        if (!cancelled && value) setNotes(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  if (!notes) return null;

  const close = (): void => {
    setNotes(null);
    void desktopBridge?.whatsNew?.dismiss();
  };

  return (
    <Dialog
      label={t`更新内容`}
      className="confirm-dialog whats-new-dialog"
      scrimClassName="confirm-scrim"
      onClose={close}
    >
      <div className="confirm-head">
        <h2>{t`更新内容`}</h2>
        <Tip text={t`关闭`} side="bottom">
          <Button variant="icon" onClick={close} aria-label={t`关闭`}>
            <XIcon size={17} />
          </Button>
        </Tip>
      </div>
      <div className="whats-new-body">
        {notes.entries.map((entry) => (
          <section key={entry.version} className="whats-new-release">
            <div className="whats-new-meta">
              <span className="whats-new-version">v{entry.version}</span>
              {entry.date && <time dateTime={entry.date}>{entry.date}</time>}
            </div>
            <Markdown text={entry.body} />
          </section>
        ))}
      </div>
      <div className="confirm-actions">
        <Button variant="primary" onClick={close}>
          {t`知道了`}
        </Button>
      </div>
    </Dialog>
  );
}
