import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { t } from '@lingui/core/macro';
import { highlightCodeLines, highlightCodeLinesSync, type CodeToken } from '../../utils/highlight';
import type { CodeLine } from '../../utils/tool-code';

/**
 * One code surface for tool payloads: numbered lines, syntax colors from the
 * same `--syntax-*` theme the Markdown renderer uses, and a head/tail fold so a
 * long file or diff stays one scannable row. The toggle sits where the hidden
 * middle was, so it is visible without scrolling past the kept tail.
 */
export function CodeBlock({
  lines,
  lang = null,
  maxLines,
  highlightLine,
  className,
}: {
  lines: CodeLine[];
  /** Grammar id from `languageFromPath`; null renders plain monospace. */
  lang?: string | null;
  /** Lines shown before folding; omitted shows everything. */
  maxLines?: number;
  /**
   * 1-based line to emphasize and reveal. A file opened at a line shows all of
   * it: the reader wants the target in context, not a folded window.
   */
  highlightLine?: number;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const targetRef = useRef<HTMLDivElement | null>(null);
  // Highlighting arrives a moment after the text, like the Markdown renderer:
  // plain code first, colored once the grammars load. A static export awaits
  // the load first, so its first pass is already colored.
  const text = useMemo(() => lines.map((line) => line.text).join('\n'), [lines]);
  const sync = highlightCodeLinesSync(text, lang);
  const [deferred, setDeferred] = useState<CodeToken[][] | null>(null);
  const highlight = sync ?? deferred;
  useEffect(() => {
    if (sync !== null || !lang) return;
    let cancelled = false;
    void highlightCodeLines(text, lang).then((tokens) => {
      if (!cancelled) setDeferred(tokens);
    });
    return () => {
      cancelled = true;
    };
  }, [lang, sync, text]);
  const limit = highlightLine ? lines.length : (maxLines ?? lines.length);
  const hidden = Math.max(0, lines.length - limit);
  const capped = hidden > 0 && !expanded;
  const headCount = capped ? Math.ceil(limit / 2) : lines.length;
  const tailStart = capped ? lines.length - (limit - Math.ceil(limit / 2)) : lines.length;
  // A diff has signs where a file view has numbers: one narrow column, and the
  // row's own background carries the changed side.
  const diff = lines.some((line) => line.kind !== undefined);
  const digits = diff ? 1 : lines.reduce((width, line) => Math.max(width, String(line.number ?? '').length), 2);
  useLayoutEffect(() => {
    if (!highlightLine) return;
    targetRef.current?.scrollIntoView({ block: 'center' });
  }, [highlightLine, text]);
  const renderRow = (line: CodeLine, index: number) => {
    const tokens = highlight?.[index];
    // A diff row's sign takes the gutter: line numbers belong to a file view.
    const gutter =
      line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'gap' ? '' : (line.number ?? '');
    const active = line.number !== null && line.number === highlightLine;
    return (
      <div
        className={`code-line${line.kind ? ` code-line-${line.kind}` : ''}${active ? ' code-line-highlight' : ''}`}
        key={index}
        ref={active ? targetRef : undefined}
      >
        <span className="code-gutter" aria-hidden>
          {gutter}
        </span>
        <span className="code-text">
          {tokens === undefined
            ? line.text
            : tokens.map((token, tokenIndex) =>
                token.className === null ? (
                  token.text
                ) : (
                  <span className={token.className} key={tokenIndex}>
                    {token.text}
                  </span>
                ),
              )}
        </span>
      </div>
    );
  };
  return (
    <div
      className={`code-block${diff ? ' code-block-diff' : ''}${className ? ` ${className}` : ''}`}
      style={{ '--code-gutter': `${digits}ch` } as CSSProperties}
    >
      {lines.slice(0, headCount).map(renderRow)}
      {capped && (
        <button type="button" className="code-fold" aria-expanded={false} onClick={() => setExpanded(true)}>
          {t`展开 ${hidden} 行`}
        </button>
      )}
      {capped && lines.slice(tailStart).map((line, index) => renderRow(line, tailStart + index))}
      {hidden > 0 && expanded && (
        <button type="button" className="code-fold" aria-expanded onClick={() => setExpanded(false)}>
          {t`收起`}
        </button>
      )}
    </div>
  );
}
