import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getGetTreasuryWalletInfoQueryKey,
  useGetTreasuryWalletInfo,
  type TreasuryWalletInfo,
} from '@workspace/api-client-react';
import {
  createPublicClient,
  createWalletClient,
  custom,
  formatUnits,
  getAddress,
  type Hex,
} from 'viem';
import { Check, Copy, KeyRound, Send, ShieldCheck } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { trackEvent } from '@/lib/analytics';
import { ARC_EXPLORER_URL, buildArcChain, getInjectedProvider, usdcAbi } from '@/lib/arc-wallet';
import { checkSend, transferFeeReserve } from '@/lib/personal-wallet';
import type { SocialMethod } from '@/lib/social-login';
import { useSocialLogin, type SocialWallet } from './social-login-context';
import { useWalletContext } from './wallet-context';

const LOGIN_NAMES: Record<SocialMethod, string> = { google: 'Google', twitter: 'X', email: 'Email' };
const LOGIN_ORDER: SocialMethod[] = ['google', 'twitter', 'email'];

const fieldClass =
  'w-full min-w-0 bg-[#0a0a0a] border border-white/[0.08] rounded-[4px] px-4 py-3 text-[13px] font-mono text-white placeholder:text-white/30 focus:outline-none focus:border-primary/50 disabled:opacity-50 transition-colors';
const quietButton =
  'inline-flex items-center justify-center gap-2 px-4 py-2.5 text-[12px] text-white/90 bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.1] rounded-[4px] transition-colors disabled:opacity-50 disabled:pointer-events-none';

/** The wallet behind a Google, email or X login. Hidden for browser wallets. */
export function PersonalWalletCard() {
  const { personal } = useSocialLogin();
  const { wallet } = useWalletContext();
  const { data: info } = useGetTreasuryWalletInfo({
    query: { queryKey: getGetTreasuryWalletInfoQueryKey(), staleTime: Infinity },
  });
  if (!personal || !info || wallet.address !== personal.address) return null;
  return (
    <div className="console-card space-y-8" data-testid="panel-personal-wallet">
      <h3 className="text-[10px] font-mono tracking-[0.1em] text-muted-foreground uppercase">
        YOUR REVO WALLET
      </h3>
      <AddMoney personal={personal} chainName={info.chainName} />
      <SendMoney personal={personal} info={info} />
      <Logins personal={personal} />
    </div>
  );
}

function AddMoney({ personal, chainName }: { personal: SocialWallet; chainName: string }) {
  const [copied, setCopied] = useState(false);
  const { toast } = useToast();
  const address = getAddress(personal.address);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast({ title: 'Copy failed', description: 'Select the address and copy it by hand.', variant: 'destructive' });
    }
  };

  return (
    <section className="space-y-3">
      <h4 className="text-[15px] font-medium text-white">Add money</h4>
      <p className="text-[13px] text-muted-foreground leading-relaxed">
        Send USDC to this address on the {chainName} network. When it arrives, use Deposit above to
        move it into your treasury.
      </p>
      <div className="flex gap-2 items-stretch">
        <code
          className="flex-1 min-w-0 break-all select-all bg-[#0a0a0a] border border-white/[0.08] rounded-[4px] px-4 py-3 text-[12px] font-mono text-white/90 leading-relaxed"
          data-testid="text-personal-address"
        >
          {address}
        </code>
        <button type="button" onClick={() => void copy()} className={quietButton} aria-label="Copy wallet address">
          {copied ? <Check className="w-4 h-4 text-green-400" /> : <Copy className="w-4 h-4" />}
        </button>
      </div>
      <p className="text-[12px] text-yellow-500/90 leading-relaxed">
        Only {chainName}. Money sent on another network does not arrive here.
      </p>
    </section>
  );
}

