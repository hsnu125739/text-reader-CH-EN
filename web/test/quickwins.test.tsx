import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../src/components/Dialog';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import { createCachedLoader } from '../src/core/pdfjs-loader';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('S0 quick wins', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    // jsdom 未實作 showModal/close，補上最小 stub 供 Dialog effect 使用
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('createCachedLoader 失敗清快取可重試，成功後快取共用', async () => {
    let calls = 0;
    const load = createCachedLoader(async () => {
      calls++;
      if (calls === 1) throw new Error('chunk failed');
      return { ok: true };
    });
    await expect(load()).rejects.toThrow('chunk failed');
    await expect(load()).resolves.toEqual({ ok: true });
    await expect(load()).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it('Dialog 關閉時不渲染 children，開啟時渲染', () => {
    const renderDialog = (open: boolean) => (
      <Dialog open={open} onClose={() => {}} title="測試">
        <p>對話框內容</p>
      </Dialog>
    );
    act(() => root.render(renderDialog(false)));
    expect(container.textContent).not.toContain('對話框內容');
    act(() => root.render(renderDialog(true)));
    expect(container.textContent).toContain('對話框內容');
    act(() => root.render(renderDialog(false)));
    expect(container.textContent).not.toContain('對話框內容');
  });

  it('ErrorBoundary 顯示錯誤與重試，重試後恢復子樹', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldThrow = true;
    function Bomb() {
      if (shouldThrow) throw new Error('boom');
      return <p>已恢復</p>;
    }
    act(() =>
      root.render(
        <ErrorBoundary>
          <Bomb />
        </ErrorBoundary>,
      ),
    );
    expect(container.textContent).toContain('發生未預期的錯誤');
    expect(container.textContent).toContain('boom');
    shouldThrow = false;
    const retry = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '重試',
    );
    expect(retry).toBeTruthy();
    act(() => retry!.click());
    expect(container.textContent).toContain('已恢復');
  });
});
