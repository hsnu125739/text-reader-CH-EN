// ESLint flat config (S0 toolchain).
//
// Layer boundaries enforced here (verified clean when introduced, so `error`):
//   - O2 分層矩陣＋no-cycle（layering/matrix、layering/no-cycle，
//     見下方 LAYER_MATRIX / LAYER_EXCEPTIONS）：
//     components/hooks -> app -> core/parsers -> domain -> shared 單向；
//     ai-decisions 邏輯在 core（domain 只留型別/驗證）、player 經
//     ports 注入 synthesizeFn/cacheStore（app/player-assembly 組裝）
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
//     core/ai-decisions) must not branch on format names (M2 DoD):
//     format differences live in capabilities declarations +
//     Probe/Extract adapters only
//   - intermediate layer must not reference the persisted block type
//     (TextBlock/PersistedBlock, M5 D-S4): stage circulation is
//     Raw -> Cleaned -> Structured -> Final; the persisted shape is
//     visible only in boundary modules (domain/block-boundary,
//     core/rebuild, core/ai-decisions, app/edit-document,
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
//       L1 text-join, band, font-style, glyph-dedupe, structure-hints, layout-policy (M4: PDF policy internalized)
//       L2 pattern-rects (圖樣矩形 v3.1 階段 0–3；只依 L1)
//       L3 recursive-cut (XY-cut＋圖樣原子注入階段 4–5；依 L1–L2)
//       L4 layout, noise, restore, heading
//       L5 extract, sample, assemble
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
  'lexicon-data',
  'normalizer',
  'options',
  'prepare',
  'script',
  'ssml-builder',
];
const playerInternalModules = ['facade', 'ports', 'reader-player', 'synthesis', 'preload'];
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
      'ImportExpression[source.value=/[/]speech[/](lexicon|lexicon-data|normalizer|options|prepare|script|ssml-builder)$/]',
    message:
      'speech internals are not importable here; go through the core/speech facade (A2).',
  },
  {
    selector:
      'ImportExpression[source.value=/[/]player[/](facade|ports|reader-player|synthesis|preload)$/]',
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
  ['text-join', 'band', 'font-style', 'glyph-dedupe', 'structure-hints', 'layout-policy'],
  ['pattern-rects'],
  ['recursive-cut'],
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

// ---------------------------------------------------------------------------
// O2 分層矩陣（layering/matrix）＋循環強制（layering/no-cycle）。
//
// 依賴方向單向：components/hooks -> app -> core/parsers -> domain -> shared
// （types 為 domain 之上型別層；adapters/api 為基礎設施，只准
// app/hooks/components/root 組裝使用，core/parsers/domain 不得直依）。
// 每層明示「禁用層」；未列即允許。既有反向邊不默默放行，逐檔列入
// LAYER_EXCEPTIONS（附理由），新增反向依賴一律 error。
// no-cycle：以值依賴（value import/export、dynamic import）建圖，
// type-only 邊編譯期消失不計（domain/types 與 block-boundary 的
// core 型別引用即屬此類，見例外清單）；SCC>1 或自引用即 error。
// 本地 plugin 而非 eslint-plugin-import：零新增依賴、矩陣與例外
// 直接以資料表呈現於本檔，審查一目了然。
// ---------------------------------------------------------------------------
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_SRC = resolve(dirname(fileURLToPath(import.meta.url)), 'web/src');

const LAYER_MATRIX = {
  // UI 層：經 app/core/domain/api/types；parsers 與 adapters 不直引
  // （hooks 為組裝點，得用 adapters/db facade，components 不得）。
  components: ['parsers', 'adapters'],
  hooks: ['parsers', 'components'],
  // 應用層：編排 core/parsers/adapters/api/domain；不回頭依 UI。
  app: ['components', 'hooks'],
  // 引擎層：只依 domain/types/shared；app/UI/基礎設施一律注入或例外明示。
  core: ['app', 'components', 'hooks', 'adapters', 'api', 'parsers'],
  parsers: ['app', 'components', 'hooks', 'adapters', 'api'],
  // 基礎設施層：依 core/parsers/domain/types/shared；不依 app/UI/api。
  adapters: ['app', 'components', 'hooks', 'api'],
  api: ['app', 'components', 'hooks', 'core', 'parsers', 'adapters', 'domain', 'types'],
  // domain：純型別/驗證/規則，只依 shared（types 在其上，不得回依）。
  domain: ['app', 'components', 'hooks', 'core', 'parsers', 'adapters', 'api', 'types'],
  types: ['app', 'components', 'hooks', 'core', 'parsers', 'adapters', 'api'],
  styles: ['app', 'components', 'hooks', 'core', 'parsers', 'adapters', 'api', 'domain', 'types'],
  // root（App/main）為 composition root，不受矩陣限制（門面規則仍適用）。
  root: [],
};

// 殘餘例外清單（O2）：每筆 = 單檔 + 允許的反向層 + 理由。
// 縮減方向寫在理由末；新例外須比照明示，不得擴大為整層放行。
const LAYER_EXCEPTIONS = [
  {
    file: 'domain/block-boundary.ts',
    allow: ['core'],
    reason: 'type-only 引用 core/structure 的 WebParseResult/BlockLayoutHint（Extract 邊界形狀）；型別下沉 domain 後可移除',
  },
  {
    file: 'domain/types.ts',
    allow: ['core'],
    reason: 'type-only re-export BlockLayoutHint（core/structure/numbering）；型別下沉 domain 後可移除',
  },
  {
    file: 'core/rebuild.ts',
    allow: ['app'],
    reason: 'app/notices 的 NoticeSink/emitDegradationNotices（降級提示映射）；notices 下沉 domain 後可移除',
  },
  {
    file: 'core/reanalyze.ts',
    allow: ['app'],
    reason: 'app/orchestrator 解析入口與 app/notices 型別（重新分析複用匯入管線）；解析入口注入化後可移除',
  },
  {
    file: 'core/staged-loader.ts',
    allow: ['app', 'adapters'],
    reason: 'adapters/db sourceStore 與 app/input-boundary 配額檢查（分段載入落盤）；store/配額注入化後可移除',
  },
  {
    file: 'adapters/formats/pdf.ts',
    allow: ['app'],
    reason: 'app/classification 分類服務與 app/input-boundary 軟警告（PDF 複合階段 callback）；分類注入化後可移除',
  },
  {
    file: 'adapters/formats/non-pdf.ts',
    allow: ['app'],
    reason: 'app/input-boundary 輸入邊界檢查（格式 adapter 執行宣告）；input-boundary 下沉 domain 後可移除',
  },
];

function layerOfFile(filename) {
  const rel = relative(WEB_SRC, filename);
  if (rel.startsWith('..')) return null;
  const parts = rel.split(sep);
  return parts.length === 1 ? 'root' : parts[0];
}

function layerOfSpecifier(filename, spec) {
  if (spec === '@reader/shared' || spec.startsWith('@reader/shared/')) return 'shared';
  if (!spec.startsWith('.')) return null; // react/pdfjs 等外部套件不受矩陣管
  const target = resolve(dirname(filename), spec);
  const rel = relative(WEB_SRC, target);
  if (rel.startsWith('..')) return null;
  const parts = rel.split(sep);
  return parts.length === 1 ? 'root' : parts[0];
}

const layeringPlugin = {
  rules: {
    matrix: {
      meta: { type: 'problem', schema: [] },
      create(context) {
        const filename = context.filename;
        const fromLayer = layerOfFile(filename);
        if (!fromLayer || !(fromLayer in LAYER_MATRIX)) return {};
        const relFile = relative(WEB_SRC, filename).split(sep).join('/');
        const exception = LAYER_EXCEPTIONS.find((e) => e.file === relFile);
        const banned = LAYER_MATRIX[fromLayer].filter(
          (layer) => !exception?.allow.includes(layer),
        );
        const check = (node, spec) => {
          const toLayer = layerOfSpecifier(filename, spec);
          if (toLayer && banned.includes(toLayer)) {
            context.report({
              node,
              message:
                `layering matrix (O2): ${fromLayer}/ must not import ${toLayer}/ ` +
                `('${spec}'). Direction is components/hooks -> app -> core/parsers -> domain -> shared; ` +
                'inject via ports or add a named exception with reason in eslint.config.mjs.',
            });
          }
        };
        return {
          ImportDeclaration(node) {
            check(node, node.source.value);
          },
          ExportNamedDeclaration(node) {
            if (node.source) check(node, node.source.value);
          },
          ExportAllDeclaration(node) {
            check(node, node.source.value);
          },
          ImportExpression(node) {
            if (node.source.type === 'Literal') check(node, node.source.value);
          },
        };
      },
    },
    'no-cycle': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        const filename = resolve(context.filename);
        const cycle = cycleMembers().get(filename);
        if (!cycle) return {};
        return {
          Program(node) {
            context.report({
              node,
              message:
                `import/no-cycle (O2): value-dependency cycle involving ` +
                `${cycle.map((f) => relative(WEB_SRC, f).split(sep).join('/')).join(' -> ')}. ` +
                'Break the cycle (extract shared types/logic downward or inject via ports).',
            });
          },
        };
      },
    },
    // M2 格式分支禁令與 M5 中間層型別禁令設為獨立 rule，避免 flat-config
    // 同名 no-restricted-syntax 互相覆蓋（並保留各層動態 import() 護欄）。
    'no-format-branch': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        const FORMAT_RE = /^(txt|md|paste|docx|epub|pdf|url|gdoc)$/;
        const EQ_OPS = new Set(['===', '!==', '==', '!=']);
        const isFormatLiteral = (node) =>
          node?.type === 'Literal' && typeof node.value === 'string' && FORMAT_RE.test(node.value);
        return {
          BinaryExpression(node) {
            if (!EQ_OPS.has(node.operator)) return;
            if (isFormatLiteral(node.left) || isFormatLiteral(node.right)) {
              context.report({
                node,
                message:
                  'orchestration must not branch on format names; read capabilities declarations instead (M2).',
              });
            }
          },
          SwitchStatement(node) {
            const propName = node.discriminant?.property?.name;
            if (propName === 'format' || propName === 'sourceFormat') {
              context.report({
                node,
                message:
                  'orchestration must not switch on format; read capabilities declarations instead (M2).',
              });
            }
          },
        };
      },
    },
    'no-persisted-block': {
      meta: {
        type: 'problem',
        schema: [
          {
            type: 'object',
            properties: { allowPersistedBlock: { type: 'boolean' } },
            additionalProperties: false,
          },
        ],
      },
      create(context) {
        const allowPersistedBlock = Boolean(context.options[0]?.allowPersistedBlock);
        return {
          Identifier(node) {
            if (node.name === 'TextBlock') {
              context.report({
                node,
                message: allowPersistedBlock
                  ? 'use PersistedBlock at the Enrich decision boundary, not TextBlock (M5 D-S4).'
                  : 'intermediate layer must not reference TextBlock; circulate Raw/Cleaned/Structured/Final and convert at domain/block-boundary (M5 D-S4).',
              });
            } else if (!allowPersistedBlock && node.name === 'PersistedBlock') {
              context.report({
                node,
                message:
                  'intermediate layer must not reference PersistedBlock; circulate Raw/Cleaned/Structured/Final and convert at domain/block-boundary (M5 D-S4).',
              });
            }
          },
        };
      },
    },
  },
};