function SendMoney({ personal, info }: { personal: SocialWallet; info: TreasuryWalletInfo }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [review, setReview] = useState<{ to: Hex; amount: string; units: bigint } | null>(null);
  const [phase, setPhase] = useState<'idle' | 'signing' | 'confirming'>('idle');
  const chain = buildArcChain(info);

  const { data: sendable = null } = useQuery({
    queryKey: ['arc-usdc-balance', personal.address, 'sendable'],
    refetchInterval: 15_000,
    // Kept as text: the query cache cannot hold a bigint.
    queryFn: async () => {
      const provider = getInjectedProvider();
      if (!provider) throw new Error('Wallet provider unavailable');
      const client = createPublicClient({ chain, transport: custom(provider) });
      const [balance, gasPrice] = await Promise.all([
        client.readContract({
          address: info.usdcAddress as Hex,
          abi: usdcAbi,
          functionName: 'balanceOf',
          args: [personal.address as Hex],
        }),
        client.getGasPrice(),
      ]);
      const left = balance - transferFeeReserve(gasPrice);
      return (left > 0n ? left : 0n).toString();
    },
  });
  const sendableUnits = sendable === null ? null : BigInt(sendable);

  const openReview = () => {
    const check = checkSend({
      to,
      amount,
      from: personal.address,
      treasuryAddress: info.treasuryAddress,
      usdcAddress: info.usdcAddress,
      sendable: sendableUnits,
    });
    if (!check.ok) {
      setProblem(check.reason);
      return;
    }
    setProblem(null);
    setReview({ to: getAddress(to.trim()), amount: formatUnits(check.units, 6), units: check.units });
  };

  const send = async () => {
    const provider = getInjectedProvider();
    if (!provider || !review || phase !== 'idle') return;
    trackEvent('custody_action_started', { action: 'wallet_send' });
    let hash: Hex | null = null;
    setPhase('signing');
    try {
      const walletClient = createWalletClient({ chain, transport: custom(provider) });
      hash = await walletClient.writeContract({
        account: personal.address as Hex,
        chain,
        address: info.usdcAddress as Hex,
        abi: usdcAbi,
        functionName: 'transfer',
        args: [review.to, review.units],
      });
      setPhase('confirming');
      const client = createPublicClient({ chain, transport: custom(provider) });
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') {
        toast({
          title: 'Not sent',
          description: 'Arc refused the transfer. Your USDC is still in this wallet.',
          variant: 'destructive',
        });
      } else {
        trackEvent('custody_action_succeeded', { action: 'wallet_send' });
        toast({ title: 'Sent', description: `${review.amount} USDC is on its way out of your wallet.` });
        setTo('');
        setAmount('');
      }
    } catch (error) {
      if (hash) {
        // It left the wallet. Saying "failed" here would invite a second send.
        toast({
          title: 'Sent, not confirmed yet',
          description: `Do not send again. Check ${ARC_EXPLORER_URL}/tx/${hash}`,
        });
        setTo('');
        setAmount('');
      } else {
        toast({
          title: 'Not sent',
          description:
            (error as { shortMessage?: string } | null)?.shortMessage ?? 'The transfer was not signed.',
          variant: 'destructive',
        });
      }
    } finally {
      setPhase('idle');
      setReview(null);
      void queryClient.invalidateQueries({ queryKey: ['arc-usdc-balance', personal.address] });
    }
  };

  return (
    <section className="space-y-3">
      <h4 className="text-[15px] font-medium text-white">Send out</h4>
      <p className="text-[13px] text-muted-foreground leading-relaxed">
        Withdrawals from the treasury arrive in this wallet. From here you can send USDC to an
        exchange or any other wallet.
      </p>
      <input
        value={to}
        onChange={(event) => setTo(event.target.value)}
        placeholder="Send to (0x…)"
        aria-label="Destination address"
        autoComplete="off"
        spellCheck={false}
        className={fieldClass}
        data-testid="input-send-to"
      />
      <div className="flex gap-2">
        <input
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          placeholder={sendableUnits === null ? 'Amount' : `Up to ${formatUnits(sendableUnits, 6)}`}
          aria-label="Amount in USDC"
          inputMode="decimal"
          className={fieldClass}
          data-testid="input-send-amount"
        />
        <button
          type="button"
          onClick={() => sendableUnits !== null && setAmount(formatUnits(sendableUnits, 6))}
          disabled={!sendableUnits}
          className={quietButton}
        >
          Max
        </button>
        <button
          type="button"
          onClick={openReview}
          disabled={!to || !amount}
          className={quietButton}
          data-testid="button-send-review"
        >
          <Send className="w-3.5 h-3.5" /> Review
        </button>
      </div>
      {problem && (
        <p className="text-[13px] text-red-400" role="alert">
          {problem}
        </p>
      )}

      <Dialog open={review !== null} onOpenChange={(open) => !open && phase === 'idle' && setReview(null)}>
        <DialogContent className="text-white">
          <DialogHeader>
            <DialogTitle>Send {review?.amount} USDC?</DialogTitle>
            <DialogDescription className="text-muted-foreground leading-relaxed">
              Check every character of the address. A transfer cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <code className="block break-all bg-black/40 border border-white/10 rounded-[4px] p-3 text-[13px] font-mono">
            {review?.to}
          </code>
          <p className="text-[13px] text-yellow-500/90 leading-relaxed">
            Sending to an exchange? It must accept USDC on the {info.chainName} network. If it does
            not, the money can be lost.
          </p>
          <DialogFooter className="gap-2">
            <button type="button" onClick={() => setReview(null)} disabled={phase !== 'idle'} className={quietButton}>
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void send()}
              disabled={phase !== 'idle'}
              data-testid="button-send-confirm"
              className="px-5 py-2.5 text-[12px] font-bold text-white bg-primary hover:bg-orange-600 rounded-[4px] transition-colors disabled:opacity-50"
            >
              {phase === 'signing' ? 'Confirm in the wallet…' : phase === 'confirming' ? 'Sending…' : 'Send'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function Logins({ personal }: { personal: SocialWallet }) {
  const { link, exportKey, addSecondStep } = useSocialLogin();
  const { toast } = useToast();
  const linked = LOGIN_ORDER.filter((method) => personal.accounts[method]);
  const onlyOne = linked.length < 2;

  const attempt = (action: () => Promise<void>, title: string) => {
    // Closing the window also rejects, so this says only what is certain.
    action().catch(() => toast({ title, description: 'Nothing was changed.' }));
  };

  return (
    <section className="space-y-3">
      <h4 className="text-[15px] font-medium text-white">Login and safety</h4>
      {onlyOne && (
        <p className="text-[13px] text-yellow-500/90 leading-relaxed" data-testid="text-add-backup-login">
          You have one login. If you lose it, you lose this wallet and the treasury it opens. Add a
          second one now.
        </p>
      )}
      <ul className="divide-y divide-white/[0.06] border-y border-white/[0.06]">
        {LOGIN_ORDER.map((method) => (
          <li key={method} className="flex items-center gap-3 py-3 text-[13px]">
            <span className="w-16 shrink-0 text-white">{LOGIN_NAMES[method]}</span>
            <span className="flex-1 min-w-0 truncate text-muted-foreground">
              {personal.accounts[method] ?? 'Not added'}
            </span>
            {!personal.accounts[method] && (
              <button type="button" onClick={() => link(method)} className={quietButton} data-testid={`button-link-${method}`}>
                Add
              </button>
            )}
          </li>
        ))}
        <li className="flex items-center gap-3 py-3 text-[13px]">
          <span className="flex-1 min-w-0">
            <span className="block text-white">2-step verification</span>
            <span className="block text-muted-foreground leading-relaxed">
              {personal.hasSecondStep
                ? 'On. Your wallet asks for it before it signs.'
                : 'Off. Turn it on so a stolen email cannot move your money.'}
            </span>
          </span>
          <button
            type="button"
            onClick={() => attempt(addSecondStep, '2-step verification not changed')}
            className={quietButton}
            data-testid="button-second-step"
          >
            <ShieldCheck className="w-4 h-4" /> {personal.hasSecondStep ? 'Manage' : 'Turn on'}
          </button>
        </li>
        <li className="flex items-center gap-3 py-3 text-[13px]">
          <span className="flex-1 min-w-0">
            <span className="block text-white">Private key</span>
            <span className="block text-muted-foreground leading-relaxed">
              Opens this wallet in any other app. Anyone who has it can take your money; Revo will
              never ask for it.
            </span>
          </span>
          <button type="button" onClick={() => attempt(exportKey, 'Key not shown')} className={quietButton} data-testid="button-export-key">
            <KeyRound className="w-4 h-4" /> Export
          </button>
        </li>
      </ul>
    </section>
  );
}
