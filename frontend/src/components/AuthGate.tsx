import { ArrowLeft, Lock, ShieldAlert } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, type AuthStatus } from '../lib/api';
import { errorMessage } from '../store/app.store';
import { Button, ErrorText, Input } from './ui';

export function AuthGate({ auth, onAuthenticated }: { auth: AuthStatus; onAuthenticated(): Promise<void> }) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(username, password);
      await onAuthenticated();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (auth.authMode === 'sso') {
    return (
      <main className="flex h-full items-center justify-center bg-base p-6">
        <div className="w-full max-w-sm rounded-xl border border-line bg-panel p-6 text-center shadow-xl">
          <div className="mx-auto mb-4 flex size-11 items-center justify-center rounded-full bg-raised text-accent">
            <ShieldAlert size={22} />
          </div>
          <h1 className="text-base font-semibold text-ink">{auth.appName}</h1>
          <p className="mt-2 text-[13px] text-soft">
            Your database session has expired or was not launched from your cloud dashboard.
          </p>
          {auth.returnUrl && (
            <a
              href={auth.returnUrl}
              className="mt-5 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded bg-accent px-3 text-[13px] font-medium text-white hover:opacity-90"
            >
              <ArrowLeft size={14} />
              Return to dashboard
            </a>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="flex h-full items-center justify-center bg-base p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-xl border border-line bg-panel p-6 shadow-xl">
        <div className="flex items-center gap-2.5">
          <div className="flex size-9 items-center justify-center rounded-lg bg-raised text-accent">
            <Lock size={18} />
          </div>
          <div>
            <h1 className="text-base font-semibold text-ink">{auth.appName}</h1>
            <p className="text-[12px] text-faint">Sign in to manage databases</p>
          </div>
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-[12.5px] text-soft">Username</span>
          <Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus required />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[12.5px] text-soft">Password</span>
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        </label>
        {error && <ErrorText>{error}</ErrorText>}
        <Button type="submit" variant="primary" disabled={busy} className="w-full justify-center">
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
    </main>
  );
}
