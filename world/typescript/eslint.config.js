import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import prettierConfig from 'eslint-config-prettier'

// The package is its own base path: ESLint 9 ignores any file outside the
// directory holding the config that selected it. The rule set is the untyped
// one on purpose -- typescript/'s strictTypeChecked presets are calibrated for
// the published packages, and the older fakes here would answer with hundreds
// of findings that have nothing to do with what a fake serves.
export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/generated/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  prettierConfig,
)
