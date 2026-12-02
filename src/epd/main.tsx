import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import EpdApp from './EpdApp';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <EpdApp />
  </StrictMode>,
);
