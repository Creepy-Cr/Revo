import { useState } from 'react';
import { Check, Loader2, X } from 'lucide-react';
import { useApproveConnection } from '@workspace/api-client-react';
import { AccessGate } from '@/components/console/access-gate';
import { AuthProvider, useAuthContext } from '@/components/console/auth-context';
import { WalletProvider } from '@/components/console/wallet-context';
import { apiErrorMessage } from '@/lib/api-error';
import { shortAddress } from '@/lib/arc-wallet';
import { clearConnectRequest, connectAppName, takeConnectRequest } from '@/lib/connect-request';

const MAY = [
  'See your balances, activity and Auto Invest results',
  'Write an Auto Invest draft for you to review',
  'Turn Auto Invest off',
];
const MAY_NOT = ['Turn Auto Invest on', 'Withdraw, send or trade your money', 'Change limits or settings'];

export default function Connect() {
  return (
    <WalletProvider>
      <AuthProvider>
        <Approval />
      </AuthProvider>
    </WalletProvider>
  );
}

function Approval() {
  const { session, isLoading, signOut } = useAuthContext();
  const [request] = useState(takeConnectRequest);
  const [leaving, setLeaving] = useState(false);
  const decide = useApproveConnection();
  const app = request && connectAppName(request);

  if (!request || !app) {
    return (
      <Frame title="Nothing to connect">
        <p className="text-sm text-muted-foreground leading-relaxed">
          Start from Claude or ChatGPT: add Revo as a connector there, and it brings you back here to approve it.
        </p>
      </Frame>
    );
  }
  if (isLoading) {
    return (
      <Frame title={`Connect ${app}`}>
        <Loader2 className="w-5 h-5 animate-spin text-primary" aria-label="Loading" />
      </Frame>
    );
  }
  if (!session) return <AccessGate reason={`Sign in to choose whether ${app} may connect to your treasury.`} />;

  const answer = (approve: boolean) =>
    decide.mutate(
      { data: { ...request, approve } },
      {
        onSuccess: ({ redirectTo }) => {
          setLeaving(true);
          clearConnectRequest();
          window.location.assign(redirectTo);
        },
      },
    );
  const busy = decide.isPending || leaving;

  return (
    <Frame title={`Connect ${app} to your treasury?`}>
      <p className="text-sm text-muted-foreground leading-relaxed">
        Signed in as <span className="font-mono text-white/90">{shortAddress(session.wallet)}</span>.{' '}
        <button type="button" onClick={() => void signOut()} disabled={busy} className="underline hover:text-white">
          Use another account
        </button>
      </p>
      <Permissions title={`${app} can`} items={MAY} allowed />
      <Permissions title={`${app} cannot`} items={MAY_NOT} />
      {decide.isError && (
        <p role="alert" className="text-sm text-red-400 leading-relaxed">
          {apiErrorMessage(decide.error, 'That did not work. Start again from the app.')}
        </p>
      )}
      <div className="flex flex-col sm:flex-row gap-3">
        <button
          type="button"
          onClick={() => answer(true)}
          disabled={busy}
          data-testid="button-connect-allow"
          className="flex-1 h-12 flex items-center justify-center gap-2 bg-primary hover:bg-orange-600 text-white text-sm font-medium transition-colors disabled:opacity-60"
        >
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}
          Allow
        </button>
        <button
          type="button"
          onClick={() => answer(false)}
          disabled={busy}
          data-testid="button-connect-cancel"
          className="flex-1 h-12 border border-white/15 hover:bg-white/5 text-sm transition-colors disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
      <p className="text-xs text-white/50 leading-relaxed">
        You go back to {new URL(request.redirectUri).host}. You can disconnect at any time in Revo under System.
      </p>
    </Frame>
  );
}

function Permissions({ title, items, allowed = false }: { title: string; items: string[]; allowed?: boolean }) {
  const Icon = allowed ? Check : X;
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium">{title}</h2>
      <ul className="space-y-2">
        {items.map((item) => (
          <li key={item} className="flex gap-3 text-sm text-white/80 leading-relaxed">
            <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${allowed ? 'text-green-400' : 'text-white/40'}`} aria-hidden />
            {item}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="min-h-[100dvh] bg-black text-white grid place-items-center px-4 py-10">
      <div className="w-full max-w-lg space-y-7">
        <p className="font-display font-medium tracking-tight text-lg">Revo Treasury</p>
        <h1 className="font-display font-medium tracking-tight text-3xl leading-tight">{title}</h1>
        {children}
      </div>
    </main>
  );
}
