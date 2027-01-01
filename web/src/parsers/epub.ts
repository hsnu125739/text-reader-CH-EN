import type JSZip from 'jszip';
import type { BlockRole, ImportProgress, TextBlock } from '@reader/shared';
import {
  cleanTextForSpeech,
  isDecorativeSeparator,
  parseSimpleHeading,
} from '../core/cleaner';
import type { WebParseResult } from '../core/structure/hierarchy';
import type { BlockLayoutHint } from '../core/structure/numbering';
import { extractBlocksWithHintsFromElement } from './html';
import { stripFileExtension } from './txt';
import { PipelineError } from '../domain/errors';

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
  level: number;
}

function normalizeMatchText(text: string): string {
  return text.replace(/[\s\u00A0\u3000.,;:!?，。；：！？、（）()「」『』《》—–-]+/g, '').toLowerCase();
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
  const entry: EpubTocEntry = { title: cleanTitle, level: Math.max(1, depth + 1) };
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

export interface EpubParseOptions {
  /** 僅解析指定章節範圍（1-based 含端點，供長 EPUB 分段解析使用） */
  chapterRange?: { start: number; end: number };
}

async function loadEpubZip(buffer: ArrayBuffer): Promise<JSZip> {
  const { default: JSZip } = await import('jszip');
  try {
    return await JSZip.loadAsync(buffer);
  } catch {
    throw new PipelineError('INVALID_FILE', 'probe', '無法解壓縮此 EPUB 檔案，檔案可能已損毀或格式不正確。');
  }
}

/** 快速讀取 EPUB OPF spine 總章數（不解壓章節內容，供決定是否啟用分段解析） */
export async function getEpubChapterCount(buffer: ArrayBuffer): Promise<number> {
  const zip = await loadEpubZip(buffer);
  if (await detectDrm(zip)) throw new PipelineError('DRM_PROTECTED', 'probe', DRM_ERROR);
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    if (zip.file('META-INF/rights.xml')) throw new PipelineError('DRM_PROTECTED', 'probe', DRM_ERROR);
    throw new PipelineError('INVALID_FILE', 'probe', '無效的 EPUB 檔案：缺少 META-INF/container.xml。');
  }
  const containerDoc = parseXml(await containerFile.async('string'));
  const opfPath = getElementsByLocalName(containerDoc, 'rootfile')[0]?.getAttribute('full-path')?.trim();
  if (!opfPath) throw new PipelineError('INVALID_FILE', 'probe', '無效的 EPUB 檔案：找不到 OPF 目錄定義。');
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new PipelineError('INVALID_FILE', 'probe', `找不到 EPUB 檔案內容：${opfPath}`);
  const opfDoc = parseXml(await opfFile.async('string'));
  return getElementsByLocalName(opfDoc, 'itemref')
    .map((el) => el.getAttribute('idref'))
    .filter((id): id is string => Boolean(id)).length;
}

const STRIP_NON_TEXT_RE = /<(?:script|style)[^>]*>[\s\S]*?<\/(?:script|style)>|<[^>]+>|\s+/gi;

/**
 * 快速估算 EPUB 每個 spine 章節的純文字字數（不建立 DOM），供動態預算切段使用。
 */
export async function getEpubChapterCharCounts(buffer: ArrayBuffer): Promise<number[]> {
  const zip = await loadEpubZip(buffer);
  if (await detectDrm(zip)) throw new PipelineError('DRM_PROTECTED', 'probe', DRM_ERROR);
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    if (zip.file('META-INF/rights.xml')) throw new PipelineError('DRM_PROTECTED', 'probe', DRM_ERROR);
    throw new PipelineError('INVALID_FILE', 'probe', '無效的 EPUB 檔案：缺少 META-INF/container.xml。');
  }
  const containerDoc = parseXml(await containerFile.async('string'));
  const opfPath = getElementsByLocalName(containerDoc, 'rootfile')[0]?.getAttribute('full-path')?.trim();
  if (!opfPath) throw new PipelineError('INVALID_FILE', 'probe', '無效的 EPUB 檔案：找不到 OPF 目錄定義。');
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new PipelineError('INVALID_FILE', 'probe', `找不到 EPUB 檔案內容：${opfPath}`);
  const opfDoc = parseXml(await opfFile.async('string'));
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';

  const manifest = new Map<string, string>();
  for (const item of getElementsByLocalName(opfDoc, 'item')) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    if (id && href) manifest.set(id, href);
  }

  const spineRefs = getElementsByLocalName(opfDoc, 'itemref')
    .map((el) => el.getAttribute('idref'))
    .filter((id): id is string => Boolean(id));

  const counts: number[] = [];
  for (const idref of spineRefs) {
    const href = manifest.get(idref);
    if (!href) {
      counts.push(0);
      continue;
    }
    const file = zip.file(resolveZipPath(opfDir, href));
    if (!file) {
      counts.push(0);
      continue;
    }
    const raw = await file.async('string');
    counts.push(raw.replace(STRIP_NON_TEXT_RE, '').length);
  }
  return counts;
}

/**
 * 解析 `.epub` 電子書：
 * - 偵測 `META-INF/encryption.xml` 非字型加密內容並回報 DRM 友善錯誤
 * - 依 `META-INF/container.xml` → OPF `spine` 順序讀取各章節 XHTML
 */
