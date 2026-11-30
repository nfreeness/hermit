/**
 * A calendar range picker: the trigger shows the chosen span, the panel is a
 * month grid where the first click sets the start and the second the end.
 * Typing a date by hand is gone — a cost range is a choice between days, not a
 * string to format.
 */

import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { t } from '@lingui/core/macro';
import { getLocale } from '../../i18n/core';
import { todayKey } from '../../utils/time';
import { useOverlayBack } from '../../utils/overlayBack';
import { CalendarIcon, ChevronLeftIcon, ChevronRight } from '../Icons';
import { isInsideFloatingLayer } from './floatingLayers';
import { PopoverLayer } from './PopoverLayer';

const DAY_MS = 86_400_000;
const CELLS = 42;

function parseDay(key: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function keyOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(key: string, days: number): string {
  const ms = parseDay(key);
  return ms === null ? key : keyOf(ms + days * DAY_MS);
}

function monthStart(key: string): string {
  const ms = parseDay(key);
  if (ms === null) return key;
  const date = new Date(ms);
  return keyOf(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function shiftMonth(key: string, delta: number): string {
  const ms = parseDay(key);
  if (ms === null) return key;
  const date = new Date(ms);
  return keyOf(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + delta, 1));
}

/** The Monday on or before `key`; every column of the grid is one week. */
function mondayOf(key: string): string {
  const ms = parseDay(key);
  if (ms === null) return key;
  return keyOf(ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS);
}

function dayText(key: string, withYear: boolean): string {
  const ms = parseDay(key);
  if (ms === null) return key;
  return new Intl.DateTimeFormat(getLocale(), {
    timeZone: 'UTC',
    ...(withYear ? { year: 'numeric' } : {}),
    month: 'short',
    day: 'numeric',
  }).format(new Date(ms));
}

function rangeText(start: string, end: string): string {
  const withYear = start.slice(0, 4) !== end.slice(0, 4);
  return start === end ? dayText(start, true) : `${dayText(start, withYear)} – ${dayText(end, withYear)}`;
}

export interface DateRangePreset {
  id: string;
  label: string;
}

export function DateRangePicker({
  start,
  end,
  onChange,
  label,
  active = false,
  display,
  presets,
  presetValue,
  onPickPreset,
  footer,
}: {
  start: string;
  end: string;
  onChange: (start: string, end: string) => void;
  /** Accessible name for the trigger and the panel. */
  label: string;
  /** True while the range, not a preset, is what the page is showing. */
  active?: boolean;
  /**
   * Trigger text while a named period, not a custom range, is what the page
   * shows. The panel still edits `start`/`end`.
   */
  display?: string;
  /**
   * Quick ranges above the calendar. A page that has room for its own preset
   * strip leaves this out; a phone puts them here so the strip never scrolls.
   */
  presets?: readonly DateRangePreset[];
  presetValue?: string;
  onPickPreset?: (id: string) => void;
  /** Extra settings below the grid, such as the day-boundary time zone. */
  footer?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(() => monthStart(start));
  /** The first click of a new range; the second one commits it. */
  const [draft, setDraft] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  /** The day that owns the grid's single tab stop. */
  const [cursor, setCursor] = useState(start);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useOverlayBack(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || isInsideFloatingLayer(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Only dismiss the calendar: the page behind it owns the next Escape.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  // The panel is a body portal, so Tab from the trigger would skip it and the
  // arrow keys would do nothing. Move focus to the calendar once the popover
  // has been placed: until then it is `visibility: hidden` and focus() is a
  // no-op. The grid owns a single tab stop after that.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const grid = gridRef.current;
      if (!grid || grid.contains(document.activeElement)) return;
      grid.querySelector<HTMLButtonElement>(`[data-day="${cursor}"]`)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, cursor]);

  const toggle = () => {
    if (!open) {
      // Under a preset the stored range is just the last custom pick; opening
      // the calendar at that month would make "choose a range" start in the
      // past, so it lands on today instead.
      const from = active ? start : todayKey();
      setDraft(null);
      setHover(null);
      setView(monthStart(from));
      setCursor(from);
    }
    setOpen(!open);
  };

  const commit = (a: string, b: string) => {
    onChange(a, b);
    setOpen(false);
    setDraft(null);
    triggerRef.current?.focus();
  };

  const choose = (day: string) => {
    if (draft === null) {
      setDraft(day);
      setHover(null);
      return;
    }
    commit(day < draft ? day : draft, day < draft ? draft : day);
  };

  const focusDay = (day: string) => {
    if (day.slice(0, 7) !== view.slice(0, 7)) setView(monthStart(day));
    setCursor(day);
    // The cell may be waiting on the month change above; look it up after paint.
    requestAnimationFrame(() => {
      gridRef.current?.querySelector<HTMLButtonElement>(`[data-day="${day}"]`)?.focus();
    });
  };

  const onGridKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step =
      event.key === 'ArrowLeft'
        ? -1
        : event.key === 'ArrowRight'
          ? 1
          : event.key === 'ArrowUp'
            ? -7
            : event.key === 'ArrowDown'
              ? 7
              : null;
    if (step === null) return;
    event.preventDefault();
    focusDay(addDays(cursor, step));
  };

  // While a start is chosen, the highlight follows the pointer so the pending
  // range reads before the second click. Under a preset the committed range is
  // last custom pick, not what the page is showing, so nothing is painted until
  // the first click starts a new one.
  const anchor = draft ?? start;
  const tail = draft ? (hover ?? draft) : end;
  // ISO day keys sort lexicographically, so the pair only needs a plain compare.
  const [lo, hi] = anchor <= tail ? [anchor, tail] : [tail, anchor];
  const showRange = active || draft !== null;

  const today = todayKey();
  const gridStart = mondayOf(view);
  const cells = Array.from({ length: CELLS }, (_, index) => addDays(gridStart, index));
  const weekdays = Array.from({ length: 7 }, (_, index) =>
    new Intl.DateTimeFormat(getLocale(), { timeZone: 'UTC', weekday: 'short' }).format(
      new Date(Date.UTC(2024, 0, 1 + index)),
    ),
  );
  const monthMs = parseDay(view);
  const monthLabel =
    monthMs === null
      ? view
      : new Intl.DateTimeFormat(getLocale(), { timeZone: 'UTC', year: 'numeric', month: 'long' }).format(
          new Date(monthMs),
        );
  const month = view.slice(0, 7);

  // Changing months also moves the grid's single tab stop into the new month;
  // otherwise no cell there is focusable and arrow keys would jump back to the
  // month the cursor still points at.
  const moveMonth = (delta: number) => {
    const next = shiftMonth(view, delta);
    setView(next);
    setCursor(next);
  };

  return (
    <div className="date-range">
      <button
        ref={triggerRef}
        type="button"
        className="select-trigger date-range-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        data-active={active ? 'true' : undefined}
        onClick={toggle}
      >
        <CalendarIcon size={14} aria-hidden="true" />
        <span className="select-value">{display ?? rangeText(start, end)}</span>
      </button>
      {open && (
        <PopoverLayer
          anchor={triggerRef.current}
          placement="bottom-start"
          gap={7}
          minWidth={272}
          maxWidth={300}
          phonePlacement="floating"
          className="date-range-popover"
          role="dialog"
          aria-label={label}
          panelRef={panelRef}
          onBlur={(event) => {
            const next = event.relatedTarget as Node | null;
            if (next && (panelRef.current?.contains(next) || triggerRef.current?.contains(next))) return;
            setOpen(false);
          }}
        >
          {presets && presets.length > 0 && (
            <div className="drp-presets" role="group" aria-label={label}>
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="drp-preset"
                  aria-pressed={preset.id === presetValue}
                  onClick={() => {
                    onPickPreset?.(preset.id);
                    setOpen(false);
                    setDraft(null);
                    triggerRef.current?.focus();
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          )}
          <div className="drp-head">
            <button type="button" className="drp-nav" aria-label={t`上个月`} onClick={() => moveMonth(-1)}>
              <ChevronLeftIcon size={15} aria-hidden="true" />
            </button>
            <span className="drp-title" aria-live="polite">
              {monthLabel}
            </span>
            <button type="button" className="drp-nav" aria-label={t`下个月`} onClick={() => moveMonth(1)}>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          </div>
          <div className="drp-weekdays" aria-hidden="true">
            {weekdays.map((weekday) => (
              <span key={weekday}>{weekday}</span>
            ))}
          </div>
          <div className="drp-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
            {cells.map((day) => {
              const outside = day.slice(0, 7) !== month;
              const committedEdge = draft === null && active && (day === start || day === end);
              const draftStart = draft !== null && day === draft;
              const preview = draft !== null && hover === day && day !== draft;
              const inRange = showRange && day >= lo && day <= hi && !committedEdge && !draftStart;
              const classes = [
                'drp-day',
                outside ? 'outside' : '',
                inRange ? 'in-range' : '',
                committedEdge || draftStart ? 'edge' : '',
                preview ? 'preview' : '',
                day === today ? 'today' : '',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <button
                  key={day}
                  type="button"
                  className={classes}
                  data-day={day}
                  tabIndex={day === cursor ? 0 : -1}
                  aria-label={dayText(day, true)}
                  aria-pressed={committedEdge || draftStart}
                  aria-current={day === today ? 'date' : undefined}
                  onClick={() => choose(day)}
                  onFocus={() => setCursor(day)}
                  onPointerEnter={() => draft !== null && setHover(day)}
                >
                  {Number(day.slice(8))}
                </button>
              );
            })}
          </div>
          <div className="drp-foot">
            <span>{draft ? t`再选一天作为结束` : t`选择开始和结束日期`}</span>
          </div>
          {footer && <div className="drp-extra">{footer}</div>}
        </PopoverLayer>
      )}
    </div>
  );
}
