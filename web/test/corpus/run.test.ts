import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BlockRole,
  DocCategory,
  DocumentRecord,
  FeatureId,
} from '@reader/shared';
import {
  MixedLangMode,
} from '../../src/types/settings';
import { afterAll, describe, expect, it } from 'vitest';
import {
  parseFetchedHtml,
  parseLocalFile,
} from '../../src/app/orchestrator';
import {
  buildBaseline,
  diffBaseline,
  isPrivateCase,
  renderDiffReport,
  type DiffReportEntry,
  type StoredBaseline,
} from './baseline';

interface RoleExpectation {
  startsWith?: string;
  contains?: string;
  role: BlockRole;
}

interface CorpusCase {
  id: string;
  license: string;
  category: DocCategory;
  /** 明確指定時覆寫類別預設（bible_outline 預設略過）；未指定沿用預設 */
  skipBibleCitations?: boolean;
  /** 分句混讀模式（未指定沿用 DEFAULT_SETTINGS.mixedLangMode） */
  mixedLangMode?: MixedLangMode;
  sourceFormat?: 'url' | 'gdoc';
  sourceRef?: string;
  expect?: {
    category?: DocCategory;
    features?: FeatureId[];
    roles?: RoleExpectation[];
    noise?: string[];
    spoken?: string[];
    mustNotSpeak?: string[];
    /** 句子 lang 的完整序列（混讀模式對照案例用） */
    sentenceLangs?: string[];
  };
}

interface LoadedCase {
  scope: 'public' | 'private';
  dir: string;
  sourcePath: string;
  caseData: CorpusCase;
  baselinePath: string;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_ROOT = path.resolve(HERE, '../../../corpus');
const DIFF_REPORT_PATH = path.join(CORPUS_ROOT, '.diff-report.md');
const UPDATE_BASELINE = process.env.UPDATE_CORPUS_BASELINE === '1';

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.epub': 'application/epub+zip',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
};

// 合成二進位案例缺檔時由產生器重建（位元組一致；docx/epub 不提交 git，pdf 案例已提交）
function ensureGeneratedSources(): void {
  const needed = [
    'docx-prose/source.docx',
    'epub-prose/source.epub',
    'prose-pdf/source.pdf',
    'vertical-pdf/source.pdf',
    // 雙欄 A+B+D 合成案例（2027-01-02，幾何同 web/test/pdf-two-column.test.ts）
    'two-column-narrow-gutter-pdf/source.pdf',
    'two-column-partial-table-pdf/source.pdf',
    'two-column-sidebar-pdf/source.pdf',
    'toc-leader-guard-pdf/source.pdf',
    'slides-two-column-pdf/source.pdf',
    'bible-outline-number-guard-pdf/source.pdf',
    'bible-verse-label-column-pdf/source.pdf',
    // 修法 C 合成案例（2027-01-02，幾何同 web/test/pdf-recursive-cut.test.ts）
    'mixed-layout-multi-band-pdf/source.pdf',
    'framed-table-pdf/source.pdf',
  ];
  if (needed.every((rel) => existsSync(path.join(CORPUS_ROOT, 'public', rel)))) return;
  execFileSync(process.execPath, [path.join(CORPUS_ROOT, 'tools/generate-synthetic-cases.mjs')], {
    stdio: 'inherit',
  });
}

function discoverCases(scope: 'public' | 'private'): LoadedCase[] {
  const scopeDir = path.join(CORPUS_ROOT, scope);
  if (!existsSync(scopeDir)) return [];

  const entries = readdirSync(scopeDir)
    .filter((name) => statSync(path.join(scopeDir, name)).isDirectory())
    .sort();

  const cases: LoadedCase[] = [];
  for (const name of entries) {
    const dir = path.join(scopeDir, name);
    const caseJsonPath = path.join(dir, 'case.json');
    if (!existsSync(caseJsonPath)) continue;

    const files = readdirSync(dir);
    const sourceFile = files.find((f) => f.startsWith('source.'));
    if (!sourceFile) {
      throw new Error(`案例 ${scope}/${name} 缺少 source.* 檔案`);
    }

    const caseData = JSON.parse(readFileSync(caseJsonPath, 'utf8')) as CorpusCase;
    cases.push({
      scope,
      dir,
      sourcePath: path.join(dir, sourceFile),
      caseData,
      baselinePath: path.join(dir, 'baseline.json'),
    });
  }
  return cases;
}

async function parseCaseDocument(entry: LoadedCase): Promise<DocumentRecord> {
  const ext = path.extname(entry.sourcePath).toLowerCase();
  const { category, mixedLangMode, sourceFormat, sourceRef } = entry.caseData;

  if (ext === '.html') {
    const html = readFileSync(entry.sourcePath, 'utf8');
    return await parseFetchedHtml(
      html,
      sourceFormat ?? 'url',
      sourceRef ?? `https://example.com/corpus/${entry.caseData.id}`,
      { category, mixedLangMode }
    );
  }

  const raw = readFileSync(entry.sourcePath);
  const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const fileName = path.basename(entry.sourcePath);
  const file = new File([bytes], fileName, {
    type: MIME_BY_EXT[ext] ?? 'application/octet-stream',
  });
  return parseLocalFile(file, undefined, { category, mixedLangMode, stagedLoading: false });
}

