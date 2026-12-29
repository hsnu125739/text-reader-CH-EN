import type {
  DocumentRecord,
  LexiconEntry,
  SentenceItem,
  UserSettings,
  VoiceTier,
} from '@reader/shared';
import {
  BARE_URL_RE,
  CH_VERSE_RUN_RE,
  COLON_BIBLE_REF_RE,
  FOOTNOTE_RE,
  formatChVerseRun,
  formatColonBibleRef,
  FULL_COLON_BIBLE_REF_RE,
  HAS_CITATION_CUE_RE,
  hasSpeakableContent,
  INLINE_DASH_CITATION_RE,
  isPureCitationList,
  isValidChVerseRun,
  isValidColonBibleRef,
  PAREN_CITATION_RE,
  TRAILING_DASH_CITATION_RE,
} from '../cleaner';
import { detectDocumentFeatures } from '../features';
import { getEffectiveCategory } from '../rule-registry';
import { applyReplaceLexiconToText, scanLexiconSpans } from './lexicon';
import { scanNormalizerSpans } from './normalizer';
import {
  DEFAULT_PROSODY_BY_ROLE,
  resolveReadingProfile,
  type ReadingProfile,
  type SpanActionKind,
  type SpanType,
} from './options';
import {
  buildRoleSsmlNodes,
  inferVoiceTier,
  serializeSsml,
  type SsmlNode,
} from './ssml-builder';

export interface Span {
  start: number;
  end: number;
  type: SpanType;
  priority: number;
  /** 該標註套用 drop / replace 時的目標文字（如保留未重複標點或展開書卷全名） */
  replacement?: string;
  /** 具體規則說明（供朗讀稿差異提示顯示） */
  reason?: string;
  /** 發音詞典動作型別（僅 type === 'lexicon' 使用） */
  lexiconAction?: LexiconEntry['action'];
  /** 發音詞典值（替換文字、拼音或別名） */
  lexiconValue?: string;
}

export interface SpanEdit {
  start: number;
  end: number;
  from: string;
  to: string;
  spanType: SpanType;
  /** 具體規則原因（缺省時 UI 退回 SPAN_TYPE_LABELS[spanType]） */
  reason?: string;
}

export interface SpokenSentence {
  sentenceId: string;
  blockId: string;
  display: string;
  spoken: string;
  edits: SpanEdit[];
  billableChars: number;
  /** 已組裝完成之 SSML 節點樹（含韻律與 phoneme/sub，供 ssml.ts 直接序列化） */
  ssmlNodes?: SsmlNode[];
}

export interface DocumentScript {
  sentences: SpokenSentence[];
  totalBillableChars: number;
  plainText: string;
}

export interface RenderSentenceOptions {
  ssmlEnabled?: boolean;
  tier?: VoiceTier;
}

/** 供 UI 朗讀稿檢視顯示的標註類型說明 */
export const SPAN_TYPE_LABELS: Record<SpanType, string> = {
  citation_paren: '括號經文出處',
  citation_dash: '破折號經文出處',
  bible_ref: '聖經書卷展開',
  url: '長網址省略',
  footnote_mark: '註腳編號省略',
  normalizer: '文字口語正規化',
  lexicon: '發音詞典修正',
};

const SPAN_PRIORITY: Record<SpanType, number> = {
  url: 50,
  footnote_mark: 40,
  citation_paren: 30,
  citation_dash: 25,
  bible_ref: 10,
  normalizer: 8,
  lexicon: 7,
};