// --- no-cycle 圖建構（每 lint 程序只建一次） ---
let cycleCache = null;
function cycleMembers() {
  if (cycleCache) return cycleCache;
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) files.push(full);
    }
  };
  walk(WEB_SRC);
  const fileSet = new Set(files);
  const resolveTarget = (fromFile, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = resolve(dirname(fromFile), spec);
    for (const cand of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
      if (fileSet.has(cand)) return cand;
    }
    return existsSync(base) && fileSet.has(base) ? base : null;
  };
  const graph = new Map(files.map((f) => [f, []]));
  for (const file of files) {
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    // import/export ... from 'spec' 與 dynamic import('spec')；
    // type-only（import type / export type / 全 type specifiers）不計。
    const re = /\b(import|export)\s+(type\s+)?(?:\{([^}]*)\}|[^'";]*?)\s*from\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const m of code.matchAll(re)) {
      const spec = m[4] ?? m[5];
      if (!spec) continue;
      if (m[2]) continue; // import type / export type
      if (m[3] !== undefined) {
        const specs = m[3].split(',').map((s) => s.trim()).filter(Boolean);
        if (specs.length > 0 && specs.every((s) => s.startsWith('type '))) continue;
      }
      const target = resolveTarget(file, spec);
      if (target) graph.get(file).push(target);
    }
  }
  // Tarjan SCC
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const members = new Map();
  let counter = 0;
  const strongconnect = (v) => {
    index.set(v, counter);
    low.set(v, counter);
    counter++;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v)) {
      if (!index.has(w)) {
        strongconnect(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      const scc = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1 || graph.get(v).includes(v)) {
        for (const member of scc) members.set(member, scc);
      }
    }
  };
  for (const file of files) if (!index.has(file)) strongconnect(file);
  cycleCache = members;
  return members;
}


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
    // O2：分層依賴矩陣＋import/no-cycle 強制（見上方 LAYER_MATRIX /
    // LAYER_EXCEPTIONS；例外逐檔明示附理由，新增反向邊一律 error）。
    files: ['web/src/**/*.{ts,tsx}'],
    plugins: { layering: layeringPlugin },
    rules: {
      'layering/matrix': 'error',
      'layering/no-cycle': 'error',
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
    // core/ai-decisions（Enrich）、core/rule-registry（規則引擎）。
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
    // M2 DoD：編排無格式名分支——獨立 rule layering/no-format-branch，
    // 不覆蓋前置 no-restricted-syntax（保留動態 import() 門面護欄）。
    files: [
      'web/src/app/orchestrator/**/*.ts',
      'web/src/app/import-document.ts',
      'web/src/app/enrichment.ts',
      'web/src/app/persist.ts',
      'web/src/app/enrich-subpipeline.ts',
      'web/src/core/ai-decisions.ts',
    ],
    rules: {
      'layering/no-format-branch': 'error',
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
    // M5 DoD（D-S4）：中間層禁用持久化區塊型別——獨立 rule layering/no-persisted-block，
    // 不再覆蓋前置 M2 與動態 import() 護欄。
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
      'layering/no-persisted-block': 'error',
    },
  },
  {
    // M5/O2：ai-decisions（domain 型別＋core 邏輯）為 Enrich 決策邊界（PersistedBlock 可見），
    // 但同樣禁用 shared 原名 TextBlock；M2 格式分支禁令已由獨立 rule 保障，無需重複貼上。
    files: ['web/src/domain/ai-decisions.ts', 'web/src/core/ai-decisions.ts'],
    rules: {
      'layering/no-persisted-block': ['error', { allowPersistedBlock: true }],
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
