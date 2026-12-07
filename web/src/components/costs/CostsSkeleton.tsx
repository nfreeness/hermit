import { ScrollArea } from '../ui/ScrollArea';
import { Skeleton } from '../ui/Skeleton';
import { t } from '@lingui/core/macro';

function CostsSkeletonList({ rows }: { rows: number }) {
  return (
    <div className="costs-skeleton-list">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index}>
          <Skeleton width={`${32 + ((index * 9) % 26)}%`} height={11} />
          <Skeleton width={`${24 + ((index * 17) % 46)}%`} height={8} />
          <Skeleton width={52} height={11} />
        </div>
      ))}
    </div>
  );
}

function CostsSkeletonTable({ rows }: { rows: number }) {
  return (
    <div className="costs-skeleton-table">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index}>
          <Skeleton width="100%" height={10} />
          <Skeleton width="82%" height={10} />
          <Skeleton width="64%" height={10} />
          <Skeleton width="48%" height={10} />
        </div>
      ))}
    </div>
  );
}

/**
 * The overview's shape while the first scan runs: a bar per number and a block
 * per chart, in the cards the answer will paint. The head, filters and quota
 * card above it are already real, so only the body changes when data lands.
 */
export function CostsSkeleton() {
  return (
    <div className="costs-skeleton" role="status" aria-busy="true" aria-label={t`正在统计…`}>
      <div className="costs-cards">
        {[0, 1, 2, 3].map((key) => (
          <div className="costs-stat" key={key}>
            <div className="costs-stat-top">
              <Skeleton width="36%" height={12} />
              <Skeleton width={24} height={24} radius={6} />
            </div>
            <Skeleton width="54%" height={26} radius={6} />
            <Skeleton width="64%" height={11} />
          </div>
        ))}
      </div>

      <section className="costs-card">
        <div className="costs-card-head">
          <Skeleton width={72} height={15} />
          <Skeleton width={188} height={28} radius={8} />
        </div>
        <Skeleton width="100%" height={240} radius={8} />
      </section>

      <div className="costs-grid">
        <section className="costs-card">
          <div className="costs-card-head">
            <Skeleton width={88} height={15} />
            <Skeleton width={132} height={24} radius={8} />
          </div>
          <Skeleton width="100%" height={110} radius={6} />
        </section>
        <section className="costs-card">
          <div className="costs-card-head">
            <Skeleton width={64} height={15} />
            <Skeleton width={96} height={12} />
          </div>
          <CostsSkeletonList rows={5} />
        </section>
      </div>

      <div className="costs-grid">
        <section className="costs-card">
          <div className="costs-card-head">
            <Skeleton width={44} height={15} />
            <Skeleton width={64} height={12} />
          </div>
          <CostsSkeletonList rows={5} />
        </section>
        <section className="costs-card">
          <div className="costs-card-head">
            <Skeleton width={44} height={15} />
            <Skeleton width={64} height={12} />
          </div>
          <CostsSkeletonList rows={5} />
        </section>
      </div>

      <section className="costs-card">
        <div className="costs-card-head">
          <Skeleton width={40} height={15} />
          <Skeleton width={76} height={12} />
        </div>
        <CostsSkeletonTable rows={5} />
      </section>
    </div>
  );
}

/**
 * The lazy chunk's fallback: the page frame the view will paint, then the
 * body skeleton it already uses for its first scan. Chunk and data waits look
 * the same, so the hand-off only replaces bars with text.
 */
export function CostsPageSkeleton() {
  return (
    <div className="costs-view costs-page-skeleton" aria-busy="true">
      <ScrollArea align="center" className="costs-scroll">
        <div className="costs-inner">
          <div className="costs-head">
            <div className="costs-head-text">
              <Skeleton width={56} height={22} />
              <Skeleton width={220} height={11} />
            </div>
            <div className="costs-meta-actions">
              <Skeleton width={140} height={11} />
              <Skeleton width={28} height={28} radius={8} />
            </div>
          </div>

          <div className="costs-filters">
            <Skeleton width={300} height={32} radius={8} />
            <Skeleton width={120} height={32} radius={8} />
            <Skeleton width={112} height={32} radius={8} />
          </div>

          <CostsSkeleton />
        </div>
      </ScrollArea>
    </div>
  );
}
