import { FormEvent, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { TransientState } from '../ui/RouteIllustration';
import { supabase } from '../db/client';

const EmailSchema = z.string().trim().toLowerCase().email();
const OtpSchema = z.string().regex(/^\d{6}$/);

type LoginStage = 'request' | 'verify';

const RESEND_COOLDOWN_MS = 60_000;

const NORMALIZED_OTP_ERROR_CODES = new Set([
  'otp_disabled',
  'signup_disabled',
  'user_not_found',
]);

function isNormalizedOtpRequestError(authError: {
  code?: string;
  message?: string;
}): boolean {
  const code = authError.code?.toLowerCase();
  if (code && NORMALIZED_OTP_ERROR_CODES.has(code)) {
    return true;
  }

  return /signups?\s+not\s+allowed|user\s+not\s+found|invite[- ]only|not\s+invited/i.test(
    authError.message ?? '',
  );
}

export function LoginForm() {
  const [email, setEmail] = useState('');
  const [token, setToken] = useState('');
  const [stage, setStage] = useState<LoginStage>('request');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [resendAvailableAt, setResendAvailableAt] = useState<number | null>(null);
  const [resendSeconds, setResendSeconds] = useState(0);
  const submitting = useRef(false);

  useEffect(() => {
    if (resendAvailableAt === null) {
      return;
    }

    const updateCountdown = () => {
      setResendSeconds(Math.max(0, Math.ceil((resendAvailableAt - Date.now()) / 1_000)));
    };

    const interval = window.setInterval(updateCountdown, 1_000);
    return () => window.clearInterval(interval);
  }, [resendAvailableAt]);

  const requestOtp = async (requestEmail: string, resend: boolean) => {
    if (submitting.current) {
      return;
    }

    submitting.current = true;
    setPending(true);
    setError(null);
    setStatus(null);

    try {
      const { error: authError } = await supabase.auth.signInWithOtp({
        email: requestEmail,
        options: { shouldCreateUser: false },
      });

      if (authError && !isNormalizedOtpRequestError(authError)) {
        setError(authError.message);
        return;
      }

      setEmail(requestEmail);
      setToken('');
      setStage('verify');
      setResendSeconds(RESEND_COOLDOWN_MS / 1_000);
      setResendAvailableAt(Date.now() + RESEND_COOLDOWN_MS);
      if (resend) {
        setStatus('If this email is invited, a new sign-in code was sent.');
      }
    } catch {
      setError('Unable to request a sign-in code. Please try again.');
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  const requestCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsedEmail = EmailSchema.safeParse(email);
    if (!parsedEmail.success) {
      setError('Enter a valid email address.');
      return;
    }

    await requestOtp(parsedEmail.data, false);
  };

  const resendCode = async () => {
    if (resendAvailableAt === null || Date.now() < resendAvailableAt) {
      return;
    }
    await requestOtp(email, true);
  };

  const verifyCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current) {
      return;
    }

    const parsedToken = OtpSchema.safeParse(token);
    if (!parsedToken.success) {
      setError('Enter the six-digit code from your email.');
      return;
    }

    submitting.current = true;
    setPending(true);
    setError(null);

    try {
      const { error: authError } = await supabase.auth.verifyOtp({
        email,
        token: parsedToken.data,
        type: 'email',
      });

      if (authError) {
        setError(authError.message);
        return;
      }

      setConfirmed(true);
    } catch {
      setError('Unable to verify the sign-in code. Please try again.');
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  if (confirmed) {
    return (
      <TransientState kind="loading">
        <p role="status">Sign-in confirmed. Loading your household…</p>
      </TransientState>
    );
  }

  if (stage === 'verify') {
    return (
      <form onSubmit={verifyCode} noValidate>
        <p className="auth-card__note">If {email} is invited, a six-digit sign-in code was sent.</p>
        <label className="field">
          <span className="field__label">Six-digit code</span>
          <input
            className="otp-input"
            autoComplete="one-time-code"
            enterKeyHint="done"
            inputMode="numeric"
            maxLength={6}
            name="token"
            onChange={(event) => setToken(event.target.value)}
            pattern="[0-9]{6}"
            required
            value={token}
          />
        </label>
        {error ? <p role="alert">{error}</p> : null}
        {status ? <p role="status">{status}</p> : null}
        <button className="auth-submit" disabled={pending} type="submit">
          {pending ? 'Verifying sign-in code…' : 'Verify sign-in code'}
        </button>
        <button
          className="button-secondary"
          disabled={pending || resendSeconds > 0}
          onClick={resendCode}
          type="button"
        >
          {pending
            ? 'Sending sign-in code…'
            : resendSeconds > 0
              ? `Resend sign-in code in ${resendSeconds} ${resendSeconds === 1 ? 'second' : 'seconds'}`
              : 'Resend sign-in code'}
        </button>
      </form>
    );
  }

  return (
    <form onSubmit={requestCode} noValidate>
      <label className="field">
        <span className="field__label">Email address</span>
        <input
          autoCapitalize="none"
          autoComplete="email"
          autoCorrect="off"
          enterKeyHint="send"
          inputMode="email"
          name="email"
          onChange={(event) => setEmail(event.target.value)}
          required
          spellCheck={false}
          type="email"
          value={email}
        />
      </label>
      {error ? <p role="alert">{error}</p> : null}
      <button className="auth-submit" disabled={pending} type="submit">
        {pending ? 'Sending sign-in code…' : 'Send sign-in code'}
      </button>
    </form>
  );
}
