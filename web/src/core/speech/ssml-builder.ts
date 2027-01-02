import type { VoiceTier } from '@reader/shared';
import { resolveVoiceTier } from '@reader/shared/contract';
import { PUA_CHAR_RE, puaRunRe } from '../pua';

const PUA_PAUSE_TIME = '300ms';

export type SsmlNode =
  | { type: 'text'; text: string }
  | { type: 'break'; time: string }
  | { type: 'prosody'; rate?: string; pitch?: string; volume?: string; children: SsmlNode[] }
  | { type: 'phoneme'; alphabet: string; ph: string; text: string }
  | { type: 'say-as'; interpretAs: string; format?: string; text: string }
  | { type: 'sub'; alias: string; text: string };

export interface ProsodySpec {
  beforeBreak?: string;
  afterBreak?: string;
  rate?: string;
  pitch?: string;
  /** 僅於段落末句加上的結尾停頓（例如 body 段落末句 320ms） */
  blockEndBreak?: string;
}

export interface TierSsmlCapabilities {
  supportsPitch: boolean;
  supportsVolume: boolean;
  supportsPhoneme: boolean;
  supportsSayAs: boolean;
  supportsSub: boolean;
}

/** 各 GCP Cloud TTS 語音等級的 SSML 支援能力矩陣 */
export const TIER_SSML_CAPABILITIES: Record<VoiceTier, TierSsmlCapabilities> = {
  wavenet: {
    supportsPitch: true,
    supportsVolume: true,
    supportsPhoneme: true,
    supportsSayAs: true,
    supportsSub: true,
  },
  neural2: {
    supportsPitch: true,
    supportsVolume: true,
    supportsPhoneme: true,
    supportsSayAs: true,
    supportsSub: true,
  },
  chirp3_hd: {
    supportsPitch: false,
    supportsVolume: false,
    supportsPhoneme: true,
    supportsSayAs: true,
    supportsSub: true,
  },
};

/**
 * 依聲線名稱推斷語音層級：判定邏輯與後端共用 shared/contract 的
 * resolveVoiceTier（S9 單一真相，避免宣告與後端權威判定漂移誤拒）；
 * 無法判定時前端退回設定值，後端將以 TIER_MISMATCH 拒絕並提示改選聲線。
 */
export function inferVoiceTier(voiceName: string, fallback: VoiceTier): VoiceTier {
  return resolveVoiceTier(voiceName) ?? fallback;
}

/**
 * 濾除 XML 1.0 非法控制字元並跳脫保留字元（& < > " '）。
 */
export function escapeXml(text: string): string {
  return text
    .replace(/[\v\f]/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function serializeNode(node: SsmlNode, cap: TierSsmlCapabilities): string {
  switch (node.type) {
    case 'text':
      return escapeXml(node.text);
    case 'break':
      return `<break time="${escapeXml(node.time)}"/>`;
    case 'prosody': {
      const attrs: string[] = [];
      if (node.rate) attrs.push(`rate="${escapeXml(node.rate)}"`);
      if (node.pitch && cap.supportsPitch) attrs.push(`pitch="${escapeXml(node.pitch)}"`);
      if (node.volume && cap.supportsVolume) attrs.push(`volume="${escapeXml(node.volume)}"`);
      const inner = node.children.map((c) => serializeNode(c, cap)).join('');
      return attrs.length > 0 ? `<prosody ${attrs.join(' ')}>${inner}</prosody>` : inner;
    }
    case 'phoneme':
      if (!cap.supportsPhoneme) return escapeXml(node.text);
      return `<phoneme alphabet="${escapeXml(node.alphabet)}" ph="${escapeXml(node.ph)}">${escapeXml(node.text)}</phoneme>`;
    case 'say-as': {
      if (!cap.supportsSayAs) return escapeXml(node.text);
      const fmt = node.format ? ` format="${escapeXml(node.format)}"` : '';
      return `<say-as interpret-as="${escapeXml(node.interpretAs)}"${fmt}>${escapeXml(node.text)}</say-as>`;
    }
    case 'sub':
      if (!cap.supportsSub) return escapeXml(node.text);
      return `<sub alias="${escapeXml(node.alias)}">${escapeXml(node.text)}</sub>`;
  }
}

/** 將節點樹中未對映 PUA 造字轉為短暫停頓 `<break>`，避免 TTS 唸出亂碼或沉默異常 */
export function expandPuaToBreaks(nodes: readonly SsmlNode[]): SsmlNode[] {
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

/** 合併相鄰純文字 SSML 節點並整理多餘空白與首尾空白 */
export function normalizeInlineSsmlNodes(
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
 * 依區塊韻律規格與段落結尾旗標組裝 SSML 節點樹（支援純文字或含 phoneme/sub 的子節點陣列）。
 */
export function buildRoleSsmlNodes(
  content: string | readonly SsmlNode[],
  prosody: ProsodySpec,
  isBlockEnd: boolean
): SsmlNode[] {
  const innerNodes: SsmlNode[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : [...content];
  const nodes: SsmlNode[] = [];
  if (prosody.beforeBreak) {
    nodes.push({ type: 'break', time: prosody.beforeBreak });
  }
  if (prosody.rate || prosody.pitch) {
    nodes.push({
      type: 'prosody',
      rate: prosody.rate,
      pitch: prosody.pitch,
      children: innerNodes,
    });
  } else {
    nodes.push(...innerNodes);
  }
  if (isBlockEnd && prosody.blockEndBreak) {
    nodes.push({ type: 'break', time: prosody.blockEndBreak });
  } else if (prosody.afterBreak) {
    nodes.push({ type: 'break', time: prosody.afterBreak });
  }
  return nodes;
}

/**
 * 將 SSML 節點樹依語音等級能力矩陣序列化為合法 `<speak>...</speak>` 字串。
 */
export function serializeSsml(nodes: readonly SsmlNode[], tier: VoiceTier): string {
  const cap = TIER_SSML_CAPABILITIES[tier];
  const inner = nodes.map((n) => serializeNode(n, cap)).join('');
  return `<speak>${inner}</speak>`;
}

/**
 * 以標準 DOMParser 驗證序列化後的 SSML 是否為結構合法的 XML（且根元素為 `<speak>`）。
 */
export function validateSsmlWellFormed(xml: string): { valid: boolean; error?: string } {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const parserError = doc.getElementsByTagName('parsererror')[0];
  if (parserError) {
    return { valid: false, error: parserError.textContent?.trim() || 'XML 語法錯誤' };
  }
  if (doc.documentElement?.tagName !== 'speak') {
    return { valid: false, error: `根元素應為 <speak>，實際為 <${doc.documentElement?.tagName ?? ''}>` };
  }
  return { valid: true };
}