export async function parseEpubFile(
  buffer: ArrayBuffer,
  fileName: string,
  onProgress?: (p: ImportProgress) => void,
  options?: EpubParseOptions
): Promise<WebParseResult> {
  const zip = await loadEpubZip(buffer);

  const hasDrm = await detectDrm(zip);
  if (hasDrm) {
    throw new PipelineError('DRM_PROTECTED', 'probe', DRM_ERROR);
  }

  const hasRightsFile = Boolean(zip.file('META-INF/rights.xml'));

  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    if (hasRightsFile) throw new PipelineError('DRM_PROTECTED', 'probe', DRM_ERROR);
    throw new PipelineError('INVALID_FILE', 'probe', '無效的 EPUB 檔案：缺少 META-INF/container.xml。');
  }

  const containerXml = await containerFile.async('string');
  const containerDoc = parseXml(containerXml);
  const rootfileEl = getElementsByLocalName(containerDoc, 'rootfile')[0];
  const opfPath = rootfileEl?.getAttribute('full-path')?.trim();

  if (!opfPath) {
    throw new PipelineError('INVALID_FILE', 'probe', '無效的 EPUB 檔案：找不到 OPF 目錄定義。');
  }

  const opfFile = zip.file(opfPath);
  if (!opfFile) {
    throw new PipelineError(hasRightsFile ? 'DRM_PROTECTED' : 'INVALID_FILE', 'probe', hasRightsFile ? DRM_ERROR : `找不到 EPUB 檔案內容：${opfPath}`);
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
  const allHints: (BlockLayoutHint | undefined)[] = [];
  const totalChapters = spineRefs.length;
  const isRanged = Boolean(options?.chapterRange);
  const startIdx = isRanged ? Math.max(0, options!.chapterRange!.start - 1) : 0;
  const endIdx = isRanged ? Math.min(totalChapters - 1, options!.chapterRange!.end - 1) : totalChapters - 1;

  for (let i = startIdx; i <= endIdx; i++) {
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

    const { blocks: chapterBlocks, layoutHints: chapterHints } = extractBlocksWithHintsFromElement(
      root,
      i + 1
    );
    const baseName = chapterPath.split('/').pop() ?? '';
    const isTocChapter = tocPaths.has(chapterPath) || /\btoc\b/i.test(baseName);
    if (isTocChapter) {
      for (const b of chapterBlocks) {
        allBlocks.push({
          ...b,
          role: 'toc' as BlockRole,
          ruleRole: 'toc' as BlockRole,
          skipped: true,
        });
        allHints.push(undefined);
      }
      continue;
    }

    const chapterTocEntries = tocByPath.get(chapterPath);
    const tocLevelMap = new Map<string, number>();
    if (chapterTocEntries) {
      for (const t of chapterTocEntries) {
        const key = normalizeMatchText(t.title);
        if (key && !tocLevelMap.has(key)) tocLevelMap.set(key, t.level);
      }
    }
    for (let k = 0; k < chapterBlocks.length; k++) {
      const b = chapterBlocks[k];
      const h = chapterHints[k];
      const tocLevel = b.role === 'body' ? tocLevelMap.get(normalizeMatchText(b.text)) : undefined;
      if (tocLevel !== undefined) {
        allBlocks.push({ ...b, role: 'heading', ruleRole: 'heading', level: tocLevel, ruleLevel: tocLevel });
        allHints.push({ ...(h ?? {}), explicitHeadingLevel: tocLevel });
      } else {
        allBlocks.push(b);
        allHints.push(h);
      }
    }
  }

  const blocks: TextBlock[] = allBlocks.map((b, idx) => {
    const simple = b.role === 'body' ? parseSimpleHeading(b.text) : null;
    if (simple && simple.role !== 'body') {
      allHints[idx] = {
        ...(allHints[idx] ?? {}),
        ...(simple.level !== undefined && allHints[idx]?.explicitHeadingLevel === undefined
          ? { explicitHeadingLevel: simple.level }
          : {}),
      };
      return {
        ...b,
        id: `b-${String(idx + 1).padStart(3, '0')}`,
        order: idx,
        role: simple.role,
        ruleRole: simple.role,
        ...(simple.level !== undefined ? { level: simple.level, ruleLevel: simple.level } : {}),
      };
    }
    return {
      ...b,
      id: `b-${String(idx + 1).padStart(3, '0')}`,
      order: idx,
    };
  });

  const hasReadable = blocks.some(
    (b) =>
      !b.skipped &&
      !isDecorativeSeparator(b.text) &&
      cleanTextForSpeech(b.text).length > 0
  );
  if (!hasReadable && !isRanged) {
    throw new PipelineError(
      hasRightsFile ? 'DRM_PROTECTED' : 'EMPTY_CONTENT',
      'extract',
      hasRightsFile ? DRM_ERROR : '此 EPUB 檔案未包含可讀取的文字章節。'
    );
  }

  return {
    title: bookTitle,
    sourceFormat: 'epub',
    sourceRef: fileName,
    detectedLayout: 'horizontal',
    blocks,
    layoutHints: allHints,
  };
}
