import { ExtPageScaffold } from './ext-page';
import { MobileRootHeader } from '../mobile/MobileShell';
import { Skeleton } from '../ui/Skeleton';
import { t } from '@lingui/core/macro';

/** A module's rows before they land, in the shape that module will draw. */
export function ExtensionsSkeleton({ kind, label }: { kind: string; label: string }) {
  return (
    <ExtPageScaffold>
      <div className="ext-skeleton" role="status" aria-busy="true" aria-label={label}>
        {kind === 'hooks' ? (
          <HookRowsSkeleton />
        ) : kind === 'mcp' ? (
          <McpRowsSkeleton />
        ) : (
          [0, 1].map((group) => (
            <section className="ext-section" key={group}>
              <div className="ext-section-head">
                <Skeleton width={group === 0 ? 72 : 56} height={15} />
                <Skeleton width={44} height={12} />
              </div>
              <div className="ext-row-grid">
                {Array.from({ length: group === 0 ? 6 : 4 }, (_, index) => (
                  <article className="ext-row-card" key={index}>
                    <Skeleton width={32} height={32} radius={8} />
                    <div className="ext-row-main">
                      <Skeleton width={`${44 + ((index * 7) % 22)}%`} height={13} />
                      <Skeleton width={`${58 + ((index * 9) % 26)}%`} height={10} />
                    </div>
                    <Skeleton width={30} height={18} radius={9} />
                  </article>
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </ExtPageScaffold>
  );
}

function McpRowsSkeleton() {
  return (
    <section className="ext-section">
      <div className="ext-section-head">
        <Skeleton width={64} height={15} />
        <Skeleton width={40} height={12} />
      </div>
      <div className="ext-mcp-table">
        {Array.from({ length: 5 }, (_, index) => (
          <div className="ext-mcp-row" key={index}>
            <div className="ext-mcp-main">
              <Skeleton width={`${28 + ((index * 7) % 20)}%`} height={13} />
              <Skeleton width={`${46 + ((index * 9) % 26)}%`} height={10} />
            </div>
            <Skeleton width={30} height={18} radius={9} />
          </div>
        ))}
      </div>
    </section>
  );
}

function HookRowsSkeleton() {
  return (
    <section className="ext-section">
      <div className="ext-section-head">
        <Skeleton width={64} height={15} />
        <Skeleton width={40} height={12} />
      </div>
      <div className="ext-hook-table">
        {Array.from({ length: 5 }, (_, index) => (
          <div className="ext-hook-row" key={index}>
            <div className="ext-hook-cell">
              <Skeleton width="58%" height={12} />
            </div>
            <div className="ext-hook-cell">
              <Skeleton width="46%" height={12} />
            </div>
            <div className="ext-hook-cell">
              <Skeleton width={`${54 + ((index * 9) % 30)}%`} height={12} />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * The lazy chunk's fallback. The topbar mirrors what `ExtensionsView` shows
 * before a snapshot arrives; the fallback cannot know the remembered module,
 * so the body starts in the plugins shape and may switch once when the chunk
 * lands (hooks/mcp).
 */
export function ExtensionsPageSkeleton({ phone = false }: { phone?: boolean }) {
  return (
    <div className="extensions-view extensions-page-skeleton" aria-busy="true">
      {phone && <MobileRootHeader title={t`扩展`} />}
      <div className="ext-topbar">
        <div className="ext-topbar-inner">
          <div className={`hm-segmented${phone ? '' : ' large'} ext-tabs-skeleton`} aria-hidden="true">
            {[0, 1, 2, 3].map((index) => (
              <Skeleton
                key={index}
                width={phone ? undefined : [62, 62, 58, 64][index]}
                height={phone ? 44 : 32}
                radius={8}
              />
            ))}
          </div>
          {!phone && (
            <div className="ext-topbar-tools">
              <div className="ext-topbar-search">
                <Skeleton width={220} height={32} radius={8} />
              </div>
              <Skeleton width={28} height={28} radius={8} />
            </div>
          )}
        </div>
      </div>
      <div className="ext-body">
        <ExtensionsSkeleton kind="plugins" label={t`正在加载扩展…`} />
      </div>
    </div>
  );
}
