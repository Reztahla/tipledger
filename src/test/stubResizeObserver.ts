import { vi } from 'vitest';

/**
 * jsdom has no ResizeObserver, and EChartsPanel renders its interactive chart
 * only where one exists. Undo with vi.unstubAllGlobals().
 */
export function stubResizeObserver(): void {
  vi.stubGlobal('ResizeObserver', class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
}
