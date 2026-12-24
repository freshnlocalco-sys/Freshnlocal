/**
 * Where a staff member's one-time "set your password" link lands (Stage 5 of
 * removing Firebase, STAGE5_STAFF_SIGNIN.md).
 *
 * An admin runs scripts/staffSetPasswordLinks.ts, which prints a Supabase
 * recovery link per staff account. Opening it signs the browser in with a
 * short-lived recovery session, good for one thing: setting the password here.
 * That session is never treated as an account (otpAuth.ts skips this page, and
 * the server refuses recovery sessions for staff work). Once the password is
 * set, it signs out, and the staff member signs in normally.
 */

import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { readRecoveryFragment } from '../lib/recoveryLink';
import { SEO } from '../components/SEO';

type Stage = 'checking' | 'ready' | 'invalid' | 'saving' | 'done';
const MIN_LENGTH = 10;

export function SetPassword() {
  const [stage, setStage] = useState<Stage>('checking');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supabase) { setStage('invalid'); return; }
    // The link's session arrives in the address fragment. The shop's client
    // never reads the fragment itself (detectSessionInUrl is off), so this page
    // does: see src/lib/recoveryLink.ts.
    const fragment = readRecoveryFragment(window.location.hash);
    // Take the tokens out of the address bar straight away, so they are not
    // left in history, a screenshot or a copied address.
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    if (fragment.kind === 'error') { setStage('invalid'); return; }

    let settled = false;
    if (fragment.kind === 'tokens') {
      void supabase.auth
        .setSession({ access_token: fragment.accessToken, refresh_token: fragment.refreshToken })
        .then(({ data, error: err }) => {
          if (err) console.warn('[SET PASSWORD] session', err.status, err.message);
          settled = true;
          setStage(!err && data.session ? 'ready' : 'invalid');
        })
        // A mangled token (a link cut short when copied) makes the client
        // throw rather than return an error; without this the page would
        // sit on "checking" for ever.
        .catch((err: unknown) => {
          console.warn('[SET PASSWORD] session', err instanceof Error ? err.message : err);
          settled = true;
          setStage('invalid');
        });
    }
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (session && (event === 'PASSWORD_RECOVERY' || event === 'SIGNED_IN' || event === 'INITIAL_SESSION')) {
        settled = true;
        setStage('ready');
      }
    });
    // No tokens in the address (a reload, or React running this twice in
    // development after the address was cleaned): use a session already set.
    const timer = setTimeout(async () => {
      if (settled || fragment.kind === 'tokens') return;
      const { data } = await supabase!.auth.getSession();
      setStage(data.session ? 'ready' : 'invalid');
    }, 1500);
    return () => { sub.subscription.unsubscribe(); clearTimeout(timer); };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < MIN_LENGTH) { setError(`Use at least ${MIN_LENGTH} characters.`); return; }
    if (password !== confirm) { setError('The two passwords do not match.'); return; }
    setStage('saving');
    const { error: err } = await supabase!.auth.updateUser({ password });
    if (err) {
      console.warn('[SET PASSWORD]', err.status, err.message);
      setError(/weak|short|pwned|leaked/i.test(err.message)
        ? 'That password is too easy to guess, or has appeared in a data leak. Choose another.'
        : 'The password could not be saved. The link may have expired; ask an admin for a new one.');
      setStage('ready');
      return;
    }
    // The recovery session has done its job. Sign out, so the staff member
    // signs in properly with the password they just chose.
    // Every device, on purpose: a new password ends the sessions made with the old one.
    await supabase!.auth.signOut({ scope: 'global' }).catch(() => {});
    setStage('done');
  };

  return (
    <div className="max-w-md mx-auto my-16 p-8 rounded-[28px] bg-secondary border border-border space-y-4 shadow-sm">
      <SEO title="Set your password" description="Set your staff password" />
      <div className="text-center">
        <span className="text-primary font-mono text-xs uppercase tracking-widest block">STAFF</span>
        <h1 className="text-xl font-black uppercase text-foreground">Set your password</h1>
      </div>

      {stage === 'checking' && <p className="text-xs text-center text-muted-foreground" role="status">Checking your link…</p>}

      {stage === 'invalid' && (
        <div className="text-xs text-center space-y-3" role="alert">
          <p className="text-foreground">This link has expired or has already been used.</p>
          <p className="text-muted-foreground">Ask an admin for a new set-password link.</p>
        </div>
      )}

      {(stage === 'ready' || stage === 'saving') && (
        <form onSubmit={submit} className="space-y-3" noValidate>
          <div>
            <label htmlFor="new-password" className="block text-[10px] font-bold uppercase tracking-widest mb-1">New password</label>
            <input id="new-password" type="password" autoComplete="new-password" required minLength={MIN_LENGTH}
              value={password} onChange={e => setPassword(e.target.value)}
              aria-describedby="password-help" aria-invalid={!!error}
              className="w-full border border-border px-3 py-2 bg-white outline-none text-sm rounded-lg focus:border-primary" />
            <p id="password-help" className="text-[10px] text-muted-foreground mt-1">At least {MIN_LENGTH} characters. A short phrase is easiest to remember.</p>
          </div>
          <div>
            <label htmlFor="confirm-password" className="block text-[10px] font-bold uppercase tracking-widest mb-1">Type it again</label>
            <input id="confirm-password" type="password" autoComplete="new-password" required
              value={confirm} onChange={e => setConfirm(e.target.value)} aria-invalid={!!error}
              className="w-full border border-border px-3 py-2 bg-white outline-none text-sm rounded-lg focus:border-primary" />
          </div>
          {error && <p className="text-xs text-red-600" role="alert">{error}</p>}
          <button type="submit" disabled={stage === 'saving'} className="slice-btn-primary w-full py-3 disabled:opacity-60">
            {stage === 'saving' ? 'Saving…' : 'Set password'}
          </button>
        </form>
      )}

      {stage === 'done' && (
        <div className="text-xs text-center space-y-3" role="status">
          <p className="text-foreground font-bold">Password set.</p>
          <p className="text-muted-foreground">Sign in with your email and your new password.</p>
          <Link to="/admin" className="slice-btn-primary inline-block px-6 py-2.5">Go to sign in</Link>
        </div>
      )}
    </div>
  );
}
