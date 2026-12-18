import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { applyAgentLink } from './api';
import './index.css';

class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-[100dvh] bg-[#050507] text-zinc-100 flex items-center justify-center p-6">
          <div className="onyx-card max-w-md w-full p-6 space-y-4">
            <h1 className="text-lg font-bold text-white">OneWiFi Console Recovery</h1>
            <p className="text-sm text-red-400 font-mono break-words">{this.state.error.message}</p>
            <button onClick={() => window.location.reload()} className="btn-onyx-primary w-full">
              Reload Console
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

applyAgentLink();
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </React.StrictMode>
);
