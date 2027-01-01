import { useLayoutEffect } from 'react';
import type { ReactNode } from 'react';
import { MobileRootHeader } from '../mobile/MobileShell';
import { ChevronLeftIcon } from '../Icons';
import { Skeleton } from '../ui/Skeleton';
import { t } from '@lingui/core/macro';

function SettingsCardSkeleton() {
  return (
    <section className="settings-card">
      {[0, 1, 2].map((row) => (
        <div className="settings-row" key={row} aria-hidden="true">
          <Skeleton width={`${26 + ((row * 11) % 18)}%`} height={13} />
          <Skeleton width={row === 0 ? 180 : 120} height={row === 0 ? 28 : 22} radius={6} />
        </div>
      ))}
    </section>
  );
}

function MobileSettingsCards() {
  return (
    <>
      {[0, 1, 2].map((group) => (
        <section className="mobile-costs-section" key={group}>
          <div className="mobile-costs-section-head">
            <Skeleton width={72} height={15} />
          </div>
          <div className="settings-card">
            {[0, 1, 2].map((row) => (
              <div className="settings-row" key={row} aria-hidden="true">
                <Skeleton width={`${30 + ((row * 13) % 20)}%`} height={13} />
                <Skeleton width={row === 0 ? 150 : 96} height={row === 0 ? 28 : 22} radius={6} />
              </div>
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

/**
 * The lazy settings chunk's fallback. The page is mostly static controls, so
 * the skeleton only has to keep the nav and content columns in place until the
 * real section paints.
 */
export function SettingsSkeleton({
  mobile = false,
  page = null,
  onBack,
  topbar = null,
}: {
  mobile?: boolean;
  page?: string | null;
  /** The detail skeleton keeps the real back button so a cold push can leave. */
  onBack?: () => void;
  /** Desktop back control and title, rendered at the top of the nav column. */
  topbar?: ReactNode;
}) {
  // Same timing as the real page: the skeleton is already visible to the user
  // and to automation, so a passive effect can lose an Escape from this frame.
  useLayoutEffect(() => {
    if (!onBack) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onBack();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onBack]);

  if (mobile) {
    if (!page) {
      return (
        <div className="mobile-settings settings-skeleton" aria-busy="true">
          <MobileRootHeader title={t`设置`} />
          <div className="mobile-settings-scroll" data-mobile-scroll="">
            <div className="mobile-settings-index">
              {[0, 1, 2].map((group) => (
                <div className="mobile-settings-group" key={group}>
                  <div className="mobile-settings-group-label">
                    <Skeleton width={40} height={10} />
                  </div>
                  {[0, 1, 2, 3].map((row) => (
                    <div className="mobile-settings-row" key={row} aria-hidden="true">
                      <Skeleton width={19} height={19} radius={5} />
                      <span className="mobile-settings-label">
                        <Skeleton width={`${38 + ((row * 13) % 24)}%`} height={13} />
                      </span>
                      <Skeleton width={16} height={16} radius={4} />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="mobile-settings detail settings-skeleton" aria-busy="true">
        <header className="mobile-nav-head is-centered">
          <button type="button" className="mobile-head-btn" aria-label={t`返回`} onClick={onBack}>
            <ChevronLeftIcon size={22} />
          </button>
          <div className="mobile-nav-title">
            <Skeleton width={72} height={16} />
          </div>
          <div className="mobile-head-actions" />
        </header>
        <div className="mobile-settings-scroll" data-mobile-scroll="">
          <div className="mobile-settings-content">
            <MobileSettingsCards />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="settings-view settings-skeleton" aria-busy="true">
      <aside className="settings-nav">
        {topbar}
        <nav className="sidebar-scroll hm-scroll-reserve" aria-label={t`设置分类`}>
          {[0, 1].map((group) => (
            <div className="settings-nav-group" key={group}>
              <div className="settings-nav-label">
                <Skeleton width={36} height={10} />
              </div>
              {[0, 1, 2, 3].map((row) => (
                <div className="settings-nav-item" key={row} aria-hidden="true">
                  <Skeleton width={16} height={16} radius={4} />
                  <Skeleton width={`${46 + ((row * 9) % 26)}%`} height={12} />
                </div>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      <div className="settings-main">
        <div className="settings-content-header" />
        <div className="settings-content hm-scroll-reserve">
          <div className="settings-content-inner">
            <SettingsCardSkeleton />
            <SettingsCardSkeleton />
          </div>
        </div>
      </div>
    </div>
  );
}
