import JSZip from 'jszip';
import type { BlockRole, ImportProgress, ParseResult, TextBlock } from '@reader/shared';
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

interface EpubTocEntry {
  title: string;
  level: 'h1' | 'h2' | 'h3';
}

function normalizeMatchText(text: string): string {
  return text.replace(/[\s\u00A0\u3000.,;:!?，。；：！？、（）()「」『』《》—–-]+/g, '').toLowerCase();
}

function depthToHeadingLevel(depth: number): 'h1' | 'h2' | 'h3' {
  if (depth <= 0) return 'h1';
  if (depth === 1) return 'h2';
  return 'h3';
}

function addTocEntry(
  map: Map<string, EpubTocEntry[]>,
  chapterPath: string,
  title: string,
  depth: number
): void {
  const cleanTitle = title.replace(/\s+/g, ' ').trim();
  if (!chapterPath || !cleanTitle) return;
  const list = map.get(chapterPath);
  const entry: EpubTocEntry = { title: cleanTitle, level: depthToHeadingLevel(depth) };
  if (list) list.push(entry);
  else map.set(chapterPath, [entry]);
}

function parseNavXhtmlToc(
  xhtml: string,
  navPath: string
): { tocByPath: Map<string, EpubTocEntry[]>; tocPaths: Set<string> } {
  const tocByPath = new Map<string, EpubTocEntry[]>();
  const tocPaths = new Set<string>();
  const navDir = navPath.includes('/') ? navPath.slice(0, navPath.lastIndexOf('/')) : '';
  const parser = new DOMParser();
  let doc = parser.parseFromString(xhtml, 'application/xhtml+xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    doc = parser.parseFromString(xhtml, 'text/html');
  }

  const navs = getElementsByLocalName(doc, 'nav');
  const tocNav = navs.find((el) => {
    const epubType = el.getAttribute('epub:type') ?? el.getAttribute('type') ?? '';
    return epubType.split(/\s+/).includes('toc');
  });
  if (tocNav) {
    const walkList = (listEl: Element, depth: number) => {
      for (const li of Array.from(listEl.children)) {
        if (li.localName.toLowerCase() !== 'li') continue;
        const a = Array.from(li.children).find((c) => c.localName.toLowerCase() === 'a');
        if (a) {
          const href = a.getAttribute('href') ?? '';
          if (href) {
            addTocEntry(tocByPath, resolveZipPath(navDir, href), a.textContent ?? '', depth);
          }
        }
        for (const sub of Array.from(li.children)) {
          if (sub.localName.toLowerCase() === 'ol' || sub.localName.toLowerCase() === 'ul') {
            walkList(sub, depth + 1);
          }
        }
      }
    };
    const rootList = Array.from(tocNav.children).find(
      (c) => c.localName.toLowerCase() === 'ol' || c.localName.toLowerCase() === 'ul'
    );
    if (rootList) walkList(rootList, 0);
  }

  const landmarksNav = navs.find((el) => {
    const epubType = el.getAttribute('epub:type') ?? el.getAttribute('type') ?? '';
    return epubType.split(/\s+/).includes('landmarks');
  });
  if (landmarksNav) {
    for (const a of getElementsByLocalName(landmarksNav, 'a')) {
      const epubType = a.getAttribute('epub:type') ?? a.getAttribute('type') ?? '';
      const href = a.getAttribute('href') ?? '';
      if (href && epubType.split(/\s+/).includes('toc')) {
        tocPaths.add(resolveZipPath(navDir, href));
      }
    }
  }

  return { tocByPath, tocPaths };
}

function parseNcxToc(ncxXml: string, ncxPath: string): Map<string, EpubTocEntry[]> {
  const tocByPath = new Map<string, EpubTocEntry[]>();
  const ncxDir = ncxPath.includes('/') ? ncxPath.slice(0, ncxPath.lastIndexOf('/')) : '';
  const doc = parseXml(ncxXml);
  const navMap = getElementsByLocalName(doc, 'navMap')[0];
  if (!navMap) return tocByPath;

  const walkPoint = (parent: Element, depth: number) => {
    for (const child of Array.from(parent.children)) {
      if (child.localName.toLowerCase() !== 'navpoint') continue;
      const labelEl = Array.from(child.children).find((c) => c.localName.toLowerCase() === 'navlabel');
      const textEl = labelEl
        ? Array.from(labelEl.children).find((c) => c.localName.toLowerCase() === 'text')
        : undefined;
      const contentEl = Array.from(child.children).find((c) => c.localName.toLowerCase() === 'content');
      const src = contentEl?.getAttribute('src') ?? '';
      if (src && textEl?.textContent) {
        addTocEntry(tocByPath, resolveZipPath(ncxDir, src), textEl.textContent, depth);
      }
      walkPoint(child, depth + 1);
    }
  };
  walkPoint(navMap, 0);
  return tocByPath;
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

  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
  let navHref: string | undefined;
  let ncxHref: string | undefined;
  for (const item of getElementsByLocalName(opfDoc, 'item')) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    const mediaType = item.getAttribute('media-type') ?? '';
    const properties = item.getAttribute('properties') ?? '';
    if (id && href) {
      manifest.set(id, { href, mediaType, properties });
      if (!navHref && properties.split(/\s+/).includes('nav')) {
        navHref = href;
      }
      if (!ncxHref && mediaType === 'application/x-dtbncx+xml') {
        ncxHref = href;
      }
    }
  }

  let tocByPath = new Map<string, EpubTocEntry[]>();
  const tocPaths = new Set<string>();
  if (navHref) {
    const navPath = resolveZipPath(opfDir, navHref);
    const navXml = await zip.file(navPath)?.async('string');
    if (navXml) {
      const parsedNav = parseNavXhtmlToc(navXml, navPath);
      tocByPath = parsedNav.tocByPath;
      for (const p of parsedNav.tocPaths) tocPaths.add(p);
    }
  }
  if (tocByPath.size === 0 && ncxHref) {
    const ncxPath = resolveZipPath(opfDir, ncxHref);
    const ncxXml = await zip.file(ncxPath)?.async('string');
    if (ncxXml) {
      tocByPath = parseNcxToc(ncxXml, ncxPath);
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
    const baseName = chapterPath.split('/').pop() ?? '';
    const isTocChapter = tocPaths.has(chapterPath) || /\btoc\b/i.test(baseName);
    if (isTocChapter) {
      allBlocks.push(
        ...chapterBlocks.map((b) => ({
          ...b,
          role: 'toc' as BlockRole,
          ruleRole: 'toc' as BlockRole,
          skipped: true,
        }))
      );
      continue;
    }

    const chapterTocEntries = tocByPath.get(chapterPath);
    if (chapterTocEntries && chapterTocEntries.length > 0) {
      const tocLevelMap = new Map<string, 'h1' | 'h2' | 'h3'>();
      for (const t of chapterTocEntries) {
        const key = normalizeMatchText(t.title);
        if (key && !tocLevelMap.has(key)) tocLevelMap.set(key, t.level);
      }
      for (const b of chapterBlocks) {
        const level = b.role === 'body' ? tocLevelMap.get(normalizeMatchText(b.text)) : undefined;
        if (level) {
          allBlocks.push({ ...b, role: level, ruleRole: level });
        } else {
          allBlocks.push(b);
        }
      }
    } else {
      allBlocks.push(...chapterBlocks);
    }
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
