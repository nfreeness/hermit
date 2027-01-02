import { useEffect, useRef } from 'react';
import type { ThemeFamily } from '@hermit/protocol';
import type { ResolvedTheme } from '../../theme/appearance';
import { terminalTheme } from '../../theme/terminalTheme';
import {
  disposeTerminal,
  fitTerminal,
  focusTerminal,
  getTerminal,
  markOpened,
  setTerminalFont,
  setTerminalTheme,
} from './xtermPool';

interface Props {
  terminalId: string;
  active: boolean;
  resolvedTheme: ResolvedTheme;
  themeFamily: ThemeFamily;
  codeFontSize: number;
  /** Changes when the socket reconnects, so this view hydrates again. */
  hydrationEpoch: number;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  /** The engine should attach (or recreate) the shell behind this tab. */
  onActivate?: () => void;
}

export function TerminalView({
  terminalId,
  active,
  resolvedTheme,
  themeFamily,
  codeFontSize,
  hydrationEpoch,
  onInput,
  onResize,
  onActivate,
}: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef(onInput);
  const resizeRef = useRef(onResize);
  const activateRef = useRef(onActivate);
  /**
   * The connection epoch this xterm was hydrated in. Switching tabs inside the
   * same connection must not attach again: the hidden xterm keeps receiving
   * live data, and the server buffer is capped, so replaying it would drop
   * scrollback. A remount starts at `null`; a reconnect changes the epoch.
   */
  const hydratedEpochRef = useRef<number | null>(null);
  const fontRef = useRef<number | null>(null);
  /**
   * Sizes are reported only while this tab is the visible one. A hidden tab
   * mounts with a zero-height host, and pushing its fitted (or clamped) size
   * would resize the live PTY of a shell running behind another tab.
   */
  const activeRef = useRef(active);
  inputRef.current = onInput;
  resizeRef.current = onResize;
  activateRef.current = onActivate;
  activeRef.current = active;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const { term } = getTerminal(terminalId, codeFontSize);
    // The pool outlives the panel, so a reopened tab may still carry the font
    // size from before the setting changed; apply it before the first fit.
    setTerminalFont(terminalId, codeFontSize);
    fontRef.current = codeFontSize;
    if (!term.element) term.open(host);
    markOpened(terminalId);
    setTerminalTheme(terminalId, terminalTheme(resolvedTheme));
    const dataSub = term.onData((data) => inputRef.current(data));
    // xterm fires this for every fit/re-measure. Gate it on visibility so a
    // hidden tab's layout never drives the PTY of the shell behind it.
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (activeRef.current) resizeRef.current(cols, rows);
    });
    const timerRef: { current: number | null } = { current: null };
    const observer = new ResizeObserver(() => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        const size = fitTerminal(terminalId);
        if (size) resizeRef.current(size.cols, size.rows);
      }, 60);
    });
    observer.observe(host);

    const frame = window.requestAnimationFrame(() => {
      if (!activeRef.current) return;
      // The shell body can also be zero-height while the panel is collapsed,
      // so use the shared fit guard instead of fitting blindly: a clamped
      // one-row size must never reach a live PTY.
      const size = fitTerminal(terminalId);
      if (size) resizeRef.current(size.cols, size.rows);
      term.focus();
    });

    return () => {
      window.cancelAnimationFrame(frame);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      observer.disconnect();
      dataSub.dispose();
      resizeSub.dispose();
      // xterm's `open()` ignores a second call once it has rendered, so an
      // xterm whose host was unmounted (a conversation switch) cannot be
      // re-opened into the next host. Drop it; the server replays its buffer
      // on the next attach. The shell itself keeps running.
      disposeTerminal(terminalId);
    };
  }, [terminalId]);

  useEffect(() => {
    // useAppearance writes `data-theme-family` in an effect on the App (the
    // parent), and child effects run first: reading the cascade synchronously
    // here would still return the previous family's surface. The family CSS is
    // loaded asynchronously too, so `hermit:appearance` fires again once it is
    // in the cascade; re-read then instead of leaving xterm on the base palette.
    const applyTheme = () => setTerminalTheme(terminalId, terminalTheme(resolvedTheme));
    const frame = window.requestAnimationFrame(applyTheme);
    window.addEventListener('hermit:appearance', applyTheme);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('hermit:appearance', applyTheme);
    };
  }, [terminalId, resolvedTheme, themeFamily]);

  useEffect(() => {
    if (fontRef.current === codeFontSize) return;
    fontRef.current = codeFontSize;
    setTerminalFont(terminalId, codeFontSize);
    // xterm re-measures character cells when the font size changes. The host
    // box did not resize, so the ResizeObserver stays quiet and we must refit
    // ourselves or the PTY keeps the old cols/rows.
    const frame = window.requestAnimationFrame(() => {
      const size = fitTerminal(terminalId);
      if (size) resizeRef.current(size.cols, size.rows);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [terminalId, codeFontSize]);

  useEffect(() => {
    if (!active) return;
    // Attach only the first time this xterm is shown in the current socket
    // session. A tab switch leaves the hidden xterm mounted and live, so
    // attaching again would reset it and replay the server's capped buffer.
    if (hydratedEpochRef.current !== hydrationEpoch) {
      hydratedEpochRef.current = hydrationEpoch;
      activateRef.current?.();
    }
    const frame = window.requestAnimationFrame(() => {
      const size = fitTerminal(terminalId);
      if (size) resizeRef.current(size.cols, size.rows);
      focusTerminal(terminalId);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, terminalId, hydrationEpoch]);

  return <div className={`terminal-host ${active ? 'active' : ''}`} ref={hostRef} />;
}
