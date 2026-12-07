import { ScrollArea } from '../ui/ScrollArea';
import { Skeleton } from '../ui/Skeleton';

export function RemoteBodySkeleton() {
  return (
    <div className="remote-skeleton" aria-busy="true">
      <section className="settings-card remote-status">
        <div className="remote-status-main">
          <span className="remote-skeleton-line w-30" />
          <span className="remote-skeleton-line w-60" />
        </div>
      </section>
      <section className="settings-card remote-devices">
        <div className="remote-device">
          <span className="remote-dot" data-tone="muted" />
          <div className="remote-device-text">
            <span className="remote-skeleton-line w-40" />
            <span className="remote-skeleton-line w-25" />
          </div>
        </div>
        <div className="remote-device">
          <span className="remote-dot" data-tone="muted" />
          <div className="remote-device-text">
            <span className="remote-skeleton-line w-35" />
            <span className="remote-skeleton-line w-20" />
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * The connection state before identity and devices land. It is also the lazy
 * chunk's fallback, wrapped in the page frame so the header appearing later
 * does not move the list.
 */
export function RemotePageSkeleton() {
  return (
    <div className="remote-view remote-page-skeleton" aria-busy="true">
      <ScrollArea align="center" className="remote-scroll" data-mobile-scroll="">
        <div className="remote-page">
          <header className="remote-head">
            <Skeleton width={92} height={22} />
            <Skeleton width={260} height={11} />
          </header>
          <RemoteBodySkeleton />
        </div>
      </ScrollArea>
    </div>
  );
}
