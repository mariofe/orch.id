import { useState } from 'react';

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

const CHOICES = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const satisfies readonly { value: Theme; label: string }[];

export function ThemeControl() {
  const [theme, setTheme] = useState(loadTheme);
  return (
    <div className="segmented" role="radiogroup" aria-label="Color theme">
      {CHOICES.map((choice) => (
        <button
          key={choice.value}
          type="button"
          role="radio"
          aria-checked={theme === choice.value}
          onClick={() => {
            setTheme(choice.value);
            applyTheme(choice.value);
            try {
              window.localStorage.setItem(KEY, choice.value);
            } catch {
              // The current selection still applies to this page.
            }
          }}
        >
          {choice.label}
        </button>
      ))}
    </div>
  );
}
