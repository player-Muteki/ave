import React from "react";

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed)
      return (
        <main className="ave-recovery" role="alert">
          <span className="ave-wordmark">AVE</span>
          <h1>工作台遇到了问题</h1>
          <p>
            重新打开界面以连接项目后台。已保存的素材和任务不会因刷新界面而删除。
          </p>
          <button onClick={() => window.location.reload()}>
            重新连接工作台
          </button>
        </main>
      );
    return this.props.children;
  }
}
