import { useState } from 'react';
import { BrandMark, Glyph } from '../../ui/Icons';
import { THEME_OPTIONS, themeInstallLink, useTheme } from '../../ui/theme';

type CopyState = 'idle' | 'copied' | 'failed';

export function ThemeSection() {
  const { theme, setTheme } = useTheme();
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const selected = THEME_OPTIONS.find((option) => option.id === theme) ?? THEME_OPTIONS[0];
  const installLink = themeInstallLink(theme);

  async function copyInstallLink() {
    try {
      await navigator.clipboard.writeText(installLink);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }

  return (
    <section aria-labelledby="theme-heading" className="settings-section theme-picker">
      <h2 id="theme-heading">Theme on this phone</h2>
      <div aria-label="Theme" className="theme-options" role="group">
        {THEME_OPTIONS.map((option) => (
          <button
            aria-pressed={theme === option.id}
            className={`theme-option theme-option--${option.id}`}
            key={option.id}
            onClick={() => {
              setTheme(option.id);
              setCopyState('idle');
            }}
            type="button"
          >
            <span className="theme-option__icon">
              <BrandMark size={40} />
            </span>
            <strong className="theme-option__text">{option.label}</strong>
            <span className="theme-option__check">
              <Glyph name="check" size={20} />
            </span>
          </button>
        ))}
      </div>
      <div className="theme-install">
        <h3>Home Screen icon</h3>
        <p>To switch to the {selected.label} icon:</p>
        <ol>
          <li>Copy this link and open it in Safari.</li>
          <li>Tap Share, then Add to Home Screen.</li>
          <li>Open the new icon, sign in and choose {selected.label}.</li>
          <li>Remove the old icon.</li>
        </ol>
        <div className="theme-install__link">
          <code>{installLink}</code>
          <button className="button-secondary" onClick={() => void copyInstallLink()} type="button">
            <Glyph name={copyState === 'copied' ? 'check' : 'copy'} size={18} />
            {copyState === 'copied' ? 'Copied' : 'Copy link'}
          </button>
        </div>
        {copyState === 'copied' ? <p className="sr-only" role="status">Link copied</p> : null}
        {copyState === 'failed' ? <p role="alert">Couldn't copy it. Press and hold the link to copy it instead.</p> : null}
      </div>
    </section>
  );
}
