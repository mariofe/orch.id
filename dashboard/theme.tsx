import { useState } from 'react';

import { Icon } from './ui.js';

type Theme = 'system' | 'light' | 'dark';
const KEY = 'orch.id:theme';

export function loadTheme(): Theme {
  try {
    const saved =
      window.localStorage.getItem(KEY) ??
      window.localStorage.getItem('orch.ai:theme') ??
      window.localStorage.getItem('orca.ai:theme') ??
      window.localStorage.getItem('orcha:theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // The system preference still works when storage is disabled.
  }
  return 'system';
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset['theme'] = theme;
}

export function ThemeControl() {
  const [theme, setTheme] = useState(loadTheme);
  return (
    <label className="theme-control">
      <Icon name={theme === 'light' ? 'sun' : theme === 'dark' ? 'moon' : 'monitor'} size={15} />
      <select
        aria-label="Color theme"
        value={theme}
        onChange={(event) => {
          const value = event.target.value as Theme;
          setTheme(value);
          applyTheme(value);
          try {
            window.localStorage.setItem(KEY, value);
          } catch {
            // The current selection still applies to this page.
          }
        }}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}
