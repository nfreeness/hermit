import { useEffect, useState } from 'react';
import type { AgentBackend, SkillContent } from '@hermit/protocol';
import { api } from '../../api';
import { ScrollArea } from '../ui/ScrollArea';
import { Markdown } from '../Markdown';
import { t } from '@lingui/core/macro';
import { errorMessage, stripFrontmatter } from './shared';

/**
 * The SKILL.md text both runtimes' detail views render. Fetching and state
 * live here so the Claude and Codex dialogs only describe their own fields.
 */
export function useSkillContent(backend: AgentBackend, path: string, cwd: string | null) {
  const [content, setContent] = useState<SkillContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setContent(null);
    setError(null);
    api
      .skillContent(backend, path, cwd)
      .then((next) => {
        if (!cancelled) setContent(next);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessage(cause, t`加载失败`));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [backend, path, cwd]);

  return { content, error, loading };
}

/** The scrollable Markdown body; a long file keeps its truncation footer. */
export function SkillContentPreview({ content, error, loading }: ReturnType<typeof useSkillContent>) {
  return (
    <ScrollArea axis="both" className="ext-skill-preview">
      {loading ? (
        <div className="costs-loading">
          <span className="costs-spinner" />
          {t`正在加载 SKILL.md…`}
        </div>
      ) : error ? (
        <div className="costs-error" role="alert">
          <span>{error}</span>
        </div>
      ) : content ? (
        <Markdown text={stripFrontmatter(content.content)} />
      ) : null}
    </ScrollArea>
  );
}
