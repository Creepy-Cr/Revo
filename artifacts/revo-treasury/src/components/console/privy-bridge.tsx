import { useEffect, useMemo, useRef, useState } from 'react';
import {
  PrivyProvider,
  getEmbeddedConnectedWallet,
  useCreateWallet,
  useExportWallet,
  useLinkAccount,
  useLogin,
  useLoginWithOAuth,
  useMfaEnrollment,
  usePrivy,
  useSignMessage,
  useWallets,
  type ConnectedWallet,
  type User,
} from '@privy-io/react-auth';
import type { ChainParams } from '@workspace/api-client-react';
import { http } from 'viem';
import { useToast } from '@/hooks/use-toast';
import { ARC_CHAIN_ID, buildArcChain, type Eip1193Provider } from '@/lib/arc-wallet';
import { createPersonalWalletProvider } from '@/lib/personal-wallet';
import { isOAuthReturn, personalWalletPreferred } from '@/lib/social-login';
import type { SocialAccounts, SocialActions, SocialWallet } from './social-login-context';

interface BridgeProps {
  info: ChainParams;
  onActions: (actions: SocialActions | null) => void;
  onWallet: (provider: Eip1193Provider) => Promise<void>;
  onReady: (wallet: SocialWallet) => void;
  onSignedOut: () => void;
  /** Null means the person closed the window themselves. */
  onError: (message: string | null) => void;
}

/** Hosts the Privy SDK and hands its embedded wallet to the console. */
export default function PrivyBridge({ appId, ...props }: BridgeProps & { appId: string }) {
  const chain = useMemo(() => buildArcChain(props.info), [props.info]);
  return (
    <PrivyProvider
      appId={appId}
      config={{
        loginMethods: ['email', 'google', 'twitter'],
        appearance: {
          theme: '#0a0a0a',
          accentColor: '#fc3b00',
          walletChainType: 'ethereum-only',
          walletList: [],
        },
        legal: {
          termsAndConditionsUrl: `${window.location.origin}/terms`,
          privacyPolicyUrl: `${window.location.origin}/privacy`,
        },
        defaultChain: chain,
        supportedChains: [chain],
        embeddedWallets: {
          // Created below, so the same path serves every login method.
          ethereum: { createOnLogin: 'off' },
          // Moving money always shows a confirmation screen.
          showWalletUIs: true,
          priceDisplay: { primary: 'native-token', secondary: null },
        },
      }}
    >
      <Bridge {...props} />
    </PrivyProvider>
  );
}

function accountsOf(user: User | null): SocialAccounts {
  if (!user) return {};
  return {
    ...(user.google ? { google: user.google.email } : {}),
    ...(user.email ? { email: user.email.address } : {}),
    ...(user.twitter ? { twitter: user.twitter.username ? `@${user.twitter.username}` : 'X account' } : {}),
  };
}

const CLOSED_BY_USER = new Set(['exited_auth_flow', 'exited_link_flow', 'user_exited_link_flow']);

function loginErrorMessage(code: unknown): string | null {
  if (typeof code === 'string' && CLOSED_BY_USER.has(code)) return null;
  switch (code) {
    case 'oauth_user_denied':
      return 'Sign in was cancelled. Nothing was changed.';
    case 'oauth_unexpected':
    case 'invalid_credentials':
      return 'That sign in did not complete. Please try again.';
    default:
      return 'Sign in did not work. Please try again.';
  }
}

function hasEmbeddedWallet(user: User): boolean {
  return user.linkedAccounts.some(
    (account) =>
      account.type === 'wallet' &&
      account.chainType === 'ethereum' &&
      (account.walletClientType === 'privy' || account.walletClientType === 'privy-v2'),
  );
}

