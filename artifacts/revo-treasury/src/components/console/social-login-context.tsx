import {
  Component,
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { ChainParams } from '@workspace/api-client-react';
import type { useArcWallet } from '@/hooks/use-arc-wallet';
import { setActiveProvider, type Eip1193Provider } from '@/lib/arc-wallet';
import {
  PRIVY_APP_ID,
  personalWalletPreferred,
  setPersonalWalletPreferred,
  type SocialMethod,
} from '@/lib/social-login';

// Loaded only for people who pick Google, email or X. Someone using a browser
// wallet never downloads the SDK and never contacts Privy.
const PrivyBridge = lazy(() => import('./privy-bridge'));

/** How long the login service may take before we say it is unreachable. */
const LOAD_TIMEOUT_MS = 25_000;

export type SocialAccounts = Partial<Record<SocialMethod, string>>;

/** What the lazily loaded SDK offers once it is running. */
export interface SocialActions {
  start: (method: SocialMethod) => Promise<void>;
  link: (method: SocialMethod) => void;
  logout: () => Promise<void>;
  exportKey: () => Promise<void>;
  addSecondStep: () => Promise<void>;
}

export interface SocialWallet {
  address: string;
  accounts: SocialAccounts;
  hasSecondStep: boolean;
}

type SocialLoginContextType = {
  /** False when no app ID is configured. */
  available: boolean;
  /** The method being signed in with, or 'restore' while a login reloads. */
  busy: SocialMethod | 'restore' | null;
  error: string | null;
  /** Set once the person's own wallet is ready to use. */
  personal: SocialWallet | null;
  start: (method: SocialMethod) => void;
  /** Leaves the personal wallet and signs out of the login service. */
  leave: () => Promise<void>;
  link: (method: SocialMethod) => void;
  exportKey: () => Promise<void>;
  addSecondStep: () => Promise<void>;
};

const SocialLoginContext = createContext<SocialLoginContextType | null>(null);

export function SocialLoginProvider({
  info,
  wallet,
  children,
}: {
  info: ChainParams | undefined;
  wallet: ReturnType<typeof useArcWallet>;
  children: ReactNode;
}) {
  const available = PRIVY_APP_ID !== '';
  const [mounted, setMounted] = useState(() => available && personalWalletPreferred());
  const [busy, setBusy] = useState<SocialMethod | 'restore' | null>(() =>
    available && personalWalletPreferred() ? 'restore' : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [personal, setPersonal] = useState<SocialWallet | null>(null);
  const [actions, setActions] = useState<SocialActions | null>(null);
  const requested = useRef<SocialMethod | null>(null);
  const { connect, disconnect } = wallet;

  const fail = useCallback((message: string | null) => {
    requested.current = null;
    setBusy(null);
    setError(message);
  }, []);

  const start = useCallback(
    (method: SocialMethod) => {
      if (busy) return;
      setError(null);
      setBusy(method);
      setMounted(true);
      if (actions) void actions.start(method);
      else requested.current = method;
    },
    [actions, busy],
  );

  // The SDK reports in here once it is ready to act.
  const onActions = useCallback((next: SocialActions | null) => {
    setActions(next);
    const method = requested.current;
    if (next && method) {
      requested.current = null;
      void next.start(method);
    }
  }, []);

  const onWallet = useCallback(
    async (provider: Eip1193Provider) => {
      setPersonalWalletPreferred(true);
      await connect(provider);
    },
    [connect],
  );

  const onReady = useCallback((next: SocialWallet) => {
    setPersonal(next);
    setBusy(null);
    setError(null);
  }, []);

  /** No one is signed in to the login service. */
  const onSignedOut = useCallback(() => {
    if (personalWalletPreferred()) {
      setPersonalWalletPreferred(false);
      setActiveProvider(null);
      disconnect();
    }
    setPersonal(null);
    setBusy((current) => (current === 'restore' ? null : current));
  }, [disconnect]);

  const leave = useCallback(async () => {
    if (!mounted) return;
    try {
      await actions?.logout();
    } finally {
      onSignedOut();
      setBusy(null);
    }
  }, [actions, mounted, onSignedOut]);

  // A blocked or offline login service must not leave the page waiting.
  const waiting = (mounted && !actions) || busy === 'restore';
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(() => {
      onSignedOut();
      fail('The login service did not answer. Reload the page, or use a crypto wallet.');
    }, LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waiting, fail, onSignedOut]);

  // Pressing Back from Google or X restores the page exactly as it was left.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setBusy(null);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  const onCrash = useCallback(() => {
    setMounted(false);
    setActions(null);
    setPersonal(null);
    setPersonalWalletPreferred(false);
    setActiveProvider(null);
    disconnect();
    fail('The login service could not start in this browser. Try again, or use a crypto wallet.');
  }, [disconnect, fail]);

  const value = useMemo<SocialLoginContextType>(
    () => ({
      available,
      busy,
      error,
      personal,
      start,
      leave,
      link: (method) => actions?.link(method),
      exportKey: async () => actions?.exportKey(),
      addSecondStep: async () => actions?.addSecondStep(),
    }),
    [available, busy, error, personal, start, leave, actions],
  );

  return (
    <SocialLoginContext.Provider value={value}>
      {children}
      {/* A sibling, never a parent: if the SDK fails, the console stays up. */}
      {mounted && info && (
        <BridgeBoundary onCrash={onCrash}>
          <Suspense fallback={null}>
            <PrivyBridge
              appId={PRIVY_APP_ID}
              info={info}
              onActions={onActions}
              onWallet={onWallet}
              onReady={onReady}
              onSignedOut={onSignedOut}
              onError={fail}
            />
          </Suspense>
        </BridgeBoundary>
      )}
    </SocialLoginContext.Provider>
  );
}

class BridgeBoundary extends Component<
  { children: ReactNode; onCrash: () => void },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error(`Login service failed: ${error?.message ?? String(error)}`);
    this.props.onCrash();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function useSocialLogin() {
  const ctx = useContext(SocialLoginContext);
  if (!ctx) throw new Error('useSocialLogin must be used within SocialLoginProvider');
  return ctx;
}
