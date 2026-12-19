import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';
import {
  extractQrEntryContextFromUrl,
  savePendingQrEntryContextAsync,
} from './utils/pwaEntryContext';

if (typeof window !== 'undefined') {
  const initialQrContext = extractQrEntryContextFromUrl(
    window.location.search,
    window.location.pathname
  );
  if (initialQrContext) {
    void savePendingQrEntryContextAsync(initialQrContext);
  }

  if ('serviceWorker' in navigator) {
    registerSW({
      immediate: true,
    });
  }
}

createRoot(document.getElementById('root')!).render(<App />);