function assertHardExpectations(
  entry: LoadedCase,
  doc: DocumentRecord,
  spokenContents: string[]
): void {
  const rules = entry.caseData.expect;
  if (!rules) return;

  const expectedCategory = rules.category ?? entry.caseData.category;
  expect(doc.category, `[${entry.caseData.id}] category 不符`).toBe(expectedCategory);

  for (const feature of rules.features ?? []) {
    expect(
      doc.features ?? [],
      `[${entry.caseData.id}] 應偵測到特徵：${feature}（實際：${(doc.features ?? []).join(', ') || '無'}）`
    ).toContain(feature);
  }

  for (const rule of rules.roles ?? []) {
    const matched = doc.blocks.filter((b) => {
      if (rule.startsWith && !b.text.startsWith(rule.startsWith)) return false;
      if (rule.contains && !b.text.includes(rule.contains)) return false;
      return true;
    });
    expect(
      matched.length,
      `[${entry.caseData.id}] 找不到符合條件的區塊：${JSON.stringify(rule)}`
    ).toBeGreaterThan(0);
    expect(
      matched.some((b) => b.role === rule.role),
      `[${entry.caseData.id}] 區塊角色應為 ${rule.role}，實際為 ${matched.map((b) => b.role).join(', ')}（${matched[0].text.slice(0, 40)}）`
    ).toBe(true);
  }

  for (const needle of rules.noise ?? []) {
    const foundNoise = doc.blocks.some(
      (b) => b.role === 'noise' && b.skipped && b.text.includes(needle)
    );
    expect(foundNoise, `[${entry.caseData.id}] 應標記為 noise 且 skipped：${needle}`).toBe(true);
  }

  const joinedSpoken = spokenContents.join('\n');
  for (const needle of rules.spoken ?? []) {
    expect(joinedSpoken, `[${entry.caseData.id}] 朗讀稿應包含：${needle}`).toContain(needle);
  }

  for (const needle of rules.mustNotSpeak ?? []) {
    expect(joinedSpoken, `[${entry.caseData.id}] 朗讀稿不應包含：${needle}`).not.toContain(needle);
  }

  if (rules.sentenceLangs) {
    expect(
      doc.sentences.map((s) => s.lang),
      `[${entry.caseData.id}] 句子 lang 序列不符`
    ).toEqual(rules.sentenceLangs);
  }
}

ensureGeneratedSources();
const publicCases = discoverCases('public');
const privateCases = discoverCases('private');

if (privateCases.length === 0) {
  // CI / 未配置本機私人樣本時不失敗，但必須明確警告覆蓋不完整，避免誤以為全覆蓋
  console.warn(
    '⚠ private 案例缺席，覆蓋不完整：本機未配置 corpus/private，' +
      '私人回歸樣本未被驗證（CI 不因此失敗；本機開發請確認 corpus/private 已就位）。'
  );
}

const reportEntries: DiffReportEntry[] = [];

afterAll(() => {
  const hasDiff = reportEntries.some((e) => e.diff.hasDiff || e.note);
  if (UPDATE_BASELINE || hasDiff) {
    writeFileSync(
      DIFF_REPORT_PATH,
      renderDiffReport(reportEntries, UPDATE_BASELINE ? 'update' : 'check'),
      'utf8'
    );
    console.warn(
      `⚠ corpus 差異報告已寫入 ${DIFF_REPORT_PATH}，請逐案例人審（Q-18：未分類差異＝失敗，禁止無腦更新）。`
    );
  } else if (existsSync(DIFF_REPORT_PATH)) {
    // 全綠時清掉舊報告，避免誤讀過期差異
    unlinkSync(DIFF_REPORT_PATH);
  }
});

describe('黃金測試集（Golden Test Corpus）', () => {
  it('公開案例應至少涵蓋 15 個檔案（格式×類別矩陣，見 corpus/README.md）', () => {
    expect(publicCases.length).toBeGreaterThanOrEqual(15);
  });

  for (const entry of [...publicCases, ...privateCases]) {
    it(`[${entry.scope}] ${entry.caseData.id}`, async () => {
      const doc = await parseCaseDocument(entry);
      const { baseline, spokenContents } = buildBaseline(doc, {
        skipBibleCitations: entry.caseData.skipBibleCitations,
        includeText: !isPrivateCase(entry.scope, entry.caseData.license),
      });

      assertHardExpectations(entry, doc, spokenContents);

      const stored = existsSync(entry.baselinePath)
        ? (JSON.parse(readFileSync(entry.baselinePath, 'utf8')) as StoredBaseline)
        : undefined;

      if (UPDATE_BASELINE) {
        reportEntries.push({
          caseId: entry.caseData.id,
          scope: entry.scope,
          diff: stored
            ? diffBaseline(baseline, stored)
            : { hasDiff: true, summary: ['baseline 原本不存在，新建 v2'], detailLines: [] },
          updated: true,
        });
        writeFileSync(entry.baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
        return;
      }

      if (!stored) {
        reportEntries.push({
          caseId: entry.caseData.id,
          scope: entry.scope,
          diff: { hasDiff: true, summary: [], detailLines: [] },
          note: '缺少 baseline.json，無法比對',
        });
        expect(
          stored,
          `[${entry.caseData.id}] 缺少 baseline.json，請先執行 UPDATE_CORPUS_BASELINE=1 npm run corpus`
        ).toBeDefined();
        return;
      }

      const diff = diffBaseline(baseline, stored);
      if (diff.hasDiff) {
        reportEntries.push({ caseId: entry.caseData.id, scope: entry.scope, diff });
      }
      expect(
        diff.summary,
        [
          `[${entry.caseData.id}] baseline 差異（明細見 corpus/.diff-report.md）：`,
          ...diff.summary,
          '若此變更符合預期，請先人審差異報告，再執行 UPDATE_CORPUS_BASELINE=1 npm run corpus 更新基準。',
        ].join('\n')
      ).toEqual([]);
    }, 30_000);
  }
});
