import './lib/polyfills';

import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import { I18nProvider } from './hooks/useI18n';
import { ThemeProvider } from './hooks/useTheme';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root mount element');

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <ThemeProvider>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ThemeProvider>
  </React.StrictMode>,
);