function scanAllSpans(text: string, lexiconEntries?: readonly LexiconEntry[]): Span[] {
  const candidates: Span[] = [];

  for (const m of text.matchAll(BARE_URL_RE)) {
    if (m.index !== undefined && m[0].length > 30) {
      candidates.push({
        start: m.index,
        end: m.index + m[0].length,
        type: 'url',
        priority: SPAN_PRIORITY.url,
        replacement: '',
      });
    }
  }

  for (const m of text.matchAll(FOOTNOTE_RE)) {
    if (m.index !== undefined) {
      candidates.push({
        start: m.index,
        end: m.index + m[0].length,
        type: 'footnote_mark',
        priority: SPAN_PRIORITY.footnote_mark,
        replacement: '',
      });
    }
  }

  for (const m of text.matchAll(PAREN_CITATION_RE)) {
    if (m.index === undefined) continue;
    const [full, inner, afterPunct] = m;
    if (!isPureCitationList(inner)) continue;

    const offset = m.index;
    const prevChar = text.slice(0, offset).trimEnd().slice(-1);
    if (afterPunct) {
      if (prevChar === afterPunct) {
        candidates.push({
          start: offset,
          end: offset + full.length,
          type: 'citation_paren',
          priority: SPAN_PRIORITY.citation_paren,
          replacement: '',
        });
      } else {
        candidates.push({
          start: offset,
          end: offset + full.length - afterPunct.length,
          type: 'citation_paren',
          priority: SPAN_PRIORITY.citation_paren,
          replacement: '',
        });
      }
    } else {
      const innerEnd = inner.trim().match(/[，。；：？！]$/)?.[0] ?? '';
      const keep = prevChar === innerEnd ? '' : innerEnd;
      candidates.push({
        start: offset,
        end: offset + full.length,
        type: 'citation_paren',
        priority: SPAN_PRIORITY.citation_paren,
        replacement: keep,
      });
    }
  }

  for (const m of text.matchAll(INLINE_DASH_CITATION_RE)) {
    if (m.index === undefined) continue;
    const [full, candidate, trailingPunct] = m;
    if (!HAS_CITATION_CUE_RE.test(candidate) || !isPureCitationList(candidate)) continue;
    candidates.push({
      start: m.index,
      end: m.index + full.length - trailingPunct.length,
      type: 'citation_dash',
      priority: SPAN_PRIORITY.citation_dash,
      replacement: '',
    });
  }

  const trailingDash = text.match(TRAILING_DASH_CITATION_RE);
  if (trailingDash && trailingDash.index !== undefined) {
    const [, candidate, trailingPunct] = trailingDash;
    if (!trailingPunct && HAS_CITATION_CUE_RE.test(candidate) && isPureCitationList(candidate)) {
      candidates.push({
        start: trailingDash.index,
        end: text.length,
        type: 'citation_dash',
        priority: SPAN_PRIORITY.citation_dash,
        replacement: '',
      });
    }
  }

  for (const m of text.matchAll(FULL_COLON_BIBLE_REF_RE)) {
    if (m.index === undefined) continue;
    const [full, fullBook, ch1, v1, ch2, v2, part] = m;
    if (!isValidColonBibleRef(fullBook, ch1, ch2)) continue;
    candidates.push({
      start: m.index,
      end: m.index + full.length,
      type: 'bible_ref',
      priority: SPAN_PRIORITY.bible_ref + 2,
      replacement: formatColonBibleRef(fullBook, ch1, v1, ch2, v2, part),
    });
  }

  for (const m of text.matchAll(COLON_BIBLE_REF_RE)) {
    if (m.index === undefined) continue;
    const [full, prefix, abbr, ch1, v1, ch2, v2, part] = m;
    if (!isValidColonBibleRef(abbr, ch1, ch2)) continue;
    const start = m.index + prefix.length;
    const end = m.index + full.length;
    candidates.push({
      start,
      end,
      type: 'bible_ref',
      priority: SPAN_PRIORITY.bible_ref,
      replacement: formatColonBibleRef(abbr, ch1, v1, ch2, v2, part),
    });
  }

  for (const m of text.matchAll(CH_VERSE_RUN_RE)) {
    if (m.index === undefined) continue;
    const [, prefix, run] = m;
    if (!isValidChVerseRun(run)) continue;
    const start = m.index + prefix.length;
    candidates.push({
      start,
      end: start + run.length,
      type: 'bible_ref',
      priority: SPAN_PRIORITY.bible_ref,
      replacement: formatChVerseRun(run),
    });
  }

  for (const nm of scanNormalizerSpans(text)) {
    candidates.push({
      start: nm.start,
      end: nm.end,
      type: 'normalizer',
      priority: nm.priority,
      replacement: nm.replacement,
      reason: nm.reason,
    });
  }

  if (lexiconEntries && lexiconEntries.length > 0) {
    for (const lm of scanLexiconSpans(text, lexiconEntries)) {
      candidates.push({
        start: lm.start,
        end: lm.end,
        type: 'lexicon',
        priority: SPAN_PRIORITY.lexicon,
        replacement: lm.entry.action === 'phoneme' ? lm.entry.match : lm.entry.value,
        reason: lm.reason,
        lexiconAction: lm.entry.action,
        lexiconValue: lm.entry.value,
      });
    }
  }

  return candidates;
}

function resolveNonOverlappingSpans(candidates: Span[]): Span[] {
  const ordered = [...candidates].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.start !== b.start) return a.start - b.start;
    return b.end - b.start - (a.end - a.start);
  });

  const accepted: Span[] = [];
  for (const cand of ordered) {
    const overlaps = accepted.some((acc) => cand.start < acc.end && cand.end > acc.start);
    if (!overlaps) accepted.push(cand);
  }

  return accepted.sort((a, b) => a.start - b.start);
}

