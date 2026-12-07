import { MobileRootHeader } from './MobileShell';
import { ScrollArea } from '../ui/ScrollArea';
import { Skeleton } from '../ui/Skeleton';
import { t } from '@lingui/core/macro';

function MobileSkeletonList({ rows }: { rows: number }) {
  return (
    <div className="mobile-costs-skeleton-list">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index}>
          <Skeleton width={`${40 + ((index * 11) % 34)}%`} height={12} />
          <Skeleton width={`${22 + ((index * 17) % 52)}%`} height={9} />
          <Skeleton width={48} height={12} />
        </div>
      ))}
    </div>
  );
}

/** The headline and the three facts under it, before the first scan lands. */
export function MobileCostsSkeleton() {
  return (
    <div className="mobile-costs-skeleton" role="status" aria-busy="true" aria-label={t`正在统计…`}>
      <section className="mobile-costs-hero">
        <div className="mobile-costs-hero-top">
          <Skeleton width={52} height={13} />
        </div>
        <Skeleton width={172} height={34} radius={8} />
      </section>
      <div className="mobile-costs-stats">
        {[0, 1, 2].map((key) => (
          <div className="mobile-costs-stat" key={key}>
            <Skeleton width="58%" height={11} />
            <Skeleton width="76%" height={16} />
            <Skeleton width="88%" height={10} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** The sections below the quota card, shaped as the trend, the heatmap and
    the lists they will become. */
export function MobileCostsSectionsSkeleton() {
  return (
    <div className="mobile-costs-skeleton-sections" role="status" aria-busy="true" aria-label={t`正在统计…`}>
      <section className="mobile-costs-section">
        <div className="mobile-costs-section-head">
          <Skeleton width={64} height={15} />
          <Skeleton width={128} height={26} radius={8} />
        </div>
        <Skeleton width="100%" height={200} radius={8} />
      </section>
      <section className="mobile-costs-section">
        <div className="mobile-costs-section-head">
          <Skeleton width={80} height={15} />
          <Skeleton width={112} height={24} radius={8} />
        </div>
        <Skeleton width="100%" height={100} radius={6} />
      </section>
      {[0, 1, 2, 3].map((key) => (
        <section className="mobile-costs-section" key={key}>
          <div className="mobile-costs-section-head">
            <Skeleton width={key < 2 ? 56 : 44} height={15} />
            <Skeleton width={72} height={12} />
          </div>
          <MobileSkeletonList rows={5} />
        </section>
      ))}
    </div>
  );
}

/**
 * The lazy chunk's fallback. It reproduces the page frame the view will draw
 * (header and filter row), so the chunk landing does not push the skeleton
 * body down. The quota card is deliberately absent: it only renders once a
 * subscription plan arrives, and the first real frame after the chunk has no
 * such card yet.
 */
export function MobileCostsPageSkeleton() {
  return (
    <div className="mobile-costs-page mobile-costs-page-skeleton" aria-busy="true">
      <MobileRootHeader title={t`用量`} />
      <ScrollArea className="mobile-costs-scroll" data-mobile-scroll="">
        <div className="mobile-costs-body">
          <div className="mobile-costs-filters">
            <div className="mobile-costs-range">
              <Skeleton width="100%" height={40} radius={8} />
            </div>
            <div className="mobile-costs-project">
              <Skeleton width="100%" height={40} radius={8} />
            </div>
          </div>

          <MobileCostsSkeleton />

          <MobileCostsSectionsSkeleton />
        </div>
      </ScrollArea>
    </div>
  );
}
