/**
 * 閱讀 session React 綁定（A3）：controller 實例建立一次，狀態經
 * useSyncExternalStore 訂閱；App 只注入 ports 並渲染殼層，
 * ReaderView 收到 snapshot＋intents（identity 穩定）。
 */
import { useState, useSyncExternalStore } from 'react';
import {
  ReaderSessionController,
  type ReaderSessionPorts,
  type ReaderSessionState,
} from '../app/session';

export function useReaderSession(ports: ReaderSessionPorts): {
  session: ReaderSessionController;
  state: ReaderSessionState;
} {
  const [session] = useState(() => new ReaderSessionController(ports));
  const state = useSyncExternalStore(session.subscribe, session.getState);
  return { session, state };
}
