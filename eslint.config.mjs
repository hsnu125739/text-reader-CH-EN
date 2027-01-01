// ESLint flat config (S0 toolchain).
//
// Layer boundaries enforced here (verified clean when introduced, so `error`):
//   - web/src/core/**       must not import react / react-dom / components
//   - web/src/parsers/**    must not import components / db
//   - web/src/components/** must not import parsers directly
//     (components go through core/pipeline instead)
//   - web/src/parsers/pdf/** internal direction (pdf.ts 解構階段 6):
//     types/constants are leaves, index.ts is the root, and imports only
//     flow from higher layers to lower ones (no cycles, no same-layer
//     imports). Layers, low to high:
//       L0 types, constants
//       L1 text-join, band, font-style, structure-hints
//       L2 layout, noise, restore, heading
//       L3 extract, sample, assemble
//       root index (orchestration; the only module others must not import)
//
// Deliberate exclusions:
//   - corpus/ holds fixture data (no code to lint).
//   (The former web/src/parsers/pdf.ts lint exclusion ended with the
//   stage-6 wrap-up: the file is deleted and parsers/pdf/** is linted
//   like everything else; the moved code needed one unused type-only
//   import removed, nothing else.)
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

// Shared parsers/ boundary (components/db), reused by the pdf/** blocks
// below because flat-config rule entries replace rather than merge.
const parsersImportPatterns = [
  {
    group: ['**/components/**', '../components/*', '../../components/*'],
    message: 'parsers/ must not import components/.',
  },
  {
    group: ['**/db/**', '../db/*', '../../db/*'],
    message:
      'parsers/ must not import db/ (persistence belongs to core/pipeline and db/).',
  },
];
const parsersSyntaxSelectors = [
  {
    selector: 'ImportExpression[source.value=/[/]components[/]/]',
    message: 'parsers/ must not import components/.',
  },
  {
    selector: 'ImportExpression[source.value=/[/]db[/]/]',
    message:
      'parsers/ must not import db/ (persistence belongs to core/pipeline and db/).',
  },
];

// pdf/** internal layers (see header). A module may import only from
// strictly lower layers; same-layer, higher-layer and root (index)
// imports are banned, which also makes cycles impossible.
const pdfLayers = [
  ['types', 'constants'],
  ['text-join', 'band', 'font-style', 'structure-hints'],
  ['layout', 'noise', 'restore', 'heading'],
  ['extract', 'sample', 'assemble'],
];
const pdfLayerBlocks = pdfLayers.map((layer, level) => {
  // Same-layer siblings and every higher layer are banned. Including a
  // module's own name in its ban group is harmless (it never imports
  // itself), so one block per layer suffices.
  const banned = [...pdfLayers.slice(level).flat(), 'index'];
  const group = banned.flatMap((name) => [`./${name}`, `./${name}.ts`]);
  return {
    files: layer.map((name) => `web/src/parsers/pdf/${name}.ts`),
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...parsersImportPatterns,
            ...(level === 0
              ? [
                  {
                    group: ['./*', '../*'],
                    message:
                      'pdf/types and pdf/constants are leaves: no relative imports (only @reader/shared types / nothing).',
                  },
                ]
              : [
                  {
                    group,
                    message: `pdf/ internal direction: L${level} modules (${layer.join(', ')}) may import only lower layers; same/higher layers and index (root) are banned to keep the graph acyclic.`,
                  },
                ]),
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...parsersSyntaxSelectors,
        {
          selector:
            level === 0
              ? 'ImportExpression[source.value=/^\\./]'
              : `ImportExpression[source.value=/^\\.\\/(${banned.join('|')})(\\.ts)?$/]`,
          message:
            'pdf/ internal direction: dynamic import must follow the same layer rules as static import.',
        },
      ],
    },
  };
});

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', 'corpus/**'],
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
      'no-restricted-imports': ['error', { patterns: parsersImportPatterns }],
      'no-restricted-syntax': ['error', ...parsersSyntaxSelectors],
    },
  },
  // pdf/** internal direction (stage 6); must come after the parsers/**
  // block because these entries replace its same-named rules wholesale
  // (hence the shared parsers patterns/selectors folded in above).
  ...pdfLayerBlocks,
  {
    // Root: index may import every pdf/ submodule, but never the deleted
    // transitional shim path ('../pdf' would now resolve to itself).
    files: ['web/src/parsers/pdf/index.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...parsersImportPatterns,
            {
              group: ['../pdf', '../pdf.ts', './index', './index.ts'],
              message:
                'pdf/index.ts is the root: do not import itself or the deleted parsers/pdf.ts shim.',
            },
          ],
        },
      ],
      'no-restricted-syntax': ['error', ...parsersSyntaxSelectors],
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
