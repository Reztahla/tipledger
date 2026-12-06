import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  signInWithOtp: vi.fn(),
  verifyOtp: vi.fn(),
}));

vi.mock('../db/client', () => ({ supabase: { auth } }));

import { LoginForm } from './LoginForm';

describe('LoginForm', () => {
  beforeEach(() => {
    auth.signInWithOtp.mockReset().mockResolvedValue({ data: {}, error: null });
    auth.verifyOtp.mockReset().mockResolvedValue({ data: {}, error: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('requests an invite-only code for a normalized email address', async () => {
    const user = userEvent.setup();
    render(<LoginForm />);

    await user.type(screen.getByLabelText('Email address'), ' MEMBER@tipledger.test ');
    await user.click(screen.getByRole('button', { name: 'Send sign-in code' }));

    expect(await screen.findByLabelText('Six-digit code')).toBeVisible();
    expect(
      screen.getByText('If member@tipledger.test is invited, a six-digit sign-in code was sent.'),
    ).toBeVisible();
    expect(auth.signInWithOtp).toHaveBeenCalledWith({
      email: 'member@tipledger.test',
      options: { shouldCreateUser: false },
    });
  });

  it.each([
    { code: 'otp_disabled', message: 'Signups not allowed for otp' },
    { code: 'signup_disabled', message: 'Signups not allowed for this instance' },
    { code: 'user_not_found', message: 'User not found' },
  ])(
    'normalizes uninvited or unknown email responses (%s) identically to invited addresses',
    async (authError) => {
      vi.useFakeTimers();
      auth.signInWithOtp.mockResolvedValue({ data: {}, error: authError });
      render(<LoginForm />);

      fireEvent.change(screen.getByLabelText('Email address'), {
        target: { value: 'unknown@tipledger.test' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Send sign-in code' }));
      await act(async () => undefined);

      expect(screen.getByLabelText('Six-digit code')).toBeVisible();
      expect(
        screen.getByText('If unknown@tipledger.test is invited, a six-digit sign-in code was sent.'),
      ).toBeVisible();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Resend sign-in code in 60 seconds' }),
      ).toBeDisabled();

      act(() => vi.advanceTimersByTime(60_000));
      fireEvent.click(screen.getByRole('button', { name: 'Resend sign-in code' }));
      await act(async () => undefined);

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent(
        'If this email is invited, a new sign-in code was sent.',
      );
      expect(
        screen.getByRole('button', { name: 'Resend sign-in code in 60 seconds' }),
      ).toBeDisabled();
    },
  );

  it('verifies the exact six-digit code before completing sign-in', async () => {
    const user = userEvent.setup();
    render(<LoginForm />);

    await user.type(screen.getByLabelText('Email address'), 'member@tipledger.test');
    await user.click(screen.getByRole('button', { name: 'Send sign-in code' }));
    await user.type(await screen.findByLabelText('Six-digit code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Verify sign-in code' }));

    await waitFor(() => expect(auth.verifyOtp).toHaveBeenCalledOnce());
    expect(auth.verifyOtp).toHaveBeenCalledWith({
      email: 'member@tipledger.test',
      token: '123456',
      type: 'email',
    });
    expect(screen.getByText('Sign-in confirmed. Loading your household…')).toBeVisible();
  });

  it('shows genuine sign-in errors without exposing markup', async () => {
    const user = userEvent.setup();
    auth.signInWithOtp.mockResolvedValue({
      data: {},
      error: { message: '<strong>Too many requests.</strong>' },
    });
    const { container } = render(<LoginForm />);

    await user.type(screen.getByLabelText('Email address'), 'member@tipledger.test');
    await user.click(screen.getByRole('button', { name: 'Send sign-in code' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '<strong>Too many requests.</strong>',
    );
    expect(container.querySelector('strong')).toBeNull();
  });

  it('resends an invite-only code only after the production cooldown', async () => {
    vi.useFakeTimers();
    render(<LoginForm />);

    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: ' MEMBER@tipledger.test ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send sign-in code' }));
    await act(async () => undefined);

    expect(screen.getByRole('button', { name: 'Resend sign-in code in 60 seconds' })).toBeDisabled();
    expect(auth.signInWithOtp).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(60_000));
    const resend = screen.getByRole('button', { name: 'Resend sign-in code' });
    expect(resend).toBeEnabled();
    fireEvent.click(resend);
    await act(async () => undefined);

    expect(auth.signInWithOtp).toHaveBeenCalledTimes(2);
    expect(auth.signInWithOtp).toHaveBeenLastCalledWith({
      email: 'member@tipledger.test',
      options: { shouldCreateUser: false },
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'If this email is invited, a new sign-in code was sent.',
    );
    expect(screen.getByRole('button', { name: 'Resend sign-in code in 60 seconds' })).toBeDisabled();
  });

  it('keeps resend available after a definitive resend failure', async () => {
    vi.useFakeTimers();
    auth.signInWithOtp
      .mockResolvedValueOnce({ data: {}, error: null })
      .mockResolvedValueOnce({ data: {}, error: { message: 'Email provider is unavailable.' } });
    render(<LoginForm />);

    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: 'member@tipledger.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send sign-in code' }));
    await act(async () => undefined);
    act(() => vi.advanceTimersByTime(60_000));

    fireEvent.click(screen.getByRole('button', { name: 'Resend sign-in code' }));
    await act(async () => undefined);

    expect(screen.getByRole('alert')).toHaveTextContent('Email provider is unavailable.');
    expect(
      screen.queryByText('If this email is invited, a new sign-in code was sent.'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resend sign-in code' })).toBeEnabled();
  });
});
