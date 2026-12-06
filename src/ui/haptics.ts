export function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

export function hapticTap(): void {
  if (prefersReducedMotion()) {
    return;
  }

  try {
    navigator.vibrate?.(12);
  } catch {
    // iOS Safari does not expose Taptic Engine to PWAs. Visual press is the fallback.
  }
}