/**
 * 掃描螢幕原文而不修改它，回傳依優先序去重後的非重疊標註清單。
 * 若提供 `spanPolicy`，先濾除政策為 `'keep'` 的標註再解重疊（使容器未略過時內部書卷展開仍可生效）。
 */
export function annotateText(
  text: string,
  spanPolicy?: Partial<Record<SpanType, SpanActionKind>>,
  lexiconEntries?: readonly LexiconEntry[]
): Span[] {
  const raw = scanAllSpans(text, lexiconEntries);
  const active = spanPolicy
    ? raw.filter((span) => spanPolicy[span.type] !== 'keep')
    : raw;
  return resolveNonOverlappingSpans(active);
}

function normalizeInlineSsmlNodes(
  rawNodes: readonly SsmlNode[],
  collapseAllWhitespace: boolean
): SsmlNode[] {
  const spaceRe = collapseAllWhitespace ? /\s{2,}/g : /[ \t]{2,}/g;
  const merged: SsmlNode[] = [];
  for (const node of rawNodes) {
    if (node.type === 'text') {
      const cleaned = node.text.replace(spaceRe, ' ');
      if (!cleaned) continue;
      const prev = merged[merged.length - 1];
      if (prev && prev.type === 'text') {
        prev.text = (prev.text + cleaned).replace(spaceRe, ' ');
      } else {
        merged.push({ type: 'text', text: cleaned });
      }
    } else {
      merged.push(node);
    }
  }
  while (merged.length > 0 && merged[0].type === 'text') {
    const trimmed = merged[0].text.trimStart();
    if (trimmed) {
      merged[0] = { type: 'text', text: trimmed };
      break;
    }
    merged.shift();
  }
  while (merged.length > 0 && merged[merged.length - 1].type === 'text') {
    const last = merged[merged.length - 1];
    if (last.type !== 'text') break;
    const trimmed = last.text.trimEnd();
    if (trimmed) {
      merged[merged.length - 1] = { type: 'text', text: trimmed };
      break;
    }
    merged.pop();
  }
  return merged;
}

/**
 * 依朗讀政策將單句螢幕文字渲染為朗讀稿（含差異編輯紀錄、SSML 節點樹與實際計費字元數）。
 */
export function renderSentenceScript(
  sentence: SentenceItem,
  profile: ReadingProfile,
  options?: RenderSentenceOptions
): SpokenSentence {
  const spans = annotateText(sentence.text, profile.spanPolicy, profile.lexicon);
  const ssmlEnabled = options?.ssmlEnabled ?? true;
  const tier: VoiceTier = options?.tier ?? 'wavenet';

  let cursor = 0;
  const chunks: string[] = [];
  const rawInlineNodes: SsmlNode[] = [];
  const edits: SpanEdit[] = [];
  let droppedCitation = false;
  let hasRichSsmlNodes = false;

  const pushPlain = (text: string) => {
    if (!text) return;
    chunks.push(text);
    rawInlineNodes.push({ type: 'text', text });
  };

  for (const span of spans) {
    const action = profile.spanPolicy[span.type];
    if (action === 'keep') continue;

    if (span.start > cursor) {
      pushPlain(sentence.text.slice(cursor, span.start));
    }

    const from = sentence.text.slice(span.start, span.end);

    if (span.type === 'lexicon' && span.lexiconAction === 'phoneme' && span.lexiconValue) {
      // 純文字模式安全略過 phoneme 標籤；SSML 模式透過節點樹輸出 <phoneme>
      chunks.push(from);
      if (ssmlEnabled) {
        hasRichSsmlNodes = true;
        rawInlineNodes.push({
          type: 'phoneme',
          alphabet: 'pinyin',
          ph: span.lexiconValue,
          text: from,
        });
      } else {
        rawInlineNodes.push({ type: 'text', text: from });
      }
      edits.push({
        start: span.start,
        end: span.end,
        from,
        to: from,
        spanType: 'lexicon',
        ...(span.reason ? { reason: span.reason } : {}),
      });
      cursor = span.end;
      continue;
    }

    if (span.type === 'lexicon' && span.lexiconAction === 'sub' && span.lexiconValue) {
      chunks.push(span.lexiconValue);
      if (ssmlEnabled) {
        hasRichSsmlNodes = true;
        rawInlineNodes.push({
          type: 'sub',
          alias: span.lexiconValue,
          text: from,
        });
      } else {
        rawInlineNodes.push({ type: 'text', text: span.lexiconValue });
      }
      edits.push({
        start: span.start,
        end: span.end,
        from,
        to: span.lexiconValue,
        spanType: 'lexicon',
        ...(span.reason ? { reason: span.reason } : {}),
      });
      cursor = span.end;
      continue;
    }

    let to = action === 'drop' ? (span.replacement ?? '') : (span.replacement ?? from);
    // 書卷展開結果若命中純文字詞典（例如 帖前→帖撒羅尼迦→鐵撒羅尼迦、徒→使徒行傳→使徒行撰），一併修正讀音
    if (
      span.type === 'bible_ref' &&
      profile.spanPolicy.lexicon === 'replace' &&
      profile.lexicon.length > 0
    ) {
      to = applyReplaceLexiconToText(to, profile.lexicon);
    }

    pushPlain(to);
    edits.push({
      start: span.start,
      end: span.end,
      from,
      to,
      spanType: span.type,
      ...(span.reason ? { reason: span.reason } : {}),
    });
    if (span.type === 'citation_paren' || span.type === 'citation_dash') {
      droppedCitation = true;
    }
    cursor = span.end;
  }

  if (cursor < sentence.text.length) {
    pushPlain(sentence.text.slice(cursor));
  }

  let spoken = chunks.join('');
  spoken = droppedCitation
    ? spoken.replace(/\s{2,}/g, ' ').trim()
    : spoken.replace(/[ \t]{2,}/g, ' ').trim();

  if (!hasSpeakableContent(spoken)) {
    return {
      sentenceId: sentence.id,
      blockId: sentence.blockId,
      display: sentence.text,
      spoken: '',
      edits,
      billableChars: 0,
    };
  }

  const prosody = profile.prosody[sentence.role] ?? DEFAULT_PROSODY_BY_ROLE.body;
  const inlineContent: string | readonly SsmlNode[] = hasRichSsmlNodes
    ? normalizeInlineSsmlNodes(rawInlineNodes, droppedCitation)
    : spoken;
  const ssmlNodes = buildRoleSsmlNodes(inlineContent, prosody, sentence.isBlockEnd);
  const billableChars = ssmlEnabled
    ? serializeSsml(ssmlNodes, tier).length
    : spoken.length;

  return {
    sentenceId: sentence.id,
    blockId: sentence.blockId,
    display: sentence.text,
    spoken,
    edits,
    billableChars,
    ssmlNodes,
  };
}

