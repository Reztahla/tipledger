import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BottomNav } from './BottomNav';

describe('BottomNav', () => {
  it('pairs every route label with a decorative SVG icon and selects only the current destination', () => {
    render(
      <MemoryRouter initialEntries={['/payouts']}>
        <BottomNav />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(nav.querySelectorAll('svg.nav-icon')).toHaveLength(5);
    expect(nav.querySelector('svg.nav-icon')?.getAttribute('aria-hidden')).toBe('true');

    expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: 'Payouts' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Payouts' })).toHaveClass('is-active');
  });

  it('does not keep Home selected on nested household routes', () => {
    render(
      <MemoryRouter initialEntries={['/calendar']}>
        <BottomNav />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveAttribute('aria-current', 'page');
  });
});
