import type { CSSProperties } from 'react';

interface Props {
  /** CSS width; a number is pixels. */
  width?: number | string;
  /** CSS height; a number is pixels. */
  height?: number | string;
  /** CSS border-radius; a number is pixels. Defaults to a pill. */
  radius?: number | string;
  className?: string;
}

/**
 * One placeholder bar for content that has not arrived. A page composes these
 * into the shape it is about to draw, so the first real paint replaces bars
 * instead of a spinner and the layout does not move.
 *
 * The shimmer is the only cue; with reduced motion the bar stays flat.
 */
export function Skeleton({ width, height = 10, radius, className }: Props) {
  const style: CSSProperties = { width, height, borderRadius: radius };
  return <span className={className ? `hm-skeleton ${className}` : 'hm-skeleton'} style={style} aria-hidden="true" />;
}
