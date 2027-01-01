/**
 * tablist 鍵盤流程（S5 a11y P29）：ArrowLeft/Right 循環、Home/End 跳首尾，
 * 選取後聚焦新 tab（roving tabindex 由呼叫端以 tabIndex 配合）。
 */
import { useRef, type KeyboardEvent } from 'react';

export function useTabListKeyboard<T extends string>(
  values: readonly T[],
  current: T,
  onSelect: (value: T) => void,
) {
  const tabRefs = useRef(new Map<T, HTMLButtonElement>());

  const registerTab = (value: T) => (el: HTMLButtonElement | null) => {
    if (el) tabRefs.current.set(value, el);
    else tabRefs.current.delete(value);
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    const index = values.indexOf(current);
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (index + 1) % values.length;
    else if (e.key === 'ArrowLeft') next = (index - 1 + values.length) % values.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = values.length - 1;
    if (next === null) return;
    e.preventDefault();
    const nextValue = values[next];
    onSelect(nextValue);
    tabRefs.current.get(nextValue)?.focus();
  };

  return { registerTab, handleKeyDown };
}
