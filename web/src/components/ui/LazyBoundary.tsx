import { Component, Suspense } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { t } from '@lingui/core/macro';
import { Button } from './Button';

interface Props {
  /** Shown while the chunk is in flight; usually the view's own skeleton. */
  fallback: ReactNode;
  children: ReactNode;
}

interface State {
  failed: boolean;
}

/**
 * A view that loads its own chunk can fail to arrive: the link dropped, or the
 * server was rebuilt and the old hashed file is gone. Suspense does not catch
 * that rejection, and React would unmount the whole root — a white page with
 * no way back. The boundary keeps the shell and offers the only action that
 * works for a stale chunk, a reload; a later render cannot retry because
 * `lazy` caches the rejected import.
 */
export class LazyBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('lazy view failed to load', error, info.componentStack);
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <div className="center-hint is-error" role="alert">
          <span>{t`加载失败`}</span>
          <Button size="sm" onClick={() => window.location.reload()}>
            {t`刷新页面`}
          </Button>
        </div>
      );
    }
    return <Suspense fallback={this.props.fallback}>{this.props.children}</Suspense>;
  }
}
