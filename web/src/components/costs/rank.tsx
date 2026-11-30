/**
 * Rows for the project and model rankings. Both views draw the same list, so
 * the shape of a row (and its tags) is built once here; only the merge action
 * is desktop-only, because it opens a dialog the phone page does not have.
 */

import type { CostModelBreakdown, CostProjectSummary } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { Button } from '../ui/Button';
import { Tip } from '../ui/Tooltip';
import { LayersIcon } from '../Icons';
import { totalTokens } from './format';
import type { RankRow } from './charts';

export function buildProjectRows(
  projects: CostProjectSummary[],
  onMerge?: (source: CostProjectSummary) => void,
): RankRow[] {
  return projects.map((project) => {
    // The server owns the source rule: a project that already receives merges
    // (one hop only) or was removed from the sidebar cannot be a merge source.
    const canMerge = Boolean(onMerge) && project.canMerge;
    return {
      key: project.projectPath,
      name: project.projectName,
      tip: project.projectPath,
      tags: !project.configured ? <span className="costs-tag">{t`未添加项目`}</span> : undefined,
      tokens: totalTokens(project),
      costUsd: project.costUsd,
      action: onMerge ? (
        <Tip side="top" text={canMerge ? t`合并到项目…` : t`这个项目不能作为合并源`}>
          <span className="costs-merge-anchor">
            <Button
              variant="icon"
              size="sm"
              disabled={!canMerge}
              aria-label={t`将${project.projectName}合并到项目`}
              onClick={() => onMerge(project)}
            >
              <LayersIcon size={13} />
            </Button>
          </span>
        </Tip>
      ) : undefined,
    };
  });
}

export function buildModelRows(models: CostModelBreakdown[]): RankRow[] {
  return models.map((model) => {
    // The only caveat a row needs is money that is missing: everything else
    // (how the cost was obtained, whether the model also has messages) is
    // already visible in the two numbers next to the bar.
    const caveat = !model.priced ? (model.costUsd > 0 ? t`部分未定价` : t`未定价`) : null;
    return {
      key: model.model,
      name: model.model || t`未标注模型`,
      tip: model.model || t`未标注模型`,
      tags: caveat ? <span className="costs-tag">{caveat}</span> : undefined,
      tokens: totalTokens(model),
      costUsd: model.costUsd,
    };
  });
}

/** Biggest token spend first: the row's bar draws tokens, so the order matches it. */
export function rankByTokens<T extends { tokens: number }>(rows: T[], limit: number): T[] {
  return [...rows].sort((a, b) => b.tokens - a.tokens).slice(0, limit);
}
