import './mock/shims';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles.css';

// Static demo build (GitHub Pages): the whole backend runs inside this page.
if (import.meta.env.VITE_MOCK === '1') {
  const { installMockServer } = await import('./mock/mockServer');
  installMockServer();
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
