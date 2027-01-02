import type {
  BlockRole,
  DocumentRecord,
  SentenceItem,
  VoiceTier,
} from '@reader/shared';
import type {
  UserSettings,
} from '../../types/settings';
import {
  LexiconEntry,
} from '../../types/storage';
import {
  CH_VERSE_RUN_RE,
  COLON_BIBLE_REF_RE,
  formatChVerseRun,
  formatColonBibleRef,
  FULL_COLON_BIBLE_REF_RE,
  HAS_CITATION_CUE_RE,
  hasSpeakableContent,
  inlineDashCitationRe,
  isPureCitationList,
  isValidChVerseRun,
  isValidColonBibleRef,
  parenCitationRe,
  TRAILING_DASH_CITATION_RE,
} from '../../domain/bible';
import { bareUrlRe, footnoteRe } from './speech-text';
import { PUA_CHAR_RE, puaRunRe } from '../pua';
import {
  applyReplaceLexiconToText,
  scanLexiconSpans,
  type VoiceLexiconContext,
} from './lexicon';
import { scanNormalizerSpans } from './normalizer';
import {
  getDocOptionContext,
  getProsodyForSentence,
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

/** 朗讀稿呈現形狀（A2 門面）：不含 SSML 節點樹，UI 只見文字與差異 */
export interface SpokenSentence {
  sentenceId: string;
  blockId: string;
  display: string;
  spoken: string;
  edits: SpanEdit[];
  billableChars: number;
}

/** speech 內部渲染結果：另帶已組裝之 SSML 節點樹供 prepare 序列化，不出門面 */
export interface RenderedSentence extends SpokenSentence {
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
  voiceName?: string;
  slidePageNumber?: number;
  isSlidePageStart?: boolean;
}

const DIALOGUE_WRAP_RE = /^(?:「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+")$/;
const DIALOGUE_SEGMENT_RE = /[「『“][^」』”]+[」』”]|"[^"]+"/g;
const SHEET_VERSE_PREFIX_RE = /^[（(]([一二三四五六七八九十]+|\d+)[）)]\s*/;
const SHEET_CHORUS_PREFIX_RE = /^(?:[（(]副[）)]\s*|副歌\s*[:：]\s*|副歌\s+)/;
const BIBLE_READ_PREFIX_RE = /^讀經\s*[:：]\s*/;
const LEGAL_TO_SIMPLE_NUM: Record<string, string> = {
  壹: '一',
  貳: '二',
  參: '三',
  叁: '三',
  肆: '四',
  伍: '五',
  陸: '六',
  柒: '七',
  捌: '八',
  玖: '九',
  拾: '十',
  拾壹: '十一',
  拾貳: '十二',
  拾參: '十三',
  拾肆: '十四',
  拾伍: '十五',
};

/** 判斷句子是否為獨立引號對白（整句引號包裹或引號內容佔比 >= 70%） */
export function isDialogueSentence(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 3) return false;
  if (DIALOGUE_WRAP_RE.test(trimmed)) return true;
  const matches = trimmed.match(DIALOGUE_SEGMENT_RE);
  if (!matches) return false;
  const quotedChars = matches.reduce((sum, m) => sum + Math.max(0, m.length - 2), 0);
  const speakableLen = trimmed.replace(/[\s「」『』“”"，。！？；：、,.!?;:]/g, '').length;
  return speakableLen > 0 && quotedChars / speakableLen >= 0.7;
}

const BIBLE_TOKEN_LEVEL_UNIT: Record<string, string> = {
  CJK_UPPER: '大點',
  CJK_LOWER: '中點',
  DECIMAL: '小點',
  ALPHA_LOWER: '次小點',
  ALPHA_UPPER: '次小點',
};

function matchBibleHeadingPrefix(
  sentence: Pick<SentenceItem, 'role' | 'text' | 'numbering'>,
  headingStyle: 'original' | 'spoken_level',
  normalizeEnabled: boolean
): { rawPrefixLen: number; displayPrefix: string; spokenPrefix: string } | null {
  if (sentence.role !== 'numbered' || !sentence.numbering || sentence.numbering.isBullet) {
    return null;
  }
  const { tokenType, rawToken, prefixLen } = sentence.numbering;
  if (prefixLen <= 0 || prefixLen >= sentence.text.length) return null;
  const unit = BIBLE_TOKEN_LEVEL_UNIT[tokenType];
  if (!unit) return null;

  const spokenNum =
    tokenType === 'CJK_UPPER' ? (LEGAL_TO_SIMPLE_NUM[rawToken] ?? rawToken) : rawToken;
  const originalToken =
    tokenType === 'CJK_UPPER' && normalizeEnabled && (rawToken === '參' || rawToken === '叁')
      ? '三'
      : rawToken;
  return {
    rawPrefixLen: prefixLen,
    displayPrefix: sentence.text.slice(0, prefixLen),
    spokenPrefix: headingStyle === 'spoken_level' ? `第${spokenNum}${unit}，` : originalToken,
  };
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

function scanAllSpans(
  text: string,
  lexiconEntries?: readonly LexiconEntry[],
  voiceCtx?: VoiceLexiconContext
): Span[] {
  const candidates: Span[] = [];

  for (const m of text.matchAll(bareUrlRe())) {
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

  for (const m of text.matchAll(footnoteRe())) {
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

  for (const m of text.matchAll(parenCitationRe())) {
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

  for (const m of text.matchAll(inlineDashCitationRe())) {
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

  if (voiceCtx || (lexiconEntries && lexiconEntries.length > 0)) {
    for (const lm of scanLexiconSpans(text, lexiconEntries ?? [], voiceCtx)) {
      candidates.push({
        start: lm.start,
        end: lm.end,
        type: 'lexicon',
        priority: SPAN_PRIORITY.lexicon,
        replacement: lm.entry.action === 'phoneme' ? text.slice(lm.start, lm.end) : lm.entry.value,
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
  lexiconEntries?: readonly LexiconEntry[],
  voiceCtx?: VoiceLexiconContext
): Span[] {
  const raw = scanAllSpans(text, lexiconEntries, voiceCtx);
  const active = spanPolicy
    ? raw.filter((span) => spanPolicy[span.type] !== 'keep')
    : raw;
  return resolveNonOverlappingSpans(active);
}

const PUA_PAUSE_TIME = '300ms';

function expandPuaToBreaks(nodes: readonly SsmlNode[]): SsmlNode[] {
  const out: SsmlNode[] = [];
  for (const node of nodes) {
    if (node.type !== 'text' || !PUA_CHAR_RE.test(node.text)) {
      out.push(node);
      continue;
    }
    let lastIndex = 0;
    for (const m of node.text.matchAll(puaRunRe())) {
      if (m.index > lastIndex) {
        out.push({ type: 'text', text: node.text.slice(lastIndex, m.index) });
      }
      out.push({ type: 'break', time: PUA_PAUSE_TIME });
      lastIndex = m.index + m[0].length;
    }
    if (lastIndex < node.text.length) {
      out.push({ type: 'text', text: node.text.slice(lastIndex) });
    }
  }
  return out;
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

const ANNOUNCE_NOTICE_BY_ROLE: Partial<Record<BlockRole, string>> = {
  code: '此處有一段程式碼。',
  caption: '此處有一張圖表說明。',
  table: '此處有一個表格。',
  footnote: '此處有一則註腳。',
};

/**
 * 依朗讀政策將單句螢幕文字渲染為朗讀稿（含差異編輯紀錄、SSML 節點樹與實際計費字元數）。
 */
export function renderSentenceScript(
  sentence: SentenceItem,
  profile: ReadingProfile,
  options?: RenderSentenceOptions
): RenderedSentence {
  const ssmlEnabled = options?.ssmlEnabled ?? true;
  const tier: VoiceTier = options?.tier ?? 'wavenet';
  const roleAction = profile.rolePolicy[sentence.role] ?? 'read';

  if (roleAction === 'skip') {
    return {
      sentenceId: sentence.id,
      blockId: sentence.blockId,
      display: sentence.text,
      spoken: '',
      edits: [],
      billableChars: 0,
    };
  }

  if (roleAction === 'announce') {
    const notice = sentence.id.endsWith('-s0')
      ? (ANNOUNCE_NOTICE_BY_ROLE[sentence.role] ?? '')
      : '';
    if (!notice) {
      return {
        sentenceId: sentence.id,
        blockId: sentence.blockId,
        display: sentence.text,
        spoken: '',
        edits: [],
        billableChars: 0,
      };
    }
    const prosody = getProsodyForSentence(profile.prosody, sentence.role, sentence.level);
    const ssmlNodes = buildRoleSsmlNodes(notice, prosody, true);
    const billableChars = ssmlEnabled
      ? serializeSsml(ssmlNodes, tier).length
      : notice.length;
    return {
      sentenceId: sentence.id,
      blockId: sentence.blockId,
      display: sentence.text,
      spoken: notice,
      edits: [],
      billableChars,
      ssmlNodes,
    };
  }

  const voiceCtx: VoiceLexiconContext | undefined =
    profile.spanPolicy.lexicon === 'replace' && sentence.lang !== 'en'
      ? {
          voiceName: options?.voiceName,
          tier,
          twLocalization: profile.twLocalizationEnabled,
        }
      : undefined;
  const spans = annotateText(sentence.text, profile.spanPolicy, profile.lexicon, voiceCtx);

  const chunks: string[] = [];
  const rawInlineNodes: SsmlNode[] = [];
  const edits: SpanEdit[] = [];
  let droppedCitation = false;
  let hasRichSsmlNodes = false;
  let prefixNodes: SsmlNode[] = [];
  let prefixText = '';
  let bodyStartOffset = 0;
  let slidePageNotice = '';

  const isFirstInBlock = sentence.id.endsWith('-s0');
  if (
    profile.category === 'slides' &&
    profile.announceSlidePage &&
    options?.isSlidePageStart &&
    options.slidePageNumber !== undefined
  ) {
    slidePageNotice = `第${options.slidePageNumber}頁。`;
  }

  if (profile.category === 'sheet_music' && isFirstInBlock) {
    const chorusMatch = sentence.text.match(SHEET_CHORUS_PREFIX_RE);
    const verseMatch = !chorusMatch ? sentence.text.match(SHEET_VERSE_PREFIX_RE) : null;
    if (chorusMatch) {
      prefixText = '副歌，';
      bodyStartOffset = chorusMatch[0].length;
    } else if (verseMatch) {
      prefixText = `第${verseMatch[1]}節，`;
      bodyStartOffset = verseMatch[0].length;
    }
  } else if (profile.category === 'bible_outline' && isFirstInBlock) {
    const readMatch = sentence.text.match(BIBLE_READ_PREFIX_RE);
    if (readMatch) {
      prefixText = '本篇讀經：';
      bodyStartOffset = readMatch[0].length;
    } else {
      const hp = matchBibleHeadingPrefix(
        sentence,
        profile.bibleHeadingStyle,
        profile.spanPolicy.normalizer === 'replace'
      );
      if (hp && hp.rawPrefixLen < sentence.text.length) {
        prefixText =
          profile.bibleHeadingStyle === 'original' ? `${hp.spokenPrefix} ` : hp.spokenPrefix;
        bodyStartOffset = hp.rawPrefixLen;
        if (ssmlEnabled) {
          hasRichSsmlNodes = true;
          prefixNodes = [
            { type: 'text', text: hp.spokenPrefix },
            { type: 'break', time: '220ms' },
          ];
        }
      }
    }
  }

  const pushPlain = (text: string) => {
    if (!text) return;
    chunks.push(text);
    rawInlineNodes.push({ type: 'text', text });
  };

  if (slidePageNotice) {
    pushPlain(slidePageNotice);
  }
  if (prefixNodes.length > 0) {
    chunks.push(prefixText);
    rawInlineNodes.push(...prefixNodes);
  } else if (prefixText) {
    pushPlain(prefixText);
  }
  let cursor = bodyStartOffset;

  for (const span of spans) {
    if (span.end <= bodyStartOffset) continue;
    const spanStart = Math.max(span.start, bodyStartOffset);
    const action = profile.spanPolicy[span.type];
    if (action === 'keep') continue;

    if (spanStart > cursor) {
      pushPlain(sentence.text.slice(cursor, spanStart));
    }

    const from = sentence.text.slice(spanStart, span.end);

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
      (profile.lexicon.length > 0 || voiceCtx)
    ) {
      to = applyReplaceLexiconToText(to, profile.lexicon, voiceCtx);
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
  const hasUnmappedPua = PUA_CHAR_RE.test(spoken);
  if (hasUnmappedPua) {
    spoken = spoken.replace(puaRunRe(), ' ');
  }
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

  const baseProsody = getProsodyForSentence(profile.prosody, sentence.role, sentence.level);
  let prosody = baseProsody;
  if (profile.hasDialogue && profile.dialogueProsodyEnabled && isDialogueSentence(sentence.text)) {
    prosody = {
      beforeBreak: '160ms',
      afterBreak: '160ms',
      rate: '103%',
      ...(baseProsody.blockEndBreak ? { blockEndBreak: baseProsody.blockEndBreak } : {}),
    };
  }
  if (slidePageNotice) {
    prosody = { ...prosody, beforeBreak: '500ms' };
  }
  if (sentence.sceneBreakAfter) {
    prosody = { ...prosody, afterBreak: undefined, blockEndBreak: '900ms' };
  }

  const inlineContent: string | readonly SsmlNode[] =
    hasRichSsmlNodes || hasUnmappedPua
      ? expandPuaToBreaks(normalizeInlineSsmlNodes(rawInlineNodes, droppedCitation))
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

/** 依句子語系、角色提示狀態與中英雙第二聲線設定決定實際朗讀聲線（單一真相來源） */
export function resolveSentenceVoiceName(
  sentence: Pick<SentenceItem, 'text' | 'lang' | 'role'>,
  profile: Pick<ReadingProfile, 'rolePolicy' | 'hasDialogue'>,
  settings: Pick<UserSettings, 'zhVoiceName' | 'enVoiceName'> &
    Partial<Pick<UserSettings, 'zhDialogueVoiceName' | 'enDialogueVoiceName'>>
): string {
  const isAnnounce = profile.rolePolicy[sentence.role] === 'announce';
  if (isAnnounce) return settings.zhVoiceName;
  if (profile.hasDialogue && isDialogueSentence(sentence.text)) {
    if (sentence.lang === 'en' && settings.enDialogueVoiceName) {
      return settings.enDialogueVoiceName;
    }
    if (sentence.lang === 'zh' && settings.zhDialogueVoiceName) {
      return settings.zhDialogueVoiceName;
    }
  }
  return sentence.lang === 'en' ? settings.enVoiceName : settings.zhVoiceName;
}

/**
 * 渲染整份文件的朗讀稿、總計費字元數與可匯出的純文字稿（不含 SSML 標籤）。
 */
export function renderDocumentScript(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories' | 'blocks' | 'sentences' | 'features'>,
  settings: Pick<UserSettings, 'ssmlEnabled' | 'zhVoiceName' | 'enVoiceName' | 'defaultTier'> &
    Partial<
      Pick<
        UserSettings,
        'skipBibleCitations' | 'readingOptions' | 'zhDialogueVoiceName' | 'enDialogueVoiceName'
      >
    >,
  userLexicon?: readonly LexiconEntry[]
): DocumentScript {
  const docCtx = getDocOptionContext(doc);
  const features = docCtx.features;
  const blockPageMap = new Map<string, number | undefined>();
  for (const b of doc.blocks) blockPageMap.set(b.id, b.pageNumber);
  const profileCache = new Map<string, ReadingProfile>();
  const sentences: SpokenSentence[] = [];
  let totalBillableChars = 0;
  let prevSlidePage: number | undefined;

  const blockOrder: string[] = [];
  const spokenByBlock = new Map<string, Array<{ spoken: string; lang: SentenceItem['lang'] }>>();

  const fallbackCategory = doc.category ?? 'prose';
  for (const sentence of doc.sentences) {
    const pageNumber = blockPageMap.get(sentence.blockId);
    const category =
      (doc.pageCategories && pageNumber !== undefined
        ? doc.pageCategories[pageNumber]
        : undefined) ?? fallbackCategory;
    let profile = profileCache.get(category);
    if (!profile) {
      profile = resolveReadingProfile(category, settings, features, userLexicon);
      profileCache.set(category, profile);
    }
    const isSlidePageStart =
      profile.category === 'slides' && pageNumber !== undefined && pageNumber !== prevSlidePage;
    if (profile.category === 'slides' && pageNumber !== undefined) {
      prevSlidePage = pageNumber;
    }
    const voiceName = resolveSentenceVoiceName(sentence, profile, settings);
    const tier = inferVoiceTier(voiceName, settings.defaultTier);
    const rendered = renderSentenceScript(sentence, profile, {
      ssmlEnabled: settings.ssmlEnabled,
      tier,
      voiceName,
      slidePageNumber: pageNumber,
      isSlidePageStart,
    });
    const { ssmlNodes: _ssmlNodes, ...spokenSentence } = rendered;
    sentences.push(spokenSentence);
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
