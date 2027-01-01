// ESLint flat config (S0 toolchain).
//
// Layer boundaries enforced here (verified clean when introduced, so `error`):
//   - web/src/core/**       must not import react / react-dom / components
//   - web/src/parsers/**    must not import components / db
//   - web/src/components/** must not import parsers directly
//     (components go through app/orchestrator instead)
//   - Clean stage internals (core/clean/predicates, core/clean/steps)
//     are not importable from app/components/hooks/adapters (M3):
//     document-layer cleaning is reached only via the core/clean facade;
//     legitimate predicate consumers are Extract pre-cleaning (parsers/**),
//     Finalize sentence splitting, Enrich, and the rule engine itself
//   - orchestrator internals (app/orchestrator/* except index facade)
//     are not importable from outside app/orchestrator (A1): the stage
//     graph/executor/routing/stages are reached only via the facade
//   - speech internals (core/speech/{lexicon,normalizer,options,
//     prepare,script,ssml-builder}) and player internals
//     (core/player/{facade,reader-player,synthesis}) are not
//     importable outside their facades (A2): UI/hooks/app reach
//     reading policy via core/speech and playback via core/player;
//     legitimate internal consumers are core/player (synthesis) and
//     core/sentences (Finalize annotation). core/speech/speech-text
//     stays a shared leaf (parsers/rule-registry pre-cleaning).
//   - session internals (app/session/{controller,types,derive,locate,locate-resolve})
//     are not importable outside app/session (A3): App/ReaderView/hooks
//     reach the reading session only via the app/session facade
//   - orchestration (app/orchestrator/**, app/import-document,
//     app/enrichment, app/enrich-subpipeline, app/persist,
//     domain/ai-decisions) must not branch on format names (M2 DoD):
//     format differences live in capabilities declarations +
//     Probe/Extract adapters only
//   - intermediate layer must not reference the persisted block type
//     (TextBlock/PersistedBlock, M5 D-S4): stage circulation is
//     Raw -> Cleaned -> Structured -> Final; the persisted shape is
//     visible only in boundary modules (domain/block-boundary,
//     core/rebuild, domain/ai-decisions, app/edit-document,
//     core/reanalyze, components, App) and parser internals
//     (Extract-internal shape, design §4.1 parser internals unchanged)
//   - repository internals (adapters/db/repository) are not importable
//     outside adapters/db (M4): storage is reached only via the grouped
//     facade stores in adapters/db/index (design §7.1)
//   - web/src/parsers/pdf/** internal direction (pdf.ts 解構階段 6):
//     types/constants are leaves, index.ts is the root, and imports only
//     flow from higher layers to lower ones (no cycles, no same-layer
//     imports). Layers, low to high:
//       L0 types, constants
//       L1 text-join, band, font-style, structure-hints, layout-policy (M4: PDF policy internalized)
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
// A2: speech/player internal modules (facade index excluded;
// speech-text is a shared leaf and stays importable).
const speechInternalModules = [
  'lexicon',
  'normalizer',
  'options',
  'prepare',
  'script',
  'ssml-builder',
];
const playerInternalModules = ['facade', 'reader-player', 'synthesis', 'preload'];
const internalImportPatterns = (dir, modules, message) => ({
  group: modules.flatMap((name) => [
    `**/${dir}/${name}`,
    `./${dir}/${name}`,
    `../${dir}/${name}`,
    `../core/${dir}/${name}`,
    `../../core/${dir}/${name}`,
  ]),
  message,
});
const speechPlayerInternalPatterns = [
  internalImportPatterns(
    'speech',
    speechInternalModules,
    'speech internals are not importable here; go through the core/speech facade (A2).',
  ),
  internalImportPatterns(
    'player',
    playerInternalModules,
    'player internals are not importable here; go through the core/player facade (A2).',
  ),
];
const speechPlayerInternalSyntaxSelectors = [
  {
    selector:
      'ImportExpression[source.value=/[/]speech[/](lexicon|normalizer|options|prepare|script|ssml-builder)$/]',
    message:
      'speech internals are not importable here; go through the core/speech facade (A2).',
  },
  {
    selector:
      'ImportExpression[source.value=/[/]player[/](facade|reader-player|synthesis|preload)$/]',
    message:
      'player internals are not importable here; go through the core/player facade (A2).',
  },
];

