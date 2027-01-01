import { createHash } from 'node:crypto';
import {
  type DocumentRecord,
} from '@reader/shared';
import {
  DEFAULT_SETTINGS,
} from '../../src/types/settings';
import { prepareSentenceSpeech } from '../../src/core/speech/prepare';

/**
 * Golden corpus baseline v2：保留 v1 彙總欄位（相容），另加可讀明細，
 * 讓 baseline 差異能逐 block / sentence / spoken 審查（Q-18），而非只看 hash 變了。
 *
 * 隱私：private 案例（scope=private 或 license 含 private）明細只存 hash，
 * 不存 textPreview，避免私人原文被寫進 baseline 檔；public 合成案例才存前綴預覽。
 */

export interface BaselineBlockDetail {
  role: string;
  level?: number;
  skipped: boolean;
  page?: number;
  textHash: string;
  textPreview?: string;
}

export interface BaselineSentenceDetail {
  /** 所屬 block 在 doc.blocks 的索引（-1 表示找不到） */
  block: number;
  role: string;
  level?: number;
  lang: string;
  textHash: string;
  textPreview?: string;
}

export interface BaselineSpokenDetail {
  /** 與 sentenceHashes[i] 相同（cacheKeyInput 的 SHA-256） */
  hash: string;
  chars: number;
  preview?: string;
}

export interface CorpusBaseline {
  version: 2;
  blockCount: number;
  roleCounts: Record<string, number>;
  sentenceCount: number;
  totalBillableChars: number;
  sentenceHashes: (string | null)[];
  blocks: BaselineBlockDetail[];
  sentences: BaselineSentenceDetail[];
  spoken: (BaselineSpokenDetail | null)[];
}

/** 磁碟上讀到的 baseline 可能是舊版 v1（無 version / 明細） */
export type StoredBaseline = Partial<CorpusBaseline> & {
  version?: number;
  blockCount: number;
  roleCounts: Record<string, number>;
  sentenceCount: number;
  totalBillableChars: number;
  sentenceHashes: (string | null)[];
};

