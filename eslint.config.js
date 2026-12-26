import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  { ignores: ['dist/**', 'release/**'] },
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommended],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['src/ui/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  { files: ['**/*.mjs', 'eslint.config.js'], languageOptions: { globals: globals.node } },
  {
    files: ['tests/firefox.mjs', 'tests/live.mjs'],
    languageOptions: {
      globals: {
        browser: 'readonly',
        chrome: 'readonly',
        document: 'readonly',
        gBrowser: 'readonly',
        getComputedStyle: 'readonly',
        location: 'readonly',
        Services: 'readonly',
        WebSocket: 'readonly',
        window: 'readonly',
      },
    },
  },
  {
    files: ['tests/leaks.mjs'],
    languageOptions: { globals: { ...globals.browser, chrome: 'readonly' } },
  },
  {
    files: ['tests/extension.mjs'],
    languageOptions: {
      globals: {
        chrome: 'readonly',
        Worker: 'readonly',
        document: 'readonly',
        requestAnimationFrame: 'readonly',
        history: 'readonly',
        getComputedStyle: 'readonly',
        XMLHttpRequest: 'readonly',
        WebSocket: 'readonly',
        MessageEvent: 'readonly',
      },
    },
  },
);
