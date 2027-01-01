import type { ProgressAnchor } from '@reader/shared';

/**
 * F1 搜尋跳轉／F2 書籤錨點定位接口（A3 定型別、F1 落地實作）。
 *
 * 兩者共用同一「定位目標」判別聯合：F1 搜尋命中產出 sentence／block
 * 目標，F2 書籤保存 anchor 目標（複用進度語意錨點 C-165，重建句子後
 * 仍可 resolve）。ReaderSessionController implements SessionLocatePort：
 * 解析在 ./locate-resolve（純函數），play=true 經播放器 seek 定位播放、
 * play=false 經 positionAt 只定位不播放（不耗 TTS 額度）；捲動對齊與
 * 渲染視窗展開屬呈現層，由 ReaderView 依回傳結果執行。
 */
export type SessionLocateTarget =
  | { kind: 'sentence'; sentenceIndex: number }
  | { kind: 'block'; blockId: string }
  | {
      kind: 'anchor';
      anchor: ProgressAnchor;
      /** 錨點全失時的 index 快取 fallback（F2 書籤建立當下位置；未給退文件進度） */
      fallbackIndex?: number;
    };

export interface SessionLocateOptions {
  /** true＝定位後開始播放（搜尋跳播）；false／未給＝只定位捲動（書籤回到位置） */
  play?: boolean;
}

export interface SessionLocateResult {
  /** 解析後實際定位的句子 index（夾限至文件句數範圍） */
  sentenceIndex: number;
  /** 解析後實際定位的區塊 id（捲動對齊與渲染視窗展開用） */
  blockId: string;
}

export interface SessionLocatePort {
  locate(
    target: SessionLocateTarget,
    options?: SessionLocateOptions,
  ): Promise<SessionLocateResult | null>;
}