// A3: session internal modules (facade index excluded).
const sessionInternalModules = ['controller', 'types', 'derive', 'locate', 'locate-resolve'];
const sessionInternalPatterns = [
  {
    group: sessionInternalModules.flatMap((name) => [
      `**/app/session/${name}`,
      `./session/${name}`,
      `../session/${name}`,
      `../app/session/${name}`,
      `../../app/session/${name}`,
    ]),
    message:
      'session internals are not importable here; go through the app/session facade (A3).',
  },
];
const sessionInternalSyntaxSelectors = [
  {
    selector:
      'ImportExpression[source.value=/[/]session[/](controller|types|derive|locate|locate-resolve)$/]',
    message:
      'session internals are not importable here; go through the app/session facade (A3).',
  },
];

const parsersImportPatterns = [
  ...speechPlayerInternalPatterns,
            ...sessionInternalPatterns,
  {
    group: ['**/app/orchestrator/*', '../../app/orchestrator/*'],
    message:
      'parsers/ must not import orchestrator internals; go through the app/orchestrator facade (A1).',
  },
  {
    group: ['**/components/**', '../components/*', '../../components/*'],
    message: 'parsers/ must not import components/.',
  },
  {
    group: ['**/db/**', '../db/*', '../../db/*'],
    message:
      'parsers/ must not import db/ (persistence belongs to app/persist and db/).',
  },
];
const parsersSyntaxSelectors = [
  ...speechPlayerInternalSyntaxSelectors,
        ...sessionInternalSyntaxSelectors,
  {
    selector: 'ImportExpression[source.value=/[/]components[/]/]',
    message: 'parsers/ must not import components/.',
  },
  {
    selector: 'ImportExpression[source.value=/[/]db[/]/]',
    message:
      'parsers/ must not import db/ (persistence belongs to app/persist and db/).',
  },
];

