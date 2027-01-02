import { synthesizeTts } from '../api/client';
import { audioCacheStore } from '../adapters/db';
import type { PlayerAdapters } from '../core/player/ports';
import type { BackgroundTaskRunner } from './background-tasks';

/**
 * 播放器組裝（O2 DI）：core/player 只認 ports（synthesizeFn／
 * cacheStore／backgroundTasks），實際 api/client.synthesizeTts 與
 * adapters/db.audioCacheStore 在此 app 層注入，行為與 O2 前
 * createDefaultPlayerAdapters 逐字相同。
 */

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createPlayerAdapters(
  backgroundTasks?: BackgroundTaskRunner,
): PlayerAdapters {
  return {
    synthesizeFn: synthesizeTts,
    cacheStore: {
      get: audioCacheStore.get,
      has: audioCacheStore.has,
      put: audioCacheStore.put,
    },
    createAudio: () => new Audio(),
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    hashKey: sha256Hex,
    now: () => Date.now(),
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (id) => window.clearInterval(id),
    mediaSession:
      typeof navigator !== 'undefined' && 'mediaSession' in navigator
        ? navigator.mediaSession
        : null,
    ...(backgroundTasks ? { backgroundTasks } : {}),
  };
}
