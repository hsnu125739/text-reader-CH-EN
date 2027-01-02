import type {
  DocumentRecord,
  TemplateFingerprintRecord,
} from '@reader/shared';
import {
  documentStore,
  sourceStore,
  templateStore,
} from '../adapters/db';
import { buildSourceBlobRecord } from '../core/reanalyze';
import { recordTemplateObservation } from '../core/templates';
import type { SourceBlobRecord } from '../types/storage';
import {
  assertStageNotAborted,
  stageOutcome,
  type Degradation,
  type Stage,
  type StageOutcome,
} from '../domain/stage';
import { defaultStageContext } from '../domain/types';
import { assertStorageQuotaForBytes } from './input-boundary';
import type { RawSourceInput } from './import-document';
import {
  emitDegradationNotices,
  storageFailureNotice,
  type NoticeSink,
} from './notices';

/**
 * Persist 階段（主流程階段契約設計 §三 #8／§4.7／§7.1，M4 落地）：
 * 匯入完成後的儲存編排自 App.handleImportComplete 下沉至此——
 * 原始檔保存（配額檢查＋持久儲存請求）→ 文件兩層單一交易寫入
 * （repository 門面 documentStore.update 統一入口，CAS rev＋摘要衍生同交易）→ 範本學習。
 * App 只轉發意圖並接收結果做 UI 狀態同步（commit／upsert／統計刷新），
 * 不再持有儲存順序與降級語意。
 *
 * 輸入為 Finalize 產出的 DocumentRecord（Persist 邊界形狀，§4.2：
 * PersistedBlock／DocumentRecord 只在此邊界出現）＋原始檔＋設定切片；
 * 儲存相依性以窄 port 注入（§2.3 介面隔離：只含本階段用到的四個
 * 操作，預設由 repository 門面組裝，測試以 fake 注入、零真 IDB）。
 *
 * 降級語意維持 Q-04／C-167：原始檔、文件或範本儲存失敗不 throw，
 * 以 degradations[]（stage='storage'）回傳並經 notice 通道可見化，
 * 匯入照常完成（範本儲存舊行為為 commit 後 throw 使匯入顯示失敗
 * 但文件已落盤，M4 對齊 Q-04 改非阻斷降級，能力不減）；
 * 配額明確不足（assertStorageQuotaForBytes）維持 throw，
 * 由呼叫端錯誤路徑處理（文件未落盤、零異動）。
 */

/** Persist 儲存窄 port（§2.3）：只含本階段用到的操作 */
export interface PersistStore {
  /** O3 updateDoc 統一入口：回傳實際落盤文件（含新 rev），已刪除回 null */
  saveDocument(doc: DocumentRecord): Promise<DocumentRecord | null>;
  saveSource(record: SourceBlobRecord): Promise<boolean>;
  requestPersistentStorage(): Promise<boolean>;
  saveTemplate(record: TemplateFingerprintRecord): Promise<void>;
}

/** 預設 port：repository 門面分組組裝（§7.1） */
export const defaultPersistStore: PersistStore = {
  saveDocument: async (doc) => {
    const result = await documentStore.update(doc, { origin: 'system' });
    return result.status === 'saved' ? result.doc : null;
  },
  saveSource: sourceStore.save,
  requestPersistentStorage: sourceStore.requestPersistent,
  saveTemplate: templateStore.save,
};

export interface PersistStageInput {
  /** Finalize 產出（Persist 邊界形狀） */
  record: DocumentRecord;
  /** 原始檔（saveSourceLocally 開啟時保存，續載／重新分析來源） */
  rawSource?: RawSourceInput;
  saveSourceLocally: boolean;
  templateFingerprintEnabled: boolean;
  /** 現有範本清單（範本學習比對用，狀態由呼叫端持有） */
  templates: readonly TemplateFingerprintRecord[];
}

export interface PersistStageOutput {
  /** 實際落盤的文件（原始檔保存成功時帶 sourceId） */
  record: DocumentRecord;
  /** 文件兩層是否寫入成功（失敗已降級 notice，文件仍可閱讀） */
  saved: boolean;
  /** 範本學習產出（呼叫端同步 UI 清單用；未學習時缺省） */
  learnedTemplate?: TemplateFingerprintRecord;
}

function storageDegradation(err: unknown): Degradation {
  const notice = storageFailureNotice(err);
  return { stage: 'storage', code: notice.code, message: notice.message };
}

export function createPersistStage(
  store: PersistStore = defaultPersistStore,
): Stage<PersistStageInput, PersistStageOutput> {
  return {
    name: 'persist',
    async run(input, ctx): Promise<StageOutcome<PersistStageOutput>> {
      assertStageNotAborted(ctx);
      const degradations: Degradation[] = [];
      let record = input.record;
      const { rawSource } = input;

      if (input.saveSourceLocally && rawSource) {
        void store.requestPersistentStorage();
        const source = await buildSourceBlobRecord(
          record.id,
          rawSource.format,
          rawSource.data,
          {
            fileName: rawSource.fileName,
            sourceRef: rawSource.sourceRef,
            mimeType: rawSource.mimeType,
          },
        );
        // C-171：存原始檔前查 IDB 配額（軟警告的配額面）；明確不足 throw
        await assertStorageQuotaForBytes(source.byteLength);
        try {
          const savedSource = await store.saveSource(source);
          if (savedSource) {
            record = { ...record, sourceId: source.id };
          }
        } catch (err) {
          console.error('[storage] 儲存失敗原始錯誤：', err);
          degradations.push(storageDegradation(err));
        }
      }

      let saved = false;
      try {
        const savedDoc = await store.saveDocument(record);
        saved = savedDoc !== null;
        if (savedDoc) record = savedDoc;
      } catch (err) {
        console.error('[storage] 儲存失敗原始錯誤：', err);
        degradations.push(storageDegradation(err));
      }

      // 範本學習（Q-02／Q-09）：僅 ai／fingerprint 來源計入證據，
      // specified／user／default 不學習；儲存失敗降級（見檔頭）。
      let learnedTemplate: TemplateFingerprintRecord | undefined;
      if (
        input.templateFingerprintEnabled &&
        record.fingerprintSignature &&
        (record.categorySource === 'ai' || record.categorySource === 'fingerprint')
      ) {
        const observed = recordTemplateObservation(input.templates, {
          ...record.fingerprintSignature,
          category: record.category ?? 'prose',
        });
        try {
          await store.saveTemplate(observed);
          learnedTemplate = observed;
        } catch (err) {
          console.error('[storage] 儲存失敗原始錯誤：', err);
          degradations.push(storageDegradation(err));
        }
      }

      return stageOutcome(
        {
          record,
          saved,
          ...(learnedTemplate ? { learnedTemplate } : {}),
        },
        degradations,
      );
    },
  };
}

export interface PersistPorts {
  onNotice?: NoticeSink;
  signal?: AbortSignal;
  /** 測試注入點（fake 儲存 port，永不真打 IDB） */
  store?: PersistStore;
}

/**
 * Persist 階段入口（主流程呼叫面）：降級事實統一轉非阻斷 notice
 * （時機與舊 App 編排一致：儲存失敗當下可見），回傳落盤結果。
 */
export async function runPersistStage(
  input: PersistStageInput,
  ports: PersistPorts = {},
): Promise<PersistStageOutput> {
  const outcome = await createPersistStage(ports.store).run(input, {
    signal: ports.signal ?? new AbortController().signal,
    now: defaultStageContext.now,
    newId: defaultStageContext.newId,
  });
  emitDegradationNotices(outcome.degradations, ports.onNotice);
  return outcome.value;
}
