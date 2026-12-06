import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PressBeadRoot } from './PressBeadRoot';

const haptics = vi.hoisted(() => ({ hapticTap: vi.fn() }));
vi.mock('./haptics', () => haptics);

describe('PressBeadRoot', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('places the liquid-glass press bead at the contact point', () => {
    render(
      <PressBeadRoot>
        <button type="button">Add shift</button>
      </PressBeadRoot>,
    );

    const button = screen.getByRole('button', { name: 'Add shift' });
    Object.defineProperty(button, 'getBoundingClientRect', {
      value: () => ({ left: 10, top: 20, width: 100, height: 50, right: 110, bottom: 70, x: 10, y: 20, toJSON: () => ({}) }),
    });

    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 60, clientY: 45 }));

    expect(button).toHaveClass('is-pressed');
    expect(button.style.getPropertyValue('--press-x')).toBe('50%');
    expect(button.style.getPropertyValue('--press-y')).toBe('50%');
    expect(haptics.hapticTap).not.toHaveBeenCalled();
  });

  it('fires the visual-first haptic only on primary tab presses', () => {
    render(
      <PressBeadRoot>
        <nav aria-label="Primary" className="bottom-nav">
          <a className="bottom-nav__link" href="/">Home</a>
        </nav>
      </PressBeadRoot>,
    );

    const link = screen.getByRole('link', { name: 'Home' });
    Object.defineProperty(link, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 80, height: 44, right: 80, bottom: 44, x: 0, y: 0, toJSON: () => ({}) }),
    });

    link.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 16, clientY: 11 }));

    expect(link).toHaveClass('is-pressed');
    expect(link.style.getPropertyValue('--press-x')).toBe('20%');
    expect(link.style.getPropertyValue('--press-y')).toBe('25%');
    expect(haptics.hapticTap).toHaveBeenCalledOnce();
  });
});
