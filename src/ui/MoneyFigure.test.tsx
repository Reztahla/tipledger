import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MoneyFigure } from './MoneyFigure';

describe('MoneyFigure', () => {
  it('reads the whole amount once and sets the cents apart for sighted readers', () => {
    const { container } = render(<strong><MoneyFigure cents={501_637} /></strong>);

    expect(screen.getByText('$5,016.37')).toBeInTheDocument();
    const visual = container.querySelector('.money-figure');
    expect(visual).toHaveAttribute('aria-hidden', 'true');
    expect(visual?.textContent).toBe('$5,016.37');
    expect(container.querySelector('.money-figure__cents')?.textContent).toBe('.37');
  });
});
