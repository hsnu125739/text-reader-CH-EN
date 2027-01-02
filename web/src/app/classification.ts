import type {
  DocCategory,
  FingerprintSignature,
  TemplateFingerprintRecord,
} from '@reader/shared';
import type { CategoryDecision, Degradation } from '../domain/types';
import {
  analyzeSheetMusicEvidence,
  isStrongSheetMusic,
  vetoesSheetMusic,
} from '../core/sheet-music-gate';

export type { CategoryDecision };

/**
 * ClassificationService（S1 凍結、S7 PDF 接軌，架構書 v2 §5.1）：分類決策邏輯唯一實作。
 * 決策鏈：指定（specified）＞範本命中＞歌譜強特徵硬閘門（rule）＞直接逐單位＞整份 AI
 * （零記譜證據否決 AI 的 sheet_music）＞低信心自適應升級＞降級 prose。
 * 時機由 adapter capabilities 宣告（Q-01：PDF 解析前、非 PDF 解析後），樣本來源不變。
 * PDF 以複合階段內部 callback 接入（Q-13／設計 §2.4）：parsers/pdf/ 在既有分類點
 * 呼叫封裝層綁定的 matchTemplate／classify／classifyPages，三者分別委派
 * decideHead／decide／decidePages，
 * 時機與樣本（glyph 原文＋首頁縮圖）不變；長 PDF 首段可比對範本（Q-03）由封裝層
 * 僅在首段傳入 matchTemplate、pdf.ts 閘門放行 rangeStart===1 共同執行。
 * specified/user 不計入範本學習證據（Q-09）：以 learnable 旗標明示。
 */

export interface ClassifySample {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg';
}

export type ClassifyFn = (
  sample: ClassifySample,
) => Promise<{ category: DocCategory; confidence: number; degraded?: 'text-only' }>;

export type ClassifyPagesFn = (
  pages: { pageNumber: number; sampleText: string }[],
) => Promise<{
  categories: Record<number, DocCategory>;
  confidences: Record<number, number>;
}>;

export type MatchTemplateFn = (
  candidate: FingerprintSignature,
) => TemplateFingerprintRecord | null;

export interface ClassifyPolicy {
  /** 非 PDF 現況：AI 信心不設門檻（具名旗標複刻現況分支） */
  confidenceThreshold: number | null;
  /** Q-03：長 PDF 首段可比對範本（S7 啟用；封裝層綁定時執行，見檔頭） */
  allowTemplateOnStagedFirstSegment: boolean;
}

export const DEFAULT_CLASSIFY_POLICY: ClassifyPolicy = {
  confidenceThreshold: null,
  allowTemplateOnStagedFirstSegment: false,
};

/**
 * 指定／預設決策（無 AI 分類的同步入口用，與 decide 同步段等價）：
 * 指定類別→specified，未指定→prose/default；learnable 皆 false（Q-09）。
 */
export function specifiedOrDefaultDecision(
  specifiedCategory?: DocCategory,
): CategoryDecision {
  return specifiedCategory
    ? { category: specifiedCategory, source: 'specified', learnable: false, degradations: [] }
    : { category: 'prose', source: 'default', learnable: false, degradations: [] };
}

export interface ClassifyInput {
  /** 使用者匯入時主動指定類別 */
  specifiedCategory?: DocCategory;
  /** 範本指紋候選（僅 pdf/url 非空，Q-02） */
  fingerprint?: FingerprintSignature;
  matchTemplate?: MatchTemplateFn;
  sample: ClassifySample;
  classify?: ClassifyFn;
  policy?: ClassifyPolicy;
}

/** 決策鏈同步段（指定＞範本）：PDF matchTemplate callback 為同步介面，故獨立成段 */
export interface ClassifyHeadInput {
  specifiedCategory?: DocCategory;
  fingerprint?: FingerprintSignature;
  matchTemplate?: MatchTemplateFn;
}

export interface ClassifyHeadDecision {
  /** 指定／範本命中時的決策；皆未命中（含範本比對失敗降級）為 null，交由後段 */
  decision: CategoryDecision | null;
  /** 範本命中時的紀錄本體（封裝層轉換回 pdf.ts callback 形狀用） */
  template?: TemplateFingerprintRecord;
  /** 同步段降級事實（D-P4：範本比對拋錯跳過範本，呼叫端併入 notice 通道） */
  degradations: Degradation[];
}

export interface ClassifyPagesInput {
  pages: { pageNumber: number; sampleText: string }[];
  classifyPages: ClassifyPagesFn;
}

export interface PagesDecision {
  categories: Record<number, DocCategory>;
  confidences: Record<number, number>;
  degradations: Degradation[];
}

