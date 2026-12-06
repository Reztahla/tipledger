import { type ReactNode, useEffect } from 'react';
import { hapticTap } from './haptics';

const PRESSABLE = 'button, [role="button"], a.bottom-nav__link';

function setPressPoint(target: HTMLElement, event: PointerEvent): void {
  const rect = target.getBoundingClientRect();
  const x = rect.width === 0 ? 50 : ((event.clientX - rect.left) / rect.width) * 100;
  const y = rect.height === 0 ? 50 : ((event.clientY - rect.top) / rect.height) * 100;
  target.style.setProperty('--press-x', `${x}%`);
  target.style.setProperty('--press-y', `${y}%`);
}

export function PressBeadRoot({ children }: { children: ReactNode }) {
  useEffect(() => {
    const clearPressed = () => {
      document.querySelectorAll('.is-pressed').forEach((element) => {
        element.classList.remove('is-pressed');
      });
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = (event.target as Element | null)?.closest<HTMLElement>(PRESSABLE);
      if (!target || target.hasAttribute('disabled')) {
        return;
      }

      setPressPoint(target, event);
      target.classList.add('is-pressed');
      if (target.closest('.bottom-nav')) {
        hapticTap();
      }
    };

    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('pointerup', clearPressed);
    document.addEventListener('pointercancel', clearPressed);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('pointerup', clearPressed);
      document.removeEventListener('pointercancel', clearPressed);
    };
  }, []);

  return children;
}
