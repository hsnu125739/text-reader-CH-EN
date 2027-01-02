/**
 * O3 跨分頁同步（BroadcastChannel）：文件寫入/刪除後廣播，
 * 他分頁重載書架摘要與目前文件（編輯中先提示、離開編輯再同步，
 * 見 app/session controller handleExternalDocChange）。
 * 無 BroadcastChannel 環境（舊瀏覽器/測試未 mock）靜默降級：
 * CAS merge 仍保證寫入不互蓋，僅失去即時同步。
 */

export type DocChangeMessage =
  | { type: 'doc-updated'; docId: string; rev: number; originTabId: string }
  | { type: 'doc-deleted'; docId: string; originTabId: string }
  | { type: 'settings-updated'; originTabId: string }
  | { type: 'bookmarks-updated'; docId?: string; originTabId: string }
  | { type: 'lexicon-updated'; originTabId: string }
  | { type: 'templates-updated'; originTabId: string }
  | { type: 'glyphmap-updated'; originTabId: string };

export type DocChangePayload =
  | { type: 'doc-updated'; docId: string; rev: number }
  | { type: 'doc-deleted'; docId: string }
  | { type: 'settings-updated' }
  | { type: 'bookmarks-updated'; docId?: string }
  | { type: 'lexicon-updated' }
  | { type: 'templates-updated' }
  | { type: 'glyphmap-updated' };

export const DOC_CHANGE_CHANNEL = 'text-reader-doc-changes';

/** 本分頁識別（module 載入時產生）：忽略自己廣播的訊息 */
export const TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

type ChannelLike = {
  postMessage: (message: unknown) => void;
  addEventListener: (type: 'message', listener: (event: { data: unknown }) => void) => void;
  removeEventListener: (type: 'message', listener: (event: { data: unknown }) => void) => void;
  close: () => void;
};

function openChannel(): ChannelLike | null {
  const ctor = (globalThis as { BroadcastChannel?: new (name: string) => ChannelLike })
    .BroadcastChannel;
  if (typeof ctor !== 'function') return null;
  try {
    return new ctor(DOC_CHANGE_CHANNEL);
  } catch {
    return null;
  }
}

let publishChannel: ChannelLike | null | undefined;

export function broadcastDocChange(message: DocChangePayload): void {
  if (publishChannel === undefined) publishChannel = openChannel();
  if (!publishChannel) return;
  try {
    publishChannel.postMessage({ ...message, originTabId: TAB_ID });
  } catch {
    // 頻道異常或已關閉：重設快取以便下次重連，不影響已落盤寫入
    publishChannel = undefined;
  }
}

function isDocChangeMessage(value: unknown): value is DocChangeMessage {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.originTabId !== 'string') return false;
  switch (rec.type) {
    case 'doc-updated':
      return typeof rec.docId === 'string' && typeof rec.rev === 'number';
    case 'doc-deleted':
      return typeof rec.docId === 'string';
    case 'bookmarks-updated':
      return rec.docId === undefined || typeof rec.docId === 'string';
    case 'settings-updated':
    case 'lexicon-updated':
    case 'templates-updated':
    case 'glyphmap-updated':
      return true;
    default:
      return false;
  }
}

/**
 * 訂閱他分頁文件變更（自身廣播自動過濾）。回傳取消訂閱函數；
 * 無 BroadcastChannel 時回傳 no-op。
 */
export function subscribeDocChanges(
  handler: (message: DocChangeMessage) => void,
): () => void {
  const channel = openChannel();
  if (!channel) return () => undefined;
  const listener = (event: { data: unknown }) => {
    if (!isDocChangeMessage(event.data)) return;
    if (event.data.originTabId === TAB_ID) return;
    handler(event.data);
  };
  channel.addEventListener('message', listener);
  return () => {
    channel.removeEventListener('message', listener);
    channel.close();
  };
}
