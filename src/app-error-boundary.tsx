import { Component, type ReactNode } from 'react';

export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { console.error('A interface não pôde ser exibida. Recarregue a página.'); }
  render() {
    if (this.state.failed) return <div className="login-layout"><section className="login-card" role="alert">
      <h1>Não foi possível carregar a tela</h1>
      <button className="button primary" onClick={() => window.location.reload()}>Recarregar</button>
    </section></div>;
    return this.props.children;
  }
}
