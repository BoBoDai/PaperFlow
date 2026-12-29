import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  THEME_KEY,
  cycleTheme,
  loadTheme,
  saveTheme,
} from '../src/lib/theme.ts';

describe('theme helpers', () => {
  it('cycles through system -> light -> dark -> paper -> system', () => {
    assert.equal(cycleTheme('system'), 'light');
    assert.equal(cycleTheme('light'), 'dark');
    assert.equal(cycleTheme('dark'), 'paper');
    assert.equal(cycleTheme('paper'), 'system');
  });

  it('persists theme safely and falls back to system on invalid values', () => {
    const store = new Map<string, string>();
    const original = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });

    try {
      assert.equal(loadTheme(), 'system');
      saveTheme('paper');
      assert.equal(store.get(THEME_KEY), 'paper');
      assert.equal(loadTheme(), 'paper');

      store.set(THEME_KEY, 'neon-invalid');
      assert.equal(loadTheme(), 'system');
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: original,
      });
    }
  });
});
