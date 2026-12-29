import { Component, Suspense, type ReactNode } from 'react';

class ContentErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="deferred-content-state">
      <p role="alert">暂时无法显示这里的内容。可以切换到其他入口，或重新载入工作台。</p>
      <button type="button" className="button" onClick={() => window.location.reload()}>重新载入工作台</button>
    </div>;
  }
}

export function DeferredContent({ loading, children }: { loading: string; children: ReactNode }) {
  return <ContentErrorBoundary>
    <Suspense fallback={<p className="deferred-content-state" role="status">{loading}</p>}>
      {children}
    </Suspense>
  </ContentErrorBoundary>;
}
