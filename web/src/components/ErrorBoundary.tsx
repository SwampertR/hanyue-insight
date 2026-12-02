import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  scope?: string;
  resetKey?: string;
  onReset?: () => void;
}

interface State {
  hasError: boolean;
  message: string;
}

/**
 * React 渲染错误边界：防止单个子模块数据异常或第三方图表报错导致全站白屏/黑屏。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || '页面渲染遇到异常，请刷新或重试。',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (typeof console !== 'undefined') {
      console.error(`[ErrorBoundary:${this.props.scope || 'root'}]`, error, info.componentStack);
    }
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: '' });
    }
  }

  private handleRetry = () => {
    this.setState({ hasError: false, message: '' });
    this.props.onReset?.();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        style={{
          margin: '28px auto',
          maxWidth: 460,
          padding: '22px 20px',
          borderRadius: 16,
          border: '1px solid rgba(251, 113, 133, 0.35)',
          background: 'rgba(15, 23, 42, 0.78)',
          color: '#E2E8F0',
          textAlign: 'center',
        }}
      >
        <h3 style={{ margin: '0 0 8px', fontSize: 16, fontWeight: 600 }}>
          {this.props.scope ? `${this.props.scope} 加载异常` : '页面暂时遇到渲染异常'}
        </h3>
        <p style={{ margin: '0 0 16px', fontSize: 13, color: '#94A3B8', lineHeight: 1.55, wordBreak: 'break-word' }}>
          {this.state.message}
        </p>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={this.handleRetry}
            style={{
              padding: '8px 16px',
              borderRadius: 10,
              border: '1px solid rgba(94, 234, 212, 0.45)',
              background: 'rgba(20, 184, 166, 0.16)',
              color: '#CCFBF1',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            重试当前视图
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: '8px 16px',
              borderRadius: 10,
              border: '1px solid rgba(148, 163, 184, 0.28)',
              background: 'transparent',
              color: '#CBD5E1',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            刷新页面
          </button>
        </div>
      </div>
    );
  }
}