// pdf/** internal layers (see header). A module may import only from
// strictly lower layers; same-layer, higher-layer and root (index)
// imports are banned, which also makes cycles impossible.
const pdfLayers = [
  ['types', 'constants'],
  ['text-join', 'band', 'font-style', 'structure-hints', 'layout-policy'],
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
            ...speechPlayerInternalPatterns,
            ...sessionInternalPatterns,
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
            {
              group: ['**/adapters/db/repository', '**/db/repository'],
              message:
                'repository internals are not importable here; go through the adapters/db facade stores (M4).',
            },
            {
              group: ['**/app/orchestrator/*', '../orchestrator/*', './orchestrator/*'],
              message:
                'orchestrator internals are not importable here; go through the app/orchestrator facade (A1).',
            },
          ],
        },
      ],
      // no-restricted-imports does not cover dynamic import(); close that hole.
      'no-restricted-syntax': [
        'error',
        ...speechPlayerInternalSyntaxSelectors,
        ...sessionInternalSyntaxSelectors,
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
        {
          selector: 'ImportExpression[source.value=/[/]db[/]repository$/]',
          message:
            'repository internals are not importable here; go through the adapters/db facade stores (M4).',
        },
      ],
    },
  },
  {
    // A2 合法內部消費者：core/player（合成經 speech/prepare）與
    // core/sentences（Finalize 標註經 speech/script）得直引 speech
    // 內部；其餘 core 規則（react/components/repository/orchestrator）
    // 照舊重述，因 flat-config 同名規則為取代而非合併。
    files: ['web/src/core/player/**/*.ts', 'web/src/core/sentences.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...sessionInternalPatterns,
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
            {
              group: ['**/adapters/db/repository', '**/db/repository'],
              message:
                'repository internals are not importable here; go through the adapters/db facade stores (M4).',
            },
            {
              group: ['**/app/orchestrator/*', '../orchestrator/*', './orchestrator/*'],
              message:
                'orchestrator internals are not importable here; go through the app/orchestrator facade (A1).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...sessionInternalSyntaxSelectors,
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
        {
          selector: 'ImportExpression[source.value=/[/]db[/]repository$/]',
          message:
            'repository internals are not importable here; go through the adapters/db facade stores (M4).',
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
            ...speechPlayerInternalPatterns,
            ...sessionInternalPatterns,
            {
              group: ['**/parsers/**', '../parsers/*', '../../parsers/*'],
              message:
                'components/ must not import parsers/ directly; go through app/orchestrator.',
            },
            {
              group: ['**/clean/predicates', '**/clean/steps'],
              message:
                'Clean stage internals are not importable from components/; go through the core/clean facade (M3).',
            },
            {
              group: ['**/adapters/db/repository', '**/db/repository'],
              message:
                'repository internals are not importable here; go through the adapters/db facade stores (M4).',
            },
            {
              group: ['**/app/orchestrator/*', '../orchestrator/*', './orchestrator/*'],
              message:
                'orchestrator internals are not importable here; go through the app/orchestrator facade (A1).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...speechPlayerInternalSyntaxSelectors,
        ...sessionInternalSyntaxSelectors,
        {
          selector: 'ImportExpression[source.value=/[/]parsers[/]/]',
          message:
            'components/ must not import parsers/ directly; go through app/orchestrator.',
        },
        {
          selector: 'ImportExpression[source.value=/[/]clean[/](predicates|steps)$/]',
          message:
            'Clean stage internals are not importable from components/; go through the core/clean facade (M3).',
        },
        {
          selector: 'ImportExpression[source.value=/[/]db[/]repository$/]',
          message:
            'repository internals are not importable here; go through the adapters/db facade stores (M4).',
        },
      ],
    },
  },
  {
    // M3 DoD：Clean 內部化——app/hooks/adapters 只准經 core/clean 門面
    // （runCleanSteps），不得直 import 謂詞/步驟小模組；謂詞合法消費者
    // 為 parsers（Extract 預清理）、core/sentences（Finalize）、
    // domain/ai-decisions（Enrich）、core/rule-registry（規則引擎）。
    files: [
      'web/src/app/**/*.{ts,tsx}',
      'web/src/hooks/**/*.{ts,tsx}',
      'web/src/adapters/**/*.{ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...speechPlayerInternalPatterns,
            ...sessionInternalPatterns,
            {
              group: ['**/clean/predicates', '**/clean/steps'],
              message:
                'Clean stage internals are not importable here; go through the core/clean facade (M3).',
            },
            {
              group: ['**/adapters/db/repository', '**/db/repository'],
              message:
                'repository internals are not importable here; go through the adapters/db facade stores (M4).',
            },
            {
              group: ['**/app/orchestrator/*', '../orchestrator/*', './orchestrator/*'],
              message:
                'orchestrator internals are not importable here; go through the app/orchestrator facade (A1).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...speechPlayerInternalSyntaxSelectors,
        ...sessionInternalSyntaxSelectors,
        {
          selector: 'ImportExpression[source.value=/[/]clean[/](predicates|steps)$/]',
          message:
            'Clean stage internals are not importable here; go through the core/clean facade (M3).',
        },
        {
          selector: 'ImportExpression[source.value=/[/]db[/]repository$/]',
          message:
            'repository internals are not importable here; go through the adapters/db facade stores (M4).',
        },
      ],
    },
  },
  {
    // M2 DoD：編排無格式名分支——格式差異只經 capabilities 宣告與
    // Probe/Extract adapter；以格式名字面量做相等比較或 switch 分派
    // 一律 error（型別位置的格式聯集、資料欄位值不受限）。
    files: [
      'web/src/app/orchestrator/**/*.ts',
      'web/src/app/import-document.ts',
      'web/src/app/enrichment.ts',
      'web/src/app/persist.ts',
      'web/src/app/enrich-subpipeline.ts',
      'web/src/domain/ai-decisions.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "BinaryExpression[operator=/^(===|!==|==|!=)$/][left.type='Literal'][left.value=/^(txt|md|paste|docx|epub|pdf|url|gdoc)$/]",
          message:
            'orchestration must not branch on format names; read capabilities declarations instead (M2).',
        },
        {
          selector:
            "BinaryExpression[operator=/^(===|!==|==|!=)$/][right.type='Literal'][right.value=/^(txt|md|paste|docx|epub|pdf|url|gdoc)$/]",
          message:
            'orchestration must not branch on format names; read capabilities declarations instead (M2).',
        },
        {
          selector:
            'SwitchStatement[discriminant.property.name=/^(format|sourceFormat)$/]',
          message:
            'orchestration must not switch on format; read capabilities declarations instead (M2).',
        },
      ],
    },
  },
  {
    // M4 DoD：App 組裝層同樣只經門面 store 存取儲存（不再直 import 23 函數）。
    files: ['web/src/App.tsx', 'web/src/main.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...speechPlayerInternalPatterns,
            ...sessionInternalPatterns,
            {
              group: ['**/adapters/db/repository', '**/db/repository'],
              message:
                'repository internals are not importable here; go through the adapters/db facade stores (M4).',
            },
            {
              group: ['**/app/orchestrator/*', '../orchestrator/*', './orchestrator/*'],
              message:
                'orchestrator internals are not importable here; go through the app/orchestrator facade (A1).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...speechPlayerInternalSyntaxSelectors,
        ...sessionInternalSyntaxSelectors,
        {
          selector: 'ImportExpression[source.value=/[/]db[/]repository$/]',
          message:
            'repository internals are not importable here; go through the adapters/db facade stores (M4).',
        },
      ],
    },
  },

  {
    // M5 DoD（D-S4）：中間層禁用持久化區塊型別——編排層與階段內部
    // 只流通 Raw/Cleaned/Structured/Final；PersistedBlock 僅邊界模組
    // 可見（block-boundary/rebuild/ai-decisions/edit-document/
    // reanalyze/components/App 不在此清單），parser 內部依 §4.1 零改。
    files: [
      'web/src/app/orchestrator/**/*.ts',
      'web/src/app/import-document.ts',
      'web/src/app/enrichment.ts',
      'web/src/app/enrich-subpipeline.ts',
      'web/src/app/segment-loading.ts',
      'web/src/app/classification.ts',
      'web/src/app/input-boundary.ts',
      'web/src/app/persist.ts',
      'web/src/app/background-tasks.ts',
      'web/src/app/notices.ts',
      'web/src/core/clean/**/*.ts',
      'web/src/core/structure/**/*.ts',
      'web/src/core/rule-registry.ts',
      'web/src/core/anchors.ts',
      'web/src/core/confidence.ts',
      'web/src/core/features.ts',
      'web/src/core/sentences.ts',
      'web/src/core/pua.ts',
      'web/src/core/speech/options.ts',
      'web/src/domain/stage.ts',
      'web/src/domain/capabilities.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Identifier[name='TextBlock']",
          message:
            'intermediate layer must not reference TextBlock; circulate Raw/Cleaned/Structured/Final and convert at domain/block-boundary (M5 D-S4).',
        },
        {
          selector: "Identifier[name='PersistedBlock']",
          message:
            'intermediate layer must not reference PersistedBlock; circulate Raw/Cleaned/Structured/Final and convert at domain/block-boundary (M5 D-S4).',
        },
      ],
    },
  },
  {
    // M5：ai-decisions 為 Enrich 決策邊界（PersistedBlock 可見），
    // 但同樣禁用 shared 原名，邊界形狀一律以 PersistedBlock 明示。
    files: ['web/src/domain/ai-decisions.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Identifier[name='TextBlock']",
          message:
            'use PersistedBlock at the Enrich decision boundary, not TextBlock (M5 D-S4).',
        },
        {
          selector:
            "BinaryExpression[operator=/^(===|!==|==|!=)$/][left.type='Literal'][left.value=/^(txt|md|paste|docx|epub|pdf|url|gdoc)$/]",
          message:
            'orchestration must not branch on format names; read capabilities declarations instead (M2).',
        },
        {
          selector:
            "BinaryExpression[operator=/^(===|!==|==|!=)$/][right.type='Literal'][right.value=/^(txt|md|paste|docx|epub|pdf|url|gdoc)$/]",
          message:
            'orchestration must not branch on format names; read capabilities declarations instead (M2).',
        },
        {
          selector:
            'SwitchStatement[discriminant.property.name=/^(format|sourceFormat)$/]',
          message:
            'orchestration must not switch on format; read capabilities declarations instead (M2).',
        },
      ],
    },
  },
  {
    // A1：其餘 src 區域（domain/types/api）同樣只經門面存取 orchestrator。
    files: [
      'web/src/domain/**/*.{ts,tsx}',
      'web/src/types/**/*.{ts,tsx}',
      'web/src/api/**/*.{ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...speechPlayerInternalPatterns,
            ...sessionInternalPatterns,
            {
              group: ['**/app/orchestrator/*', '../app/orchestrator/*'],
              message:
                'orchestrator internals are not importable here; go through the app/orchestrator facade (A1).',
            },
          ],
        },
      ],
    },
  },
);
