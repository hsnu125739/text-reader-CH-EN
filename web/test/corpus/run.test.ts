import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SETTINGS,
  type BlockRole,
  type DocCategory,
  type DocumentRecord,
  type FeatureId,
} from '@reader/shared';
import { describe, expect, it } from 'vitest';
import { parseFetchedHtml, parseLocalFile } from '../../src/core/pipeline';
import { prepareSentenceSpeech } from '../../src/core/ssml';

interface RoleExpectation {
  startsWith?: string;
  contains?: string;
  role: BlockRole;
}

interface CorpusCase {
  id: string;
  license: string;
  category: DocCategory;
  skipBibleCitations?: boolean;
  sourceFormat?: 'url' | 'gdoc';
  sourceRef?: string;
  expect?: {
    category?: DocCategory;
    features?: FeatureId[];
    roles?: RoleExpectation[];
    noise?: string[];
    spoken?: string[];
    mustNotSpeak?: string[];
  };
}

interface CorpusBaseline {
  blockCount: number;
  roleCounts: Record<string, number>;
  sentenceCount: number;
  totalBillableChars: number;
  sentenceHashes: (string | null)[];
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
const UPDATE_BASELINE = process.env.UPDATE_CORPUS_BASELINE === '1';

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.epub': 'application/epub+zip',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
};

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
  const { category, sourceFormat, sourceRef } = entry.caseData;

  if (ext === '.html') {
    const html = readFileSync(entry.sourcePath, 'utf8');
    return parseFetchedHtml(
      html,
      sourceFormat ?? 'url',
      sourceRef ?? `https://example.com/corpus/${entry.caseData.id}`,
      { category }
    );
  }

  const raw = readFileSync(entry.sourcePath);
  const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const fileName = path.basename(entry.sourcePath);
  const file = new File([bytes], fileName, {
    type: MIME_BY_EXT[ext] ?? 'application/octet-stream',
  });
  return parseLocalFile(file, undefined, { category, stagedLoading: false });
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function computeBaseline(doc: DocumentRecord, skipBibleCitations: boolean): {
  baseline: CorpusBaseline;
  spokenContents: string[];
} {
  const counts = new Map<string, number>();
  for (const block of doc.blocks) {
    counts.set(block.role, (counts.get(block.role) ?? 0) + 1);
  }
  const roleCounts: Record<string, number> = {};
  for (const role of [...counts.keys()].sort()) {
    roleCounts[role] = counts.get(role)!;
  }

  const settings = {
    ...DEFAULT_SETTINGS,
    skipBibleCitations,
  };

  let totalBillableChars = 0;
  const sentenceHashes: (string | null)[] = [];
  const spokenContents: string[] = [];

  for (const sentence of doc.sentences) {
    const prepared = prepareSentenceSpeech(doc, sentence, settings);
    if (!prepared) {
      sentenceHashes.push(null);
      continue;
    }
    totalBillableChars += prepared.content.length;
    sentenceHashes.push(sha256(prepared.cacheKeyInput));
    spokenContents.push(prepared.content);
  }

  return {
    baseline: {
      blockCount: doc.blocks.length,
      roleCounts,
      sentenceCount: doc.sentences.length,
      totalBillableChars,
      sentenceHashes,
    },
    spokenContents,
  };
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
}

function diffBaseline(id: string, actual: CorpusBaseline, expected: CorpusBaseline): string[] {
  const diffs: string[] = [];
  if (actual.blockCount !== expected.blockCount) {
    diffs.push(`blockCount: ${expected.blockCount} -> ${actual.blockCount}`);
  }
  if (JSON.stringify(actual.roleCounts) !== JSON.stringify(expected.roleCounts)) {
    diffs.push(
      `roleCounts: ${JSON.stringify(expected.roleCounts)} -> ${JSON.stringify(actual.roleCounts)}`
    );
  }
  if (actual.sentenceCount !== expected.sentenceCount) {
    diffs.push(`sentenceCount: ${expected.sentenceCount} -> ${actual.sentenceCount}`);
  }
  if (actual.totalBillableChars !== expected.totalBillableChars) {
    diffs.push(
      `totalBillableChars: ${expected.totalBillableChars} -> ${actual.totalBillableChars}`
    );
  }
  if (actual.sentenceHashes.length !== expected.sentenceHashes.length) {
    diffs.push(
      `sentenceHashes.length: ${expected.sentenceHashes.length} -> ${actual.sentenceHashes.length}`
    );
  } else {
    const changedIndexes: number[] = [];
    for (let i = 0; i < actual.sentenceHashes.length; i++) {
      if (actual.sentenceHashes[i] !== expected.sentenceHashes[i]) {
        changedIndexes.push(i);
      }
    }
    if (changedIndexes.length > 0) {
      const sample = changedIndexes.slice(0, 5).join(', ');
      diffs.push(
        `sentenceHashes 異動 ${changedIndexes.length} 句（前 5 筆索引：${sample}）`
      );
    }
  }
  if (diffs.length > 0) {
    diffs.push(`[${id}] 若此變更符合預期，請執行 UPDATE_CORPUS_BASELINE=1 npm run corpus 更新基準。`);
  }
  return diffs;
}

const publicCases = discoverCases('public');
const privateCases = discoverCases('private');

if (privateCases.length === 0) {
  console.info('略過私有案例（本機未配置 corpus/private）');
}

describe('黃金測試集（Golden Test Corpus）', () => {
  it('公開案例應至少涵蓋 5 個檔案', () => {
    expect(publicCases.length).toBeGreaterThanOrEqual(5);
  });

  for (const entry of [...publicCases, ...privateCases]) {
    it(`[${entry.scope}] ${entry.caseData.id}`, async () => {
      const doc = await parseCaseDocument(entry);
      const { baseline, spokenContents } = computeBaseline(
        doc,
        Boolean(entry.caseData.skipBibleCitations)
      );

      assertHardExpectations(entry, doc, spokenContents);

      if (UPDATE_BASELINE) {
        writeFileSync(entry.baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
        return;
      }

      expect(
        existsSync(entry.baselinePath),
        `[${entry.caseData.id}] 缺少 baseline.json，請先執行 UPDATE_CORPUS_BASELINE=1 npm run corpus`
      ).toBe(true);
      const expected = JSON.parse(readFileSync(entry.baselinePath, 'utf8')) as CorpusBaseline;
      const diffs = diffBaseline(entry.caseData.id, baseline, expected);
      expect(diffs, diffs.join('\n')).toEqual([]);
    }, 30_000);
  }
});
