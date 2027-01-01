import type { SourceFormat } from '@reader/shared';
import {
  docxAdapter,
  epubAdapter,
  mdAdapter,
  txtAdapter,
} from './non-pdf';
import { pdfAdapter } from './pdf';
import type { FormatAdapter, LocalFileInput } from './registry';

export { pdfAdapter } from './pdf';
export {
  docxAdapter,
  epubAdapter,
  htmlAdapter,
  mdAdapter,
  pasteAdapter,
  txtAdapter,
} from './non-pdf';
export type {
  ExtractOutcome,
  ExtractParams,
  FormatAdapter,
  LocalFileInput,
  ProbeResult,
  StagedPlan,
  UnitRange,
} from './registry';

/**
 * 本機檔案 adapter registry（編排分派唯一入口，S7 PDF 入列）：
 * 編排層以副檔名查表、只讀 capabilities 宣告，不寫格式名分支；
 * 新增格式＝寫一個 adapter＋在此註冊一行＋corpus 案例。
 */
export const LOCAL_FILE_ADAPTERS: Partial<
  Record<SourceFormat, FormatAdapter<LocalFileInput>>
> = {
  txt: txtAdapter,
  md: mdAdapter,
  pdf: pdfAdapter,
  docx: docxAdapter,
  epub: epubAdapter,
};

export type LocalFileFormat = 'txt' | 'md' | 'pdf' | 'docx' | 'epub';