export interface ClassificationService {
  decide(input: ClassifyInput): Promise<CategoryDecision>;
  /** 指定＞範本（同步）；皆未命中 decision 為 null，交由後段（逐單位／整份 AI） */
  decideHead(input: ClassifyHeadInput): ClassifyHeadDecision;
  /** 直接逐單位分類；失敗不 throw，回空結果＋degradation 事實（Q-04 可見化來源） */
  decidePages(input: ClassifyPagesInput): Promise<PagesDecision>;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

export function createClassificationService(): ClassificationService {
  const decideHead = (input: ClassifyHeadInput): ClassifyHeadDecision => {
    if (input.specifiedCategory) {
      return {
        decision: {
          category: input.specifiedCategory,
          source: 'specified',
          learnable: false,
          degradations: [],
        },
        degradations: [],
      };
    }

    if (input.fingerprint && input.matchTemplate) {
      // D-P4：範本比對拋錯不 fatal——跳過範本走後段（AI 分類），
      // 降級事實隨回傳供呼叫端發非阻斷 notice；原始錯誤留 console。
      let matched: TemplateFingerprintRecord | null;
      try {
        matched = input.matchTemplate(input.fingerprint);
      } catch (err) {
        console.warn('範本比對失敗，跳過範本改走後續分類：', err);
        return {
          decision: null,
          degradations: [
            {
              stage: 'classify',
              code: 'TEMPLATE_MATCH_FAILED',
              message: '範本比對失敗，已跳過範本比對',
            },
          ],
        };
      }
      if (matched) {
        return {
          decision: {
            category: matched.category,
            source: 'fingerprint',
            templateId: matched.id,
            learnable: true,
            degradations: [],
          },
          template: matched,
          degradations: [],
        };
      }
    }

    return { decision: null, degradations: [] };
  };

  return {
    decideHead,

    async decidePages(input) {
      // 歌譜硬閘門逐頁適用：強證據頁不問 AI；其餘頁 AI 判歌譜而
      // 零證據者否決降級 prose（程式／數學／Markdown 的 ASCII `|`
      // 不進計數，見 core/sheet-music-gate）。
      const evidenceByPage = new Map(
        input.pages.map((pg) => [pg.pageNumber, analyzeSheetMusicEvidence(pg.sampleText)]),
      );
      const strongPages = input.pages.filter((pg) =>
        isStrongSheetMusic(evidenceByPage.get(pg.pageNumber)!),
      );
      const restPages = input.pages.filter(
        (pg) => !isStrongSheetMusic(evidenceByPage.get(pg.pageNumber)!),
      );
      const gatedCategories: Record<number, DocCategory> = {};
      const gatedConfidences: Record<number, number> = {};
      for (const pg of strongPages) {
        gatedCategories[pg.pageNumber] = 'sheet_music';
        gatedConfidences[pg.pageNumber] = 1;
      }
      if (restPages.length === 0) {
        return { categories: gatedCategories, confidences: gatedConfidences, degradations: [] };
      }
      try {
        const res = await input.classifyPages(restPages);
        const categories = { ...gatedCategories };
        const confidences = { ...gatedConfidences };
        for (const [page, category] of Object.entries(res.categories)) {
          const pageNumber = Number(page);
          const vetoed =
            category === 'sheet_music' &&
            vetoesSheetMusic(evidenceByPage.get(pageNumber)!);
          categories[pageNumber] = vetoed ? 'prose' : category;
          confidences[pageNumber] = res.confidences[pageNumber] ?? 0;
        }
        return { categories, confidences, degradations: [] };
      } catch (err) {
        if (isAbortError(err)) throw err;
        console.warn('逐頁分類失敗，改用整份文件分類規則：', err);
        return {
          categories: {},
          confidences: {},
          degradations: [
            {
              stage: 'classify',
              code: 'CLASSIFY_PAGES_FAILED',
              message: '逐頁分類失敗，已改用整份文件分類規則',
            },
          ],
        };
      }
    },

    async decide(input) {
      const policy = input.policy ?? DEFAULT_CLASSIFY_POLICY;

      const head = decideHead(input);
      if (head.decision) return head.decision;
      // D-P4：同步段降級事實（範本比對失敗）併入後段決策，一併發 notice
      const headDegradations = head.degradations;

      const evidence = analyzeSheetMusicEvidence(input.sample.sampleText);
      if (isStrongSheetMusic(evidence)) {
        return {
          category: 'sheet_music',
          source: 'rule',
          confidence: 1,
          learnable: false,
          degradations: headDegradations,
        };
      }

      if (!input.classify || !input.sample.sampleText.trim()) {
        return {
          category: 'prose',
          source: 'default',
          learnable: false,
          degradations: headDegradations,
        };
      }

      try {
        const res = await input.classify(input.sample);
        if (res.category === 'sheet_music' && vetoesSheetMusic(evidence)) {
          return {
            category: 'prose',
            source: 'rule',
            confidence: res.confidence,
            learnable: false,
            degradations: [
              ...headDegradations,
              {
                stage: 'classify',
                code: 'SHEET_MUSIC_VETOED',
                message: '樣本無任何記譜證據，AI 歌譜判定已否決，降級為一般文章',
              },
            ],
          };
        }
        if (
          policy.confidenceThreshold !== null &&
          res.confidence < policy.confidenceThreshold
        ) {
          return {
            category: 'prose',
            source: 'default',
            confidence: res.confidence,
            learnable: false,
            degradations: [
              ...headDegradations,
              {
                stage: 'classify',
                code: 'LOW_CONFIDENCE',
                message: `分類信心 ${res.confidence} 低於門檻 ${policy.confidenceThreshold}，降級為一般文章`,
              },
            ],
          };
        }
        return {
          category: res.category,
          source: 'ai',
          confidence: res.confidence,
          learnable: true,
          // D-01：附圖分類遇 429 改純文字，降級事實可見化（Q-04 notice）
          degradations: [
            ...headDegradations,
            ...(res.degraded === 'text-only'
              ? [
                  {
                    stage: 'classify' as const,
                    code: 'CLASSIFY_TEXT_ONLY',
                    message: 'AI 視覺額度達速率限制，已改以純文字分類',
                  },
                ]
              : []),
          ],
        };
      } catch (err) {
        if (isAbortError(err)) throw err;
        console.warn('文件分類失敗，降級為一般文章規則：', err);
        return {
          category: 'prose',
          source: 'default',
          learnable: false,
          degradations: [
            ...headDegradations,
            {
              stage: 'classify',
              code: 'CLASSIFY_FAILED',
              message: 'AI 分類失敗，已降級為一般文章規則',
            },
          ],
        };
      }
    },
  };
}

/** 預設單例（無狀態，可安全共用） */
export const classificationService = createClassificationService();
