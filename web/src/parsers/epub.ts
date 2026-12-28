import JSZip from 'jszip';
import type { ImportProgress, ParseResult, TextBlock } from '@reader/shared';
import {
  cleanTextForSpeech,
  detectSimpleHeadingRole,
  isDecorativeSeparator,
} from '../core/cleaner';
import { extractBlocksFromElement } from './html';
import { stripFileExtension } from './txt';

const DRM_ERROR = '不支援受 DRM 保護的電子書。';

/** 僅屬字型混淆而非內容 DRM 的演算法清單 */
const FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#RC',
]);

const FONT_EXT_RE = /\.(?:ttf|otf|woff2?|eot)$/i;

function parseXml(xmlText: string): Document {
  return new DOMParser().parseFromString(xmlText, 'application/xml');
}

function getElementsByLocalName(root: Document | Element, localName: string): Element[] {
  const target = localName.toLowerCase();
  const all = Array.from(root.getElementsByTagName('*'));
  return all.filter((el) => {
    const name = (el.localName || el.tagName).toLowerCase();
    return name === target || name.endsWith(`:${target}`);
  });
}

function resolveZipPath(baseDir: string, relativeHref: string): string {
  const cleanHref = relativeHref.split('#')[0].split('?')[0];
  let decoded = cleanHref;
  try {
    decoded = decodeURIComponent(cleanHref);
  } catch {
    // 若 href 含非標準編碼則保留原值
  }

  const combined = baseDir ? `${baseDir}/${decoded}` : decoded;
  const parts: string[] = [];
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

async function detectDrm(zip: JSZip): Promise<boolean> {
  const encFile = zip.file('META-INF/encryption.xml');
  if (!encFile) return false;

  const xmlText = await encFile.async('string');
  const doc = parseXml(xmlText);
  const encryptedNodes = getElementsByLocalName(doc, 'EncryptedData');

  if (encryptedNodes.length === 0) {
    // 檔案存在但無有效結構，若含 EncryptedData 字樣保守視為 DRM
    return /EncryptedData/i.test(xmlText);
  }

  for (const node of encryptedNodes) {
    const methodEl = getElementsByLocalName(node, 'EncryptionMethod')[0];
    const algorithm = methodEl?.getAttribute('Algorithm')?.trim() ?? '';
    const refEl = getElementsByLocalName(node, 'CipherReference')[0];
    const uri = refEl?.getAttribute('URI')?.trim() ?? '';

    const isFontObfuscation =
      FONT_OBFUSCATION_ALGORITHMS.has(algorithm) &&
      (!uri || FONT_EXT_RE.test(uri));

    if (!isFontObfuscation) {
      return true;
    }
  }

  return false;
}

/**
 * 解析 `.epub` 電子書：
 * - 偵測 `META-INF/encryption.xml` 非字型加密內容並回報 DRM 友善錯誤
 * - 依 `META-INF/container.xml` → OPF `spine` 順序讀取各章節 XHTML
 */
export async function parseEpubFile(
  buffer: ArrayBuffer,
  fileName: string,
  onProgress?: (p: ImportProgress) => void
): Promise<ParseResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error('無法解壓縮此 EPUB 檔案，檔案可能已損毀或格式不正確。');
  }

  const hasDrm = await detectDrm(zip);
  if (hasDrm) {
    throw new Error(DRM_ERROR);
  }

  const hasRightsFile = Boolean(zip.file('META-INF/rights.xml'));

  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    if (hasRightsFile) throw new Error(DRM_ERROR);
    throw new Error('無效的 EPUB 檔案：缺少 META-INF/container.xml。');
  }

  const containerXml = await containerFile.async('string');
  const containerDoc = parseXml(containerXml);
  const rootfileEl = getElementsByLocalName(containerDoc, 'rootfile')[0];
  const opfPath = rootfileEl?.getAttribute('full-path')?.trim();

  if (!opfPath) {
    throw new Error('無效的 EPUB 檔案：找不到 OPF 目錄定義。');
  }

  const opfFile = zip.file(opfPath);
  if (!opfFile) {
    throw new Error(hasRightsFile ? DRM_ERROR : `找不到 EPUB 檔案內容：${opfPath}`);
  }

  const opfXml = await opfFile.async('string');
  const opfDoc = parseXml(opfXml);
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';

  const titleEl = getElementsByLocalName(opfDoc, 'title')[0];
  const bookTitle = titleEl?.textContent?.trim() || stripFileExtension(fileName);

  const manifest = new Map<string, { href: string; mediaType: string }>();
  for (const item of getElementsByLocalName(opfDoc, 'item')) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    const mediaType = item.getAttribute('media-type') ?? '';
    if (id && href) {
      manifest.set(id, { href, mediaType });
    }
  }

  const spineRefs = getElementsByLocalName(opfDoc, 'itemref')
    .map((el) => el.getAttribute('idref'))
    .filter((id): id is string => Boolean(id));

  const allBlocks: TextBlock[] = [];
  const totalChapters = spineRefs.length;

  for (let i = 0; i < totalChapters; i++) {
    const entry = manifest.get(spineRefs[i]);
    if (!entry) continue;

    onProgress?.({
      stage: 'parsing',
      message: `正在解析 EPUB 第 ${i + 1} / ${totalChapters} 章…`,
      current: i + 1,
      total: totalChapters,
    });

    const chapterPath = resolveZipPath(opfDir, entry.href);
    const chapterFile = zip.file(chapterPath);
    if (!chapterFile) continue;

    const xhtml = await chapterFile.async('string');
    const parser = new DOMParser();
    let chapterDoc = parser.parseFromString(xhtml, 'application/xhtml+xml');
    if (chapterDoc.getElementsByTagName('parsererror').length > 0 || !chapterDoc.body) {
      chapterDoc = parser.parseFromString(xhtml, 'text/html');
    }

    const root = chapterDoc.body ?? chapterDoc.documentElement;
    if (!root) continue;

    const chapterBlocks = extractBlocksFromElement(root, i + 1);
    allBlocks.push(...chapterBlocks);
  }

  const blocks: TextBlock[] = allBlocks.map((b, idx) => {
    const promotedRole =
      b.role === 'body' ? detectSimpleHeadingRole(b.text) : b.role;
    return {
      ...b,
      id: `b-${String(idx + 1).padStart(3, '0')}`,
      order: idx,
      role: promotedRole,
      ruleRole: promotedRole,
    };
  });

  const hasReadable = blocks.some(
    (b) =>
      !b.skipped &&
      !isDecorativeSeparator(b.text) &&
      cleanTextForSpeech(b.text).length > 0
  );
  if (!hasReadable) {
    throw new Error(
      hasRightsFile ? DRM_ERROR : '此 EPUB 檔案未包含可讀取的文字章節。'
    );
  }

  return {
    title: bookTitle,
    sourceFormat: 'epub',
    sourceRef: fileName,
    detectedLayout: 'horizontal',
    blocks,
  };
}
