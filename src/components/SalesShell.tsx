import React from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { useAuth, signOut } from '../lib/auth';
import { useSettings } from '../store/useSettings';
import { notifySignOutSuccess } from '../lib/authNotifications';

/**
 * Everything a signed-in sales person sees: a bar with their name and Sign out,
 * and the Sales page. Any other address goes to the Sales page.
 */
export function SalesShell() {
  const { user } = useAuth();
  const { faviconUrl } = useSettings();
  const { pathname } = useLocation();

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-background text-foreground">
      <header className="sticky top-0 z-50 border-b border-border bg-background">
        <div className="mx-auto flex h-14 max-w-[1700px] items-center justify-between gap-3 px-4 sm:h-18 sm:px-6">
          <span className="flex min-w-0 items-center gap-2">
            {faviconUrl && <img src={faviconUrl} alt="" referrerPolicy="no-referrer" className="h-8 w-8 shrink-0 rounded-full object-contain" />}
            <span className="truncate text-sm font-black uppercase tracking-tighter sm:text-xl">FreshNLocal<span className="text-primary">.CO</span></span>
          </span>
          <span className="flex min-w-0 items-center gap-3">
            <span className="truncate text-sm font-semibold">{user?.displayName || 'Sales'}</span>
            <button type="button" onClick={async () => { await signOut(); notifySignOutSuccess(); }}
              className="flex shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm font-semibold hover:bg-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground">
              <LogOut aria-hidden className="h-4 w-4" /> Sign out
            </button>
          </span>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[1700px] p-3 sm:p-6">
        {pathname === '/sales' ? (
          <React.Suspense fallback={<p role="status" className="py-24 text-center text-sm text-muted-foreground">Loading…</p>}><Outlet /></React.Suspense>
        ) : <Navigate to="/sales" replace />}
      </main>
    </div>
  );
}
