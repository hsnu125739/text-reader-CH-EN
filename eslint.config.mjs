// ESLint flat config (S0 toolchain).
//
// Layer boundaries enforced here (verified clean when introduced, so `error`):
//   - web/src/core/**       must not import react / react-dom / components
//   - web/src/parsers/**    must not import components / db
//   - web/src/components/** must not import parsers directly
//     (components go through core/pipeline instead)
//
// Deliberate exclusions:
//   - web/src/parsers/pdf.ts is excluded from lint entirely. It is a
//     long-debugged parser that must not be touched for style fixes;
//     it remains covered by typecheck and tests.
//   - corpus/ holds fixture data (no code to lint).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      'corpus/**',
      // See header: do not lint (and do not edit) the PDF parser for lint.
      'web/src/parsers/pdf.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      // Warn, not error: some effects intentionally omit deps (see the
      // per-site eslint-disable comments where that is the case).
      'react-hooks/exhaustive-deps': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    files: ['web/src/core/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react/*', 'react-dom', 'react-dom/*'],
              message:
                'core/ must stay framework-free: do not import react/react-dom from core.',
            },
            {
              group: ['**/components/**', '../components/*', '../../components/*'],
              message:
                'core/ must not import components/ (dependency direction is components -> core).',
            },
          ],
        },
      ],
      // no-restricted-imports does not cover dynamic import(); close that hole.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression[source.value=/^(react|react-dom)([/]|$)/]',
          message:
            'core/ must stay framework-free: do not import react/react-dom from core.',
        },
        {
          selector: 'ImportExpression[source.value=/[/]components[/]/]',
          message:
            'core/ must not import components/ (dependency direction is components -> core).',
        },
      ],
    },
  },
  {
    files: ['web/src/parsers/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/components/**', '../components/*', '../../components/*'],
              message: 'parsers/ must not import components/.',
            },
            {
              group: ['**/db/**', '../db/*', '../../db/*'],
              message:
                'parsers/ must not import db/ (persistence belongs to core/pipeline and db/).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression[source.value=/[/]components[/]/]',
          message: 'parsers/ must not import components/.',
        },
        {
          selector: 'ImportExpression[source.value=/[/]db[/]/]',
          message:
            'parsers/ must not import db/ (persistence belongs to core/pipeline and db/).',
        },
      ],
    },
  },
  {
    files: ['web/src/components/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/parsers/**', '../parsers/*', '../../parsers/*'],
              message:
                'components/ must not import parsers/ directly; go through core/pipeline.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression[source.value=/[/]parsers[/]/]',
          message:
            'components/ must not import parsers/ directly; go through core/pipeline.',
        },
      ],
    },
  },
);
