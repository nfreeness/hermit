import { useEffect, useState } from 'react';
import type { SessionControl, SessionControlForkPlan } from '@hermit/protocol';
import { Button } from './ui/Button';
import { Tip } from './ui/Tooltip';
import { controlIdentity, sessionHoldView, type ControlAction, type HoldActionId } from '../utils/sessionControl';

interface Props {
  control: SessionControl;
  /** The local stop/release request still waiting for a new server control. */
  pending: ControlAction | null;
  onStop: () => void;
  onRelease: () => void;
  onFork: (fork: SessionControlForkPlan) => Promise<void> | void;
}

/**
 * Replaces the composer while another writer owns the session. The dock is
 * read-only copy plus the only actions the user may take on that writer:
 * confirmed stop/release for a runtime background job, and safe fork when the
 * server published a fork plan. Confirm and processing states stay inline so
 * the surrounding transcript and goal bar never jump.
 */
export function SessionHoldDock({ control, pending, onStop, onRelease, onFork }: Props) {
  const [confirming, setConfirming] = useState<ControlAction | null>(null);
  const [forkBusy, setForkBusy] = useState(false);
  const identity = controlIdentity(control);

  useEffect(() => {
    setConfirming(null);
    setForkBusy(false);
  }, [identity]);

  useEffect(() => {
    if (pending) setConfirming(null);
  }, [pending]);

  const view = sessionHoldView(control, { confirming, pending });
  const state = pending ? 'processing' : confirming ? 'confirm' : 'main';

  const run = (id: HoldActionId) => {
    if (id === 'stop') {
      setConfirming('stop');
      return;
    }
    if (id === 'release') {
      setConfirming('release');
      return;
    }
    if (id === 'cancel') {
      setConfirming(null);
      return;
    }
    if (id === 'confirm-stop') {
      setConfirming(null);
      onStop();
      return;
    }
    if (id === 'confirm-release') {
      setConfirming(null);
      onRelease();
      return;
    }
    if (id === 'fork') {
      const fork = view.fork;
      if (!fork || forkBusy) return;
      setForkBusy(true);
      void Promise.resolve(onFork(fork)).finally(() => setForkBusy(false));
    }
  };

  return (
    <div className="session-hold-card" data-phase={view.phase} data-state={state}>
      <div className="session-hold-copy">
        <div className="session-hold-title">{view.title}</div>
        <div className="session-hold-sub">{view.description}</div>
      </div>
      {view.actions.length > 0 && (
        <div className="session-hold-actions">
          {view.actions.map((action) => {
            const disabled = action.disabled === true || (action.id === 'fork' && forkBusy);
            const button = (
              <Button
                key={action.id}
                variant={action.variant}
                danger={action.variant === 'ghost' && action.danger === true}
                className={action.variant === 'primary' && action.danger ? 'danger-btn' : undefined}
                disabled={disabled}
                onClick={() => run(action.id)}
              >
                {action.spinner && <span className="spinner" aria-hidden="true" />}
                {action.label}
              </Button>
            );
            if (action.id === 'fork' && view.forkTooltip) {
              return (
                <Tip key={action.id} text={view.forkTooltip} side="top" wide>
                  {button}
                </Tip>
              );
            }
            return button;
          })}
        </div>
      )}
    </div>
  );
}
