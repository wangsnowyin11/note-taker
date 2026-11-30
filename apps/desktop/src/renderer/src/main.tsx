import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiProvider } from './api';
import { App } from './App';
import { OverlayApp } from './overlay/OverlayApp';
import './styles.css';

// One page, two views: the main process opens the compact overlay window on `#overlay`.
const isOverlay = window.location.hash === '#overlay';
if (isOverlay) document.documentElement.dataset.window = 'overlay';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ApiProvider value={window.noteTaker}>{isOverlay ? <OverlayApp /> : <App />}</ApiProvider>
  </StrictMode>,
);
