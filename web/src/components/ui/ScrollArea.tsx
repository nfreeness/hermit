import { forwardRef, type ComponentProps } from 'react';

type Props = ComponentProps<'div'> & {
  /** 8px scrollbar for menus and fields; content panes keep the 10px default. */
  size?: 'md' | 'sm';
  /** With `scroll="reserve"`, reserve both inline gutters so centered content keeps its optical centre. */
  align?: 'start' | 'center';
  /** Which axis scrolls. Horizontal-only areas do not reserve a vertical gutter. */
  axis?: 'y' | 'both' | 'x';
  /**
   * Gutter policy. `reserve` keeps the bar's width reserved because the content
   * changes while the area is open; `auto` lets a fixed-height list use the
   * space; `hidden` scrolls without showing a bar. On `axis="x"` the gutter is
   * always `auto`; `hidden` still hides the horizontal bar.
   */
  scroll?: 'reserve' | 'auto' | 'hidden';
};

/**
 * The one scroll container. It owns both the scrollbar width tier and the
 * gutter reservation, so pages never decide whether to add `scrollbar-gutter`.
 * The visual contract lives in `styles/scroll-area.css`.
 */
export const ScrollArea = forwardRef<HTMLDivElement, Props>(function ScrollArea(
  { size = 'md', align = 'start', axis = 'y', scroll = 'reserve', className, ...rest },
  ref,
) {
  const classes = ['hm-scroll'];
  if (size === 'sm') classes.push('hm-scroll-sm');
  if (axis === 'both') classes.push('hm-scroll-both');
  if (axis === 'x') {
    // A horizontal scroller must never reserve a vertical gutter, but it can
    // still hide its bar when the strip should scroll without a visible track.
    classes.push('hm-scroll-x');
    if (scroll === 'hidden') classes.push('hm-scroll-hidden');
  } else if (scroll === 'reserve') {
    classes.push(align === 'center' ? 'hm-scroll-center' : 'hm-scroll-reserve');
  } else {
    classes.push(scroll === 'auto' ? 'hm-scroll-auto' : 'hm-scroll-hidden');
  }
  if (className) classes.push(className);
  return <div ref={ref} className={classes.join(' ')} {...rest} />;
});
