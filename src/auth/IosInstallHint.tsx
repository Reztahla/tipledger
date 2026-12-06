import { isIosBrowserNotStandalone } from './iosStandalone';

export function IosInstallHint() {
  if (!isIosBrowserNotStandalone()) {
    return null;
  }

  return (
    <p className="ios-install-hint" role="note">
      To install, open this page in Safari, tap Share, then Add to Home Screen. Then open TipLedger from the new icon.
    </p>
  );
}
