type NavigatorWithStandalone = {
  standalone?: boolean;
  userAgent: string;
};

function displayModeIsStandalone(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(display-mode: standalone)').matches;
}

export function isIosBrowserNotStandalone(
  navigatorLike: NavigatorWithStandalone | undefined = typeof navigator === 'undefined' ? undefined : navigator,
  matchStandalone: boolean | undefined = undefined,
): boolean {
  if (!navigatorLike) {
    return false;
  }

  const isIPhone = /iPhone/i.test(navigatorLike.userAgent);
  if (!isIPhone) {
    return false;
  }

  const standalone = Boolean(navigatorLike.standalone)
    || (matchStandalone ?? displayModeIsStandalone());
  return !standalone;
}