export function isPrivateCase(scope: 'public' | 'private', license: string): boolean {
  return scope === 'private' || /private/i.test(license);
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 文字預覽（壓平空白、截斷加省略號）；pdf-golden 快照共用同一格式 */
export function preview(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export interface BuildBaselineOptions {
  /**
   * case.json 明確指定的 skipBibleCitations。undefined 表示未指定，
   * 沿用類別預設（bible_outline 預設略過、其他照唸）。
   * 明確指定時同時寫入 readingOptions，確保 false 也能覆寫 bible_outline 的預設略過。
   */
  skipBibleCitations?: boolean;
  /** false（private）時明細不存任何原文預覽，只存 hash */
  includeText: boolean;
}

export function buildBaseline(
  doc: DocumentRecord,
  options: BuildBaselineOptions
): { baseline: CorpusBaseline; spokenContents: string[] } {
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
    skipBibleCitations: Boolean(options.skipBibleCitations),
    ...(options.skipBibleCitations !== undefined
      ? {
          readingOptions: {
            ...DEFAULT_SETTINGS.readingOptions,
            'bible.skipCitations': options.skipBibleCitations,
          },
        }
      : {}),
  };

  const blockIndexById = new Map(doc.blocks.map((b, i) => [b.id, i]));

  let totalBillableChars = 0;
  const sentenceHashes: (string | null)[] = [];
  const spokenContents: string[] = [];
  const spoken: (BaselineSpokenDetail | null)[] = [];

  for (const sentence of doc.sentences) {
    const prepared = prepareSentenceSpeech(doc, sentence, settings);
    if (!prepared) {
      sentenceHashes.push(null);
      spoken.push(null);
      continue;
    }
    totalBillableChars += prepared.content.length;
    const hash = sha256(prepared.cacheKeyInput);
    sentenceHashes.push(hash);
    spokenContents.push(prepared.content);
    spoken.push({
      hash,
      chars: prepared.content.length,
      ...(options.includeText ? { preview: preview(prepared.content, 80) } : {}),
    });
  }

  const baseline: CorpusBaseline = {
    version: 2,
    blockCount: doc.blocks.length,
    roleCounts,
    sentenceCount: doc.sentences.length,
    totalBillableChars,
    sentenceHashes,
    blocks: doc.blocks.map((b) => ({
      role: b.role,
      ...(b.level !== undefined ? { level: b.level } : {}),
      skipped: b.skipped,
      ...(b.pageNumber !== undefined ? { page: b.pageNumber } : {}),
      textHash: sha256(b.text),
      ...(options.includeText ? { textPreview: preview(b.text, 48) } : {}),
    })),
    sentences: doc.sentences.map((s) => ({
      block: blockIndexById.get(s.blockId) ?? -1,
      role: s.role,
      ...(s.level !== undefined ? { level: s.level } : {}),
      lang: s.lang,
      textHash: sha256(s.text),
      ...(options.includeText ? { textPreview: preview(s.text, 64) } : {}),
    })),
    spoken,
  };

  return { baseline, spokenContents };
}

export interface BaselineDiff {
  hasDiff: boolean;
  /** 一行一項的摘要（測試失敗訊息用） */
  summary: string[];
  /** Markdown 明細段落（差異報告用） */
  detailLines: string[];
}

const MAX_DETAIL_ITEMS = 50;

interface SequenceDiff<T> {
  added: { index: number; item: T }[];
  removed: { index: number; item: T }[];
  matched: { expectedIndex: number; actualIndex: number; expected: T; actual: T }[];
}

/** 以 key 做 LCS 對齊，區分增／刪／原地修改；序列過大時退回索引對齊避免 O(n·m) 爆炸 */
function diffSequence<T>(expected: T[], actual: T[], keyOf: (item: T) => string): SequenceDiff<T> {
  const n = expected.length;
  const m = actual.length;
  if (n * m > 250_000) {
    const matched: SequenceDiff<T>['matched'] = [];
    const removed: SequenceDiff<T>['removed'] = [];
    const added: SequenceDiff<T>['added'] = [];
    for (let i = 0; i < Math.max(n, m); i++) {
      if (i < n && i < m) {
        if (keyOf(expected[i]) === keyOf(actual[i])) {
          matched.push({ expectedIndex: i, actualIndex: i, expected: expected[i], actual: actual[i] });
        } else {
          removed.push({ index: i, item: expected[i] });
          added.push({ index: i, item: actual[i] });
        }
      } else if (i < n) {
        removed.push({ index: i, item: expected[i] });
      } else {
        added.push({ index: i, item: actual[i] });
      }
    }
    return { added, removed, matched };
  }

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        keyOf(expected[i]) === keyOf(actual[j])
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const matched: SequenceDiff<T>['matched'] = [];
  const removed: SequenceDiff<T>['removed'] = [];
  const added: SequenceDiff<T>['added'] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (keyOf(expected[i]) === keyOf(actual[j])) {
      matched.push({ expectedIndex: i, actualIndex: j, expected: expected[i], actual: actual[j] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      removed.push({ index: i, item: expected[i] });
      i++;
    } else {
      added.push({ index: j, item: actual[j] });
      j++;
    }
  }
  while (i < n) removed.push({ index: i, item: expected[i++] });
  while (j < m) added.push({ index: j, item: actual[j++] });
  return { added, removed, matched };
}

function describeBlock(b: BaselineBlockDetail): string {
  const level = b.level !== undefined ? ` L${b.level}` : '';
  const skipped = b.skipped ? ' skipped' : '';
  const page = b.page !== undefined ? ` p${b.page}` : '';
  const text = b.textPreview ? `「${b.textPreview}」` : `#${b.textHash.slice(0, 8)}`;
  return `${b.role}${level}${skipped}${page} ${text}`;
}

function describeSentence(s: BaselineSentenceDetail): string {
  const level = s.level !== undefined ? ` L${s.level}` : '';
  const text = s.textPreview ? `「${s.textPreview}」` : `#${s.textHash.slice(0, 8)}`;
  return `${s.role}${level} ${s.lang} ${text}`;
}

function describeSpoken(s: BaselineSpokenDetail | null): string {
  if (!s) return '(不可朗讀)';
  const text = s.preview ? `「${s.preview}」` : `#${s.hash.slice(0, 8)}`;
  return `${s.chars} chars ${text}`;
}

function pushCapped(lines: string[], items: string[]): void {
  for (const item of items.slice(0, MAX_DETAIL_ITEMS)) lines.push(item);
  if (items.length > MAX_DETAIL_ITEMS) {
    lines.push(`- …其餘 ${items.length - MAX_DETAIL_ITEMS} 筆省略`);
  }
}

/**
 * 比對實際 baseline 與磁碟上的 expected，產出摘要＋逐項明細。
 * expected 為 v1（無明細）時仍比彙總欄位，並把「需更新至 v2」列為差異。
 */
export function diffBaseline(actual: CorpusBaseline, expected: StoredBaseline): BaselineDiff {
  const summary: string[] = [];
  const detailLines: string[] = [];

  if (expected.version !== 2) {
    summary.push(`baseline version: ${expected.version ?? 1} -> 2（需更新至 v2 明細格式）`);
  }
  if (actual.blockCount !== expected.blockCount) {
    summary.push(`blockCount: ${expected.blockCount} -> ${actual.blockCount}`);
  }
  if (JSON.stringify(actual.roleCounts) !== JSON.stringify(expected.roleCounts)) {
    summary.push(
      `roleCounts: ${JSON.stringify(expected.roleCounts)} -> ${JSON.stringify(actual.roleCounts)}`
    );
  }
  if (actual.sentenceCount !== expected.sentenceCount) {
    summary.push(`sentenceCount: ${expected.sentenceCount} -> ${actual.sentenceCount}`);
  }
  if (actual.totalBillableChars !== expected.totalBillableChars) {
    summary.push(
      `totalBillableChars: ${expected.totalBillableChars} -> ${actual.totalBillableChars}`
    );
  }
  const changedHashes = actual.sentenceHashes.filter(
    (h, idx) => h !== expected.sentenceHashes[idx]
  ).length;
  if (actual.sentenceHashes.length !== expected.sentenceHashes.length || changedHashes > 0) {
    summary.push(
      `sentenceHashes: ${expected.sentenceHashes.length} 句 -> ${actual.sentenceHashes.length} 句，` +
        `索引對齊下 ${changedHashes} 句 hash 異動`
    );
  }

  if (!expected.blocks || !expected.sentences || !expected.spoken) {
    if (summary.length > 0) {
      detailLines.push('- （舊版 baseline 無明細，無法逐項比對；更新至 v2 後即可逐項審查）');
    }
    return { hasDiff: summary.length > 0, summary, detailLines };
  }

  // blocks：以 textHash 對齊，同文但 role/level/skipped/page 改變列為「改」
  const blockDiff = diffSequence(expected.blocks, actual.blocks, (b) => b.textHash);
  const blockChanged: string[] = [];
  for (const pair of blockDiff.matched) {
    const e = pair.expected;
    const a = pair.actual;
    const changes: string[] = [];
    if (e.role !== a.role) changes.push(`role ${e.role} -> ${a.role}`);
    if (e.level !== a.level) changes.push(`level ${e.level ?? '-'} -> ${a.level ?? '-'}`);
    if (e.skipped !== a.skipped) changes.push(`skipped ${e.skipped} -> ${a.skipped}`);
    if (e.page !== a.page) changes.push(`page ${e.page ?? '-'} -> ${a.page ?? '-'}`);
    if (changes.length > 0) {
      blockChanged.push(
        `- 改 block[${pair.actualIndex}] ${changes.join('；')}：${describeBlock(a)}`
      );
    }
  }
  if (blockDiff.added.length || blockDiff.removed.length || blockChanged.length) {
    detailLines.push(
      `#### blocks（+${blockDiff.added.length} / -${blockDiff.removed.length} / 改 ${blockChanged.length}）`
    );
    pushCapped(detailLines, [
      ...blockDiff.removed.map((r) => `- 刪 block[${r.index}] ${describeBlock(r.item)}`),
      ...blockDiff.added.map((a) => `- 增 block[${a.index}] ${describeBlock(a.item)}`),
      ...blockChanged,
    ]);
    summary.push(
      `blocks 明細：+${blockDiff.added.length} / -${blockDiff.removed.length} / 改 ${blockChanged.length}`
    );
  }

  // sentences：以 textHash 對齊，同文但 role/level/lang 改變列為「改」
  const sentenceDiff = diffSequence(expected.sentences, actual.sentences, (s) => s.textHash);
  const sentenceChanged: string[] = [];
  for (const pair of sentenceDiff.matched) {
    const e = pair.expected;
    const a = pair.actual;
    const changes: string[] = [];
    if (e.role !== a.role) changes.push(`role ${e.role} -> ${a.role}`);
    if (e.level !== a.level) changes.push(`level ${e.level ?? '-'} -> ${a.level ?? '-'}`);
    if (e.lang !== a.lang) changes.push(`lang ${e.lang} -> ${a.lang}`);
    if (changes.length > 0) {
      sentenceChanged.push(
        `- 改 sentence[${pair.actualIndex}] ${changes.join('；')}：${describeSentence(a)}`
      );
    }
  }
  if (sentenceDiff.added.length || sentenceDiff.removed.length || sentenceChanged.length) {
    detailLines.push(
      `#### sentences（+${sentenceDiff.added.length} / -${sentenceDiff.removed.length} / 改 ${sentenceChanged.length}）`
    );
    pushCapped(detailLines, [
      ...sentenceDiff.removed.map((r) => `- 刪 sentence[${r.index}] ${describeSentence(r.item)}`),
      ...sentenceDiff.added.map((a) => `- 增 sentence[${a.index}] ${describeSentence(a.item)}`),
      ...sentenceChanged,
    ]);
    summary.push(
      `sentences 明細：+${sentenceDiff.added.length} / -${sentenceDiff.removed.length} / 改 ${sentenceChanged.length}`
    );
  }

  // spoken：以 hash 對齊（null 視為同一 key），增刪即朗讀稿內容變化
  const spokenDiff = diffSequence(expected.spoken, actual.spoken, (s) => s?.hash ?? 'null');
  if (spokenDiff.added.length || spokenDiff.removed.length) {
    detailLines.push(`#### spoken（+${spokenDiff.added.length} / -${spokenDiff.removed.length}）`);
    pushCapped(detailLines, [
      ...spokenDiff.removed.map((r) => `- 刪 spoken[${r.index}] ${describeSpoken(r.item)}`),
      ...spokenDiff.added.map((a) => `- 增 spoken[${a.index}] ${describeSpoken(a.item)}`),
    ]);
    summary.push(`spoken 明細：+${spokenDiff.added.length} / -${spokenDiff.removed.length}`);
  }

  return { hasDiff: summary.length > 0, summary, detailLines };
}

export interface DiffReportEntry {
  caseId: string;
  scope: 'public' | 'private';
  diff: BaselineDiff;
  /** UPDATE 模式下是否已寫入新 baseline */
  updated?: boolean;
  /** 無法比對的原因（如 baseline 缺失） */
  note?: string;
}

/** 產出 corpus/.diff-report.md 的完整內容（Q-18 人審用） */
export function renderDiffReport(entries: DiffReportEntry[], mode: 'check' | 'update'): string {
  const lines: string[] = [
    '# Corpus baseline 差異報告',
    '',
    `- 模式：${mode === 'update' ? 'UPDATE（已寫入新 baseline）' : 'CHECK（比對失敗，未寫入）'}`,
    `- 產出時間：${new Date().toISOString()}`,
    '',
    '> Q-18 流程：更新 baseline 必須附本報告逐案例人審；每一項差異都要能分類為',
    '> 「預期行為變更」或「回歸」，未分類差異＝失敗。禁止無腦更新（見 corpus/README.md）。',
    '',
  ];
  if (entries.length === 0) {
    lines.push('（無差異）', '');
    return lines.join('\n');
  }
  for (const entry of entries) {
    lines.push(`## [${entry.scope}] ${entry.caseId}`, '');
    if (entry.note) lines.push(`- ${entry.note}`);
    if (entry.updated) lines.push('- 已寫入新 baseline（v2）');
    if (!entry.diff.hasDiff && !entry.note) {
      lines.push('- 無差異');
    }
    for (const line of entry.diff.summary) lines.push(`- ${line}`);
    if (entry.diff.detailLines.length > 0) {
      lines.push('', ...entry.diff.detailLines);
    }
    lines.push('');
  }
  return lines.join('\n');
}
