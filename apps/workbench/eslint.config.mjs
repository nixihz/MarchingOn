import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    name: 'marchingon/node',
    files: ['server/**/*.mjs', 'scripts/**/*.mjs', 'eslint.config.mjs'],
    languageOptions: {
      ecmaVersion: 2025,
      sourceType: 'module',
      globals: globals.nodeBuiltin,
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': ['error', { ignoreRestSiblings: true }],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    name: 'marchingon/browser-verification-callbacks',
    files: ['server/browser-scenarios.mjs'],
    languageOptions: {
      // 该文件内的页面观测回调由 Playwright 在浏览器执行。
      globals: { document: 'readonly', window: 'readonly' },
    },
  },
];
