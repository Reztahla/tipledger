import { render, screen } from '@testing-library/react';
import { beforeEach, vi } from 'vitest';

const supabase = vi.hoisted(() => ({
  auth: {
    getSession: vi.fn(),
    onAuthStateChange: vi.fn(),
  },
}));

vi.mock('../db/client', () => ({ supabase }));

import { App } from './App';

beforeEach(() => {
  supabase.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
  supabase.auth.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
});

it('renders the private TipLedger shell', async () => {
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect(screen.getByLabelText('Email address')).toBeVisible();
});
