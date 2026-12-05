import { useId } from 'react';

export type HarnessLogoVariant = 'mono' | 'brand';

// Claude Code's pixel face, split into its silhouette and the two eye holes.
// The solid mark fills both with `fillRule="evenodd"`.
const CLAUDE_FACE =
  'M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949z';
const CLAUDE_EYES = 'M6 10.949h1.488V8.102H6v2.847zM16.51 10.949H18V8.102h-1.49v2.847z';
const CLAUDE_BRAND =
  'M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z';

// Codex's flower outline and the `>_` prompt. The prompt starts at absolute
// (12.546, 13.909) — after the outline's end point plus the original relative
// offset — so the glyphs sit in the middle of the flower.
const CODEX_OUTLINE =
  'M9.064 3.344a4.6 4.6 0 0 1 2.285-.312q1.5.173 2.673 1.275.016.015.037.021a.1.1 0 0 0 .043 0 4.55 4.55 0 0 1 3.046.275l.047.022.116.057a4.58 4.58 0 0 1 2.188 2.399q.313.765.315 1.595a4.2 4.2 0 0 1-.134 1.223.12.12 0 0 0 .03.115q.89.91 1.183 2.17.433 2.138-.887 3.854l-.136.166a4.55 4.55 0 0 1-2.201 1.388.12.12 0 0 0-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838q-1.78-.009-3.157-1.302a.11.11 0 0 0-.105-.024c-.388.125-.78.143-1.204.138a4.44 4.44 0 0 1-1.945-.466 4.54 4.54 0 0 1-1.61-1.335c-.152-.202-.303-.392-.414-.617a6 6 0 0 1-.37-.961 4.6 4.6 0 0 1-.014-2.298.1.1 0 0 0 .006-.056.1.1 0 0 0-.027-.048 4.5 4.5 0 0 1-1.034-1.651 3.9 3.9 0 0 1-.251-1.192 5.2 5.2 0 0 1 .141-1.6Q3.659 7.92 5.086 6.97q.318-.212.601-.33a6 6 0 0 1 .646-.227.1.1 0 0 0 .065-.066 4.5 4.5 0 0 1 .829-1.615 4.54 4.54 0 0 1 1.837-1.388';
const CODEX_PROMPT =
  'M12.546 13.909a.637.637 0 0 0 0 1.272h3.636a.637.637 0 1 0 0-1.272zM8.462 9.23a.637.637 0 0 0-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 1 0 1.095.649l1.454-2.455a.64.64 0 0 0 .005-.64z';
const CODEX_BRAND =
  'M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z';

/**
 * The mark a runtime is recognised by. Known runtimes draw their own product
 * logo; a runtime with no mark yet gets a neutral terminal glyph, never
 * another runtime's logo. `label` makes it a labelled image; without one it is
 * decorative beside text that already names the runtime.
 *
 * Two treatments:
 * - `mono` (default) paints one colour through `currentColor`, so list rows,
 *   active states and running tints can colour the mark with the surrounding
 *   text. Claude's face becomes a hollow outline: the stroke is clipped to the
 *   inside of the face, which keeps the four pixel feet separate (a centred
 *   stroke would close their 1.487-unit gaps), and the solid mark's eye holes
 *   are filled back in. Codex keeps its outline glyph with a heavier prompt.
 * - `brand` keeps the fixed product colours for the places where the runtime
 *   is the subject rather than a row: the model picker, the extensions runtime
 *   picker, and the usage source filter.
 *   Brand colours are identity assets, identical across themes, and ignore
 *   `currentColor`; they are an intentional exception to the token system.
 */
export function HarnessLogo({
  source,
  size = 14,
  label,
  variant = 'mono',
  className = '',
}: {
  source: string;
  size?: number;
  label?: string;
  variant?: HarnessLogoVariant;
  className?: string;
}) {
  // Colons are legal in ids but awkward inside `url(#…)`; strip them.
  const markId = useId().replace(/:/g, '');
  const shared = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    className: `harness-logo${className ? ` ${className}` : ''}`,
    role: label ? ('img' as const) : undefined,
    'aria-label': label,
    'aria-hidden': label ? undefined : true,
    focusable: 'false' as const,
  };

  if (source === 'claude-code') {
    if (variant === 'brand') {
      return (
        <svg {...shared}>
          <title>{label ?? 'Claude Code'}</title>
          <path clipRule="evenodd" d={CLAUDE_BRAND} fill="#D97757" fillRule="evenodd" />
        </svg>
      );
    }

    // The clip keeps only the inner half of the stroke, so the face reads as a
    // 1.8-unit ring while the teeth gaps stay open.
    const clipId = `claude-clip-${markId}`;
    return (
      <svg {...shared}>
        <title>{label ?? 'Claude Code'}</title>
        <defs>
          <clipPath id={clipId}>
            <path d={CLAUDE_FACE} />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clipId})`}>
          <path d={CLAUDE_FACE} fill="none" stroke="currentColor" strokeWidth={3.6} strokeLinejoin="miter" />
        </g>
        <path d={CLAUDE_EYES} fill="currentColor" />
      </svg>
    );
  }

  if (source === 'codex') {
    if (variant === 'brand') {
      const gradientId = `codex-gradient-${markId}`;
      return (
        <svg {...shared}>
          <title>{label ?? 'Codex'}</title>
          <defs>
            <linearGradient id={gradientId} x1="12" x2="12" y1="3" y2="21" gradientUnits="userSpaceOnUse">
              <stop stopColor="#B1A7FF" />
              <stop offset=".5" stopColor="#7A9DFF" />
              <stop offset="1" stopColor="#3941FF" />
            </linearGradient>
          </defs>
          <path d={CODEX_BRAND} fill={`url(#${gradientId})`} />
        </svg>
      );
    }

    return (
      <svg {...shared}>
        <title>{label ?? 'Codex'}</title>
        <g transform="translate(12 12) scale(1.1) translate(-12 -12)">
          <path
            d={`${CODEX_OUTLINE}z`}
            fill="none"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeWidth={size <= 14 ? 2 : 1.6}
          />
          <path d={CODEX_PROMPT} fill="currentColor" stroke="currentColor" strokeLinejoin="round" strokeWidth={0.5} />
        </g>
      </svg>
    );
  }

  // A runtime with no mark yet gets a plain terminal prompt, never another
  // runtime's logo. It has no brand treatment either.
  return (
    <svg
      {...shared}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <title>{label ?? source}</title>
      <path d="M3 5.3 5.9 8 3 10.7M8.4 11h4.4" />
    </svg>
  );
}
