import js from '@eslint/js';
import hooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import ts from 'typescript-eslint';

export default ts.config(
  { ignores: ['dist', 'node_modules'] },
  js.configs.recommended,
  ...ts.configs.recommended,
  { files: ['client/src/**/*.{ts,tsx}'], ...hooks.configs.flat.recommended, languageOptions: { globals: globals.browser } },
  { files: ['scripts/**/*.mjs', 'server/**/*.ts'], languageOptions: { globals: globals.node } },
  // Database rows and JSON payloads are dynamic; inputs are validated with zod at the API boundary.
  { rules: { '@typescript-eslint/no-explicit-any': 'off', '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }] } },
);