function Bridge({ info, onActions, onWallet, onReady, onSignedOut, onError }: BridgeProps) {
  const { toast } = useToast();
  const { ready: sdkReady, authenticated, user, logout } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const { createWallet } = useCreateWallet();
  const { exportWallet } = useExportWallet();
  const { signMessage } = useSignMessage();
  const { showMfaEnrollmentModal } = useMfaEnrollment();
  const { login } = useLogin({ onError: (code) => onError(loginErrorMessage(code)) });
  const { initOAuth, state: oauth } = useLoginWithOAuth({
    onError: (code) => onError(loginErrorMessage(code)),
  });
  const { linkGoogle, linkTwitter, linkEmail } = useLinkAccount({
    onSuccess: () => toast({ title: 'Login added', description: 'You can now use it to open this same treasury.' }),
    onError: (code) => {
      if (typeof code === 'string' && CLOSED_BY_USER.has(code)) return;
      toast({
        title: 'Login not added',
        description:
          code === 'linked_to_another_user'
            ? 'It already opens a different Revo account. Use another one.'
            : 'Please try again.',
        variant: 'destructive',
      });
    },
  });

  // The SDK's functions change identity between renders. Reading the latest
  // through a ref keeps the actions object stable for the whole console.
  const sdk = useRef({ authenticated, logout, login, initOAuth, exportWallet, showMfaEnrollmentModal, linkGoogle, linkTwitter, linkEmail, signMessage, createWallet });
  useEffect(() => {
    sdk.current = { authenticated, logout, login, initOAuth, exportWallet, showMfaEnrollmentModal, linkGoogle, linkTwitter, linkEmail, signMessage, createWallet };
  });

  // Only this browser's own ongoing login, or a return from Google or X, may
  // continue by itself. Any other login the SDK finds stored was left behind,
  // perhaps by someone else, and is ended before anything can use it.
  const [mayResume] = useState(personalWalletPreferred);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!sdkReady || settled) return;
    if (mayResume || !sdk.current.authenticated) {
      setSettled(true);
      return;
    }
    sdk.current
      .logout()
      .then(() => setSettled(true))
      .catch(() => onError('Sign in did not work. Please try again.'));
  }, [sdkReady, settled, mayResume, onError]);
  const ready = sdkReady && settled;

  const address = useRef<string | null>(null);

  useEffect(() => {
    if (!ready) return undefined;
    const actions: SocialActions = {
      start: async (method) => {
        try {
          // A half-finished earlier attempt must not answer a new one.
          if (sdk.current.authenticated) await sdk.current.logout();
          if (method === 'email') sdk.current.login({ loginMethods: ['email'] });
          else await sdk.current.initOAuth({ provider: method });
        } catch {
          onError(loginErrorMessage(null));
        }
      },
      link: (method) => {
        if (method === 'google') sdk.current.linkGoogle();
        else if (method === 'twitter') sdk.current.linkTwitter();
        else sdk.current.linkEmail();
      },
      logout: () => sdk.current.logout(),
      exportKey: async () => {
        if (address.current) await sdk.current.exportWallet({ address: address.current });
      },
      addSecondStep: () => sdk.current.showMfaEnrollmentModal(),
    };
    onActions(actions);
    return () => onActions(null);
  }, [ready, onActions, onError]);

  // Coming back from Google or X, the SDK is ready before the login finishes.
  const oauthRunning =
    oauth.status === 'loading' || (oauth.status === 'initial' && isOAuthReturn());
  useEffect(() => {
    if (!ready || authenticated || oauthRunning) return;
    address.current = null;
    onSignedOut();
  }, [ready, authenticated, oauthRunning, onSignedOut]);

  // First login: create the person's wallet, once.
  const userId = user?.id ?? null;
  const needsWallet = Boolean(ready && authenticated && user && !hasEmbeddedWallet(user));
  const creatingFor = useRef<string | null>(null);
  useEffect(() => {
    if (!needsWallet || !userId || creatingFor.current === userId) return;
    creatingFor.current = userId;
    sdk.current.createWallet().catch(() => {
      creatingFor.current = null;
      onError('Your wallet could not be created. Please try again.');
    });
  }, [needsWallet, userId, onError]);

  // Hand the wallet to the console.
  const embedded: ConnectedWallet | null =
    ready && authenticated && walletsReady ? getEmbeddedConnectedWallet(wallets) : null;
  const latest = useRef(embedded);
  useEffect(() => {
    latest.current = embedded;
  });
  const embeddedAddress = embedded?.address.toLowerCase() ?? null;
  const accounts = useMemo(() => accountsOf(user), [user]);
  const hasSecondStep = (user?.mfaMethods.length ?? 0) > 0;
  const details = useRef({ accounts, hasSecondStep });
  useEffect(() => {
    details.current = { accounts, hasSecondStep };
    // Keep the card current after a login or a second step is added.
    if (embeddedAddress && address.current === embeddedAddress) {
      onReady({ address: embeddedAddress, accounts, hasSecondStep });
    }
  }, [accounts, hasSecondStep, embeddedAddress, onReady]);

  useEffect(() => {
    if (!embeddedAddress) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const current = () => {
          const wallet = latest.current;
          if (!wallet || wallet.address.toLowerCase() !== embeddedAddress) {
            throw new Error('This wallet is signed out. Sign in again.');
          }
          return wallet;
        };
        const read = http(info.rpcUrl)({ chain: buildArcChain(info), retryCount: 2 });
        const provider = createPersonalWalletProvider({
          address: embeddedAddress,
          host: window.location.host,
          read: (args) => read.request(args as never),
          wallet: async (args) =>
            (await current().getEthereumProvider()).request(args as { method: string; params?: any[] }),
          ensureArc: () => current().switchChain(ARC_CHAIN_ID),
          signLogin: async (message) => {
            const { signature } = await sdk.current.signMessage(
              { message },
              { address: current().address, uiOptions: { showWalletUIs: false } },
            );
            return signature;
          },
        });
        await onWallet(provider);
        if (cancelled) return;
        address.current = embeddedAddress;
        onReady({ address: embeddedAddress, ...details.current });
      } catch {
        if (!cancelled) onError('Your wallet could not be opened. Please try again.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [embeddedAddress, info, onWallet, onReady, onError]);

  return null;
}
