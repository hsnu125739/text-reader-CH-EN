import type {
  DocCategory,
  FingerprintSignature,
  TemplateFingerprintRecord,
} from '@reader/shared';

export interface PdfTemplateSignature {
  pageWidth: number;
  pageHeight: number;
  bodyFontSize: number;
  leftMargin: number;
  headerFooterTokens: string[];
  producer?: string;
  outlineMarkers: string[];
  [key: string]: unknown;
}

export interface UrlTemplateSignature {
  hostname: string;
  pathPrefix: string;
  [key: string]: unknown;
}

export interface TemplateCandidate {
  sourceKind: 'pdf' | 'url';
  signature: Record<string, unknown>;
}

function generateTemplateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function jaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 && setB.size === 0) return 0;
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function hasIntersection(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const setB = new Set(b);
  return a.some((item) => setB.has(item));
}

function matchesPdfSignature(
  a: Record<string, unknown>,
  b: Record<string, unknown>
): boolean {
  const wA = asNumber(a.pageWidth);
  const wB = asNumber(b.pageWidth);
  const hA = asNumber(a.pageHeight);
  const hB = asNumber(b.pageHeight);
  const fA = asNumber(a.bodyFontSize);
  const fB = asNumber(b.bodyFontSize);
  const mA = asNumber(a.leftMargin);
  const mB = asNumber(b.leftMargin);

  if (
    wA === null ||
    wB === null ||
    hA === null ||
    hB === null ||
    fA === null ||
    fB === null ||
    mA === null ||
    mB === null
  ) {
    return false;
  }

  if (Math.abs(wA - wB) > 18) return false;
  if (Math.abs(hA - hB) > 18) return false;
  if (Math.abs(fA - fB) > 1.2) return false;
  if (Math.abs(mA - mB) > 20) return false;

  const tokensA = asStringArray(a.headerFooterTokens);
  const tokensB = asStringArray(b.headerFooterTokens);
  if (tokensA.length > 0 && tokensB.length > 0) {
    return jaccardSimilarity(tokensA, tokensB) >= 0.5;
  }

  const prodA = typeof a.producer === 'string' ? a.producer.trim().toLowerCase() : '';
  const prodB = typeof b.producer === 'string' ? b.producer.trim().toLowerCase() : '';
  if (prodA && prodB && prodA === prodB) {
    return true;
  }

  const markersA = asStringArray(a.outlineMarkers);
  const markersB = asStringArray(b.outlineMarkers);
  return hasIntersection(markersA, markersB);
}

function matchesUrlSignature(
  a: Record<string, unknown>,
  b: Record<string, unknown>
): boolean {
  const hostA = typeof a.hostname === 'string' ? a.hostname.toLowerCase() : '';
  const hostB = typeof b.hostname === 'string' ? b.hostname.toLowerCase() : '';
  const pathA = typeof a.pathPrefix === 'string' ? a.pathPrefix : '';
  const pathB = typeof b.pathPrefix === 'string' ? b.pathPrefix : '';
  return Boolean(hostA) && hostA === hostB && pathA === pathB;
}

/**
 * 從網頁 URL 擷取網域＋第一段路徑作為範本指紋。
 */
export function extractUrlTemplateSignature(sourceRef: string): FingerprintSignature | null {
  try {
    const url = new URL(sourceRef);
    const hostname = url.hostname.toLowerCase();
    if (!hostname) return null;
    const firstSeg = url.pathname.split('/').filter(Boolean)[0] ?? '';
    const pathPrefix = firstSeg ? `/${firstSeg}` : '/';
    const signature: UrlTemplateSignature = { hostname, pathPrefix };
    return {
      sourceKind: 'url',
      name: `${hostname}${pathPrefix}`,
      signature,
    };
  } catch {
    return null;
  }
}

/**
 * 比對候選指紋與既有本機範本清單。
 * 預設僅比對已確認生效的範本（`onlyConfirmed: true`），命中多筆時優先取命中次數較高者。
 */
export function matchTemplate(
  candidate: TemplateCandidate,
  templates: readonly TemplateFingerprintRecord[],
  opts?: { onlyConfirmed?: boolean }
): TemplateFingerprintRecord | null {
  const onlyConfirmed = opts?.onlyConfirmed ?? true;
  const matched = templates.filter((tpl) => {
    if (tpl.sourceKind !== candidate.sourceKind) return false;
    if (onlyConfirmed && !tpl.confirmed) return false;
    return candidate.sourceKind === 'pdf'
      ? matchesPdfSignature(candidate.signature, tpl.signature)
      : matchesUrlSignature(candidate.signature, tpl.signature);
  });

  if (matched.length === 0) return null;
  matched.sort((a, b) => {
    if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  return matched[0];
}

/**
 * 記錄一次匯入觀察：同一簽章同類別連續兩次無人修正即自動升級為 `confirmed: true`。
 */
export function recordTemplateObservation(
  templates: readonly TemplateFingerprintRecord[],
  obs: {
    sourceKind: 'pdf' | 'url';
    name: string;
    signature: Record<string, unknown>;
    category: DocCategory;
  }
): TemplateFingerprintRecord {
  const now = new Date().toISOString();
  const existing = matchTemplate(
    { sourceKind: obs.sourceKind, signature: obs.signature },
    templates,
    { onlyConfirmed: false }
  );

  if (!existing) {
    return {
      id: generateTemplateId(),
      name: obs.name,
      sourceKind: obs.sourceKind,
      category: obs.category,
      signature: obs.signature,
      hitCount: 1,
      autoCreated: false,
      confirmed: false,
      lastModifiedByUser: false,
      createdAt: now,
      updatedAt: now,
    };
  }

  if (existing.category !== obs.category || existing.lastModifiedByUser) {
    return {
      ...existing,
      name: obs.name || existing.name,
      category: obs.category,
      signature: obs.signature,
      hitCount: 1,
      autoCreated: false,
      confirmed: false,
      lastModifiedByUser: false,
      updatedAt: now,
    };
  }

  const nextHitCount = existing.hitCount + 1;
  const confirmed = existing.confirmed || nextHitCount >= 2;
  return {
    ...existing,
    hitCount: nextHitCount,
    confirmed,
    autoCreated: existing.autoCreated || confirmed,
    updatedAt: now,
  };
}

/**
 * 使用者手動修改文件分類時，立即停用對應範本並記錄 `lastModifiedByUser: true`，
 * 防止下次再沿用舊錯分類。
 */
export function invalidateTemplateOnUserOverride(
  templates: readonly TemplateFingerprintRecord[],
  templateId: string | undefined,
  newCategory: DocCategory
): TemplateFingerprintRecord | null {
  if (!templateId) return null;
  const target = templates.find((t) => t.id === templateId);
  if (!target) return null;
  return {
    ...target,
    category: newCategory,
    confirmed: false,
    autoCreated: false,
    hitCount: 0,
    lastModifiedByUser: true,
    updatedAt: new Date().toISOString(),
  };
}
