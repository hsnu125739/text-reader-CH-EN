import type {
  CategorySource,
  DocCategory,
  FingerprintSignature,
  TemplateFingerprintRecord,
} from '@reader/shared';
import type { Degradation } from '../domain/types';

/**
 * ClassificationService（S1 凍結，架構書 v2 §5.1）：分類決策邏輯唯一實作。
 * 決策鏈：指定（specified）＞範本命中＞整份 AI＞降級 prose。
 * 時機由 adapter capabilities 宣告（Q-01：PDF 解析前、非 PDF 解析後），樣本來源不變。
 * PDF 逐頁/自適應升級仍在 pdf.ts 封裝內部（方案 A，S7 以 callback 接入本服務）；
 * 長 PDF 首段範本比對介面已預留（policy.allowTemplateOnStagedFirstSegment，S7 啟用，Q-03）。
 * specified/user 不計入範本學習證據（Q-09）：以 learnable 旗標明示。
 */

export interface ClassifySample {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg';
}

export type ClassifyFn = (
  sample: ClassifySample,
) => Promise<{ category: DocCategory; confidence: number }>;

export type MatchTemplateFn = (
  candidate: FingerprintSignature,
) => TemplateFingerprintRecord | null;

export interface ClassifyPolicy {
  /** 非 PDF 現況：AI 信心不設門檻（具名旗標複刻現況分支） */
  confidenceThreshold: number | null;
  /** Q-03：長 PDF 首段可比對範本（S7 啟用，S1 僅介面預留） */
  allowTemplateOnStagedFirstSegment: boolean;
}

export const DEFAULT_CLASSIFY_POLICY: ClassifyPolicy = {
  confidenceThreshold: null,
  allowTemplateOnStagedFirstSegment: false,
};

export interface CategoryDecision {
  category: DocCategory;
  source: CategorySource;
  confidence?: number;
  templateId?: string;
  /** 是否可計入範本學習證據（僅 ai/fingerprint 為 true） */
  learnable: boolean;
  degradations: Degradation[];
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

export interface ClassificationService {
  decide(input: ClassifyInput): Promise<CategoryDecision>;
}

export function createClassificationService(): ClassificationService {
  return {
    async decide(input) {
      const policy = input.policy ?? DEFAULT_CLASSIFY_POLICY;

      if (input.specifiedCategory) {
        return {
          category: input.specifiedCategory,
          source: 'specified',
          learnable: false,
          degradations: [],
        };
      }

      if (input.fingerprint && input.matchTemplate) {
        const matched = input.matchTemplate(input.fingerprint);
        if (matched) {
          return {
            category: matched.category,
            source: 'fingerprint',
            templateId: matched.id,
            learnable: true,
            degradations: [],
          };
        }
      }

      if (!input.classify || !input.sample.sampleText.trim()) {
        return {
          category: 'prose',
          source: 'default',
          learnable: false,
          degradations: [],
        };
      }

      try {
        const res = await input.classify(input.sample);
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
          degradations: [],
        };
      } catch (err) {
        console.warn('文件分類失敗，降級為一般文章規則：', err);
        return {
          category: 'prose',
          source: 'default',
          learnable: false,
          degradations: [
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