/**
 * 渲染整份文件的朗讀稿、總計費字元數與可匯出的純文字稿（不含 SSML 標籤）。
 */
export function renderDocumentScript(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories' | 'blocks' | 'sentences' | 'features'>,
  settings: Pick<UserSettings, 'ssmlEnabled' | 'zhVoiceName' | 'enVoiceName' | 'defaultTier'> &
    Partial<Pick<UserSettings, 'skipBibleCitations' | 'readingOptions'>>,
  userLexicon?: readonly LexiconEntry[]
): DocumentScript {
  const features = doc.features ?? detectDocumentFeatures(doc.blocks, doc.category);
  const profileCache = new Map<string, ReadingProfile>();
  const sentences: SpokenSentence[] = [];
  let totalBillableChars = 0;

  const blockOrder: string[] = [];
  const spokenByBlock = new Map<string, Array<{ spoken: string; lang: SentenceItem['lang'] }>>();

  for (const sentence of doc.sentences) {
    const category = getEffectiveCategory(doc, sentence.blockId);
    let profile = profileCache.get(category);
    if (!profile) {
      profile = resolveReadingProfile(category, settings, features, userLexicon);
      profileCache.set(category, profile);
    }
    const voiceName = sentence.lang === 'en' ? settings.enVoiceName : settings.zhVoiceName;
    const tier = inferVoiceTier(voiceName, settings.defaultTier);
    const rendered = renderSentenceScript(sentence, profile, {
      ssmlEnabled: settings.ssmlEnabled,
      tier,
    });
    sentences.push(rendered);
    totalBillableChars += rendered.billableChars;

    if (rendered.spoken) {
      let list = spokenByBlock.get(sentence.blockId);
      if (!list) {
        list = [];
        spokenByBlock.set(sentence.blockId, list);
        blockOrder.push(sentence.blockId);
      }
      list.push({ spoken: rendered.spoken, lang: sentence.lang });
    }
  }

  const paragraphs = blockOrder.map((blockId) => {
    const items = spokenByBlock.get(blockId)!;
    let joined = items[0].spoken;
    for (let i = 1; i < items.length; i++) {
      const prev = joined;
      const next = items[i].spoken;
      const needSpace =
        items[i - 1].lang === 'en' ||
        items[i].lang === 'en' ||
        (/[A-Za-z0-9.,!?;:]$/.test(prev) && /^[A-Za-z0-9]/.test(next));
      joined += (needSpace ? ' ' : '') + next;
    }
    return joined;
  });

  return {
    sentences,
    totalBillableChars,
    plainText: paragraphs.join('\n\n'),
  };
}
