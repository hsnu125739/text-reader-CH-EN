import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * 最外層錯誤邊界：子樹 render／lifecycle 拋錯時顯示可重試的錯誤畫面，
 * 避免整頁白畫面。重試僅重置邊界狀態重新 render 子樹；若錯誤來自
 * 已損壞的本機資料，重試仍失敗時使用者可重新載入頁面。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('ErrorBoundary caught an error:', error, info.componentStack);
  }

  private handleRetry = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="app-status-page">
        <section className="app-status-card" role="alert" aria-labelledby="error-boundary-title">
          <h1 id="error-boundary-title" className="app-status-title">發生未預期的錯誤</h1>
          <p className="field-hint">
            畫面載入失敗，您的書架資料仍保存在本機。請先重試；若持續發生，請重新載入頁面。
          </p>
          {error.message && <p className="app-status-detail">{error.message}</p>}
          <div className="app-status-actions">
            <button type="button" className="btn btn-primary" onClick={this.handleRetry}>
              重試
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => window.location.reload()}
            >
              重新載入
            </button>
          </div>
        </section>
      </main>
    );
  }
}
