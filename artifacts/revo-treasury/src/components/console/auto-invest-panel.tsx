import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getGetAutoInvestQueryKey,
  getGetTreasuryDashboardQueryKey,
  getGetTreasuryModeQueryKey,
  getListTreasuryPoliciesQueryKey,
  getListTreasuryProposalsQueryKey,
  useDraftAutoInvest,
  useGetAutoInvest,
  useStartAutoInvest,
  useStopAutoInvest,
  type AutoInvestAssetRule,
  type AutoInvestStrategy,
} from '@workspace/api-client-react';
import { ExternalLink, Loader2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { apiErrorCode, apiErrorMessage } from '@/lib/api-error';
import { trackEvent } from '@/lib/analytics';
import { useAuthContext } from './auth-context';

const money = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const signed = (n: number, text: string) => `${n > 0 ? '+' : ''}${text}`;
const tone = (n: number) => (n > 0 ? 'text-green-400' : n < 0 ? 'text-red-400' : 'text-white');

const label = 'text-[10px] font-mono uppercase tracking-[0.1em] text-muted-foreground';
const primary =
  'px-5 py-3 text-[11px] font-mono uppercase tracking-[0.1em] font-bold text-white bg-primary hover:bg-orange-600 rounded-[4px] transition-colors disabled:opacity-50 disabled:pointer-events-none';
const secondary =
  'px-5 py-3 text-[11px] font-mono uppercase tracking-[0.1em] font-bold text-white/90 border border-white/[0.12] hover:bg-white/[0.05] rounded-[4px] transition-colors disabled:opacity-50 disabled:pointer-events-none';

function whenItBuys({ entry, symbol }: AutoInvestAssetRule): string {
  if (entry.kind === 'schedule') return `every ${entry.everyHours} hours`;
  return entry.kind === 'dip'
    ? `when ${symbol} falls ${entry.pct}% from its ${entry.windowHours}-hour high`
    : `when ${symbol} rises ${entry.pct}% from its ${entry.windowHours}-hour low`;
}

function Rules({ strategy }: { strategy: AutoInvestStrategy }) {
  const { rules } = strategy;
  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-4">
        {[
          ['Budget', money(rules.budgetUsd)],
          ['Switches off at a loss of', `${rules.maxTotalLossPct}% (${money((rules.budgetUsd * rules.maxTotalLossPct) / 100)})`],
          ['Stops buying for the day at', `${rules.maxDailyLossPct}% down`],
          ['Largest single buy', `${rules.maxTradePct}% of budget`],
          ['Buys per day', `up to ${rules.maxBuysPerDay}`],
        ].map(([name, value]) => (
          <div key={name}>
            <dt className={label}>{name}</dt>
            <dd className="mt-1 text-[14px] text-white tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <ul className="divide-y divide-white/[0.06] border-y border-white/[0.06]">
        {rules.assets.map((a) => (
          <li key={a.symbol} className="py-3 text-[13px] leading-relaxed text-white/80">
            <span className="font-medium text-white">{a.symbol}:</span> buys {money(a.buyUsd)} {whenItBuys(a)}, up to{' '}
            {money(a.maxPositionUsd)} in total. Sells at a {a.stopLossPct}% loss
            {a.takeProfitPct !== null && `, or a ${a.takeProfitPct}% gain`}
            {a.trailingStopPct !== null && `, or after falling ${a.trailingStopPct}% from its high`}.
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AutoInvestPanel() {
  const { data, isLoading, isError } = useGetAutoInvest({
    query: { queryKey: getGetAutoInvestQueryKey(), refetchInterval: 10_000 },
  });
  const draftMutation = useDraftAutoInvest();
  const start = useStartAutoInvest();
  const stop = useStopAutoInvest();
  const queryClient = useQueryClient();
  const { session, signIn, isSigningIn } = useAuthContext();
  const { toast } = useToast();
  const [command, setCommand] = useState('');
  const [question, setQuestion] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'start' | 'stop' | null>(null);

  const refresh = () => {
    for (const queryKey of [
      getGetAutoInvestQueryKey(),
      getGetTreasuryDashboardQueryKey(),
      getGetTreasuryModeQueryKey(),
      getListTreasuryPoliciesQueryKey(),
      getListTreasuryProposalsQueryKey(),
    ]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  };
  const failed = (title: string, error: unknown) =>
    toast({ title, description: apiErrorMessage(error), variant: 'destructive' });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (command.trim().length < 4 || draftMutation.isPending) return;
    setQuestion(null);
    draftMutation.mutate(
      { data: { command } },
      {
        onSuccess: () => {
          trackEvent('auto_invest_drafted');
          setCommand('');
          refresh();
        },
        onError: (error) => {
          if (apiErrorCode(error) === 'needs_detail') setQuestion(apiErrorMessage(error));
          else failed('Rules not written', error);
        },
      },
    );
  };

  const turnOn = async (id: string) => {
    try {
      try {
        await start.mutateAsync({ strategyId: id });
      } catch (error) {
        if (apiErrorCode(error) !== 'stale_session') throw error;
        toast({ title: 'Sign once more', description: 'Turning on automatic trading needs a fresh wallet signature. It sends no transaction.' });
        if (!(await signIn())) return;
        await start.mutateAsync({ strategyId: id });
      }
      trackEvent('auto_invest_started');
      toast({ title: 'Auto Invest is on', description: 'It checks prices every minute.' });
      setConfirm(null);
    } catch (error) {
      setConfirm(null);
      failed('Auto Invest not turned on', error);
    }
    refresh();
  };

  const turnOff = (sell: boolean) =>
    stop.mutate(
      { data: { sell } },
      {
        onSuccess: () => {
          trackEvent('auto_invest_stopped', { sell });
          toast({
            title: sell ? 'Selling, then switching off' : 'Auto Invest is off',
            description: sell ? 'Each position is sold into USDC.' : 'Its tokens stay in your treasury.',
          });
        },
        onError: (error) => failed('Auto Invest not turned off', error),
        onSettled: () => {
          setConfirm(null);
          refresh();
        },
      },
    );

  if (isLoading) return <div className="console-card h-64 animate-shimmer" />;
  if (isError || !data) {
    return (
      <div className="console-card text-[13px] text-muted-foreground" data-testid="auto-invest-error">
        Auto Invest could not be loaded. If it is on, it keeps running. Reload the page to try again.
      </div>
    );
  }

  const { live, draft, last, trades } = data;
  const busy = start.isPending || stop.isPending || isSigningIn;

  return (
    <div className="space-y-6">
      <section className="console-card space-y-6" data-testid="panel-auto-invest">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-xl font-display font-medium text-white">Auto Invest</h2>
          <span
            data-testid="status-auto-invest"
            className={`text-[11px] font-mono uppercase tracking-[0.1em] font-bold ${live ? (live.status === 'active' ? 'text-green-400' : 'text-yellow-500') : 'text-muted-foreground'}`}
          >
            {live ? (live.status === 'active' ? 'On' : 'Selling out') : 'Off'}
          </span>
        </div>

        {live ? (
          <>
            {live.performance && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-6">
                <div>
                  <div className={label}>Value</div>
                  <div className="mt-1 text-2xl font-display text-white tabular-nums">{money(live.performance.valueUsd)}</div>
                </div>
                <div>
                  <div className={label}>Profit</div>
                  <div className={`mt-1 text-2xl font-display tabular-nums ${tone(live.performance.profitUsd)}`}>
                    {signed(live.performance.profitUsd, money(live.performance.profitUsd))}
                  </div>
                </div>
                <div>
                  <div className={label}>Today</div>
                  <div className={`mt-1 text-2xl font-display tabular-nums ${tone(live.performance.todayPct)}`}>
                    {signed(live.performance.todayPct, `${live.performance.todayPct}%`)}
                  </div>
                </div>
                <div>
                  <div className={label}>Not invested</div>
                  <div className="mt-1 text-2xl font-display text-white tabular-nums">{money(live.performance.cashUsd)}</div>
                </div>
              </div>
            )}
            <p className="text-[13px] leading-relaxed text-white/80" aria-live="polite" data-testid="text-auto-invest-note">{live.note}</p>
            {live.positions.length > 0 && (
              <ul className="divide-y divide-white/[0.06] border-y border-white/[0.06]">
                {live.positions.map((p) => (
                  <li key={p.symbol} className="flex justify-between gap-4 py-3 text-[13px] tabular-nums">
                    <span className="text-white">{p.units.toLocaleString('en-US', { maximumFractionDigits: 8 })} {p.symbol}</span>
                    <span className="text-muted-foreground">bought for {money(p.costUsd)}</span>
                  </li>
                ))}
              </ul>
            )}
            <div>
              <h3 className="text-[15px] font-medium text-white">{live.name}</h3>
              <p className="mt-1 mb-5 text-[13px] text-muted-foreground leading-relaxed">{live.summary}</p>
              <Rules strategy={live} />
            </div>
            {live.status === 'active' && (
              <button type="button" className={secondary} disabled={busy} onClick={() => setConfirm('stop')} data-testid="button-auto-invest-stop">
                Turn off
              </button>
            )}
          </>
        ) : (
          <>
            {last && !draft && (
              <p className="text-[13px] text-white/80 leading-relaxed">
                "{last.name}" ended{last.performance && <> with <span className={tone(last.performance.profitUsd)}>{signed(last.performance.profitUsd, money(last.performance.profitUsd))}</span></>}. {last.stopReason}
              </p>
            )}
            <form onSubmit={submit} className="space-y-3">
              <label htmlFor="auto-invest-command" className="block text-[13px] text-white/80 leading-relaxed">
                Say how much it may use, what to buy and when, and how much you can lose. Any language works.
              </label>
              <textarea
                id="auto-invest-command"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                maxLength={600}
                rows={4}
                disabled={!session || draftMutation.isPending}
                placeholder="Invest 500 USDC. Buy 50 of BTC when it falls 5%, sell at 10% profit, never lose more than 8%."
                className="w-full bg-[#0a0a0a] border border-white/[0.08] rounded-[4px] px-4 py-3 text-[16px] md:text-[14px] leading-relaxed text-white placeholder:text-white/30 focus:outline-none focus:border-primary/50 disabled:opacity-50"
              />
              {question && (
                <p role="alert" className="text-[13px] text-yellow-500 leading-relaxed" data-testid="text-auto-invest-question">
                  {question} Add the answer to your instruction and send it again.
                </p>
              )}
              <button type="submit" className={draft ? secondary : primary} disabled={!session || command.trim().length < 4 || draftMutation.isPending} data-testid="button-auto-invest-draft">
                {draftMutation.isPending ? <span className="flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Writing rules</span> : 'Write the rules'}
              </button>
            </form>
          </>
        )}
      </section>

      {!live && draft && (
        <section className="console-card space-y-6" data-testid="panel-auto-invest-draft">
          <div>
            <h3 className="text-lg font-display font-medium text-white">{draft.name}</h3>
            <p className="mt-1 text-[13px] text-muted-foreground leading-relaxed">{draft.summary}</p>
          </div>
          <Rules strategy={draft} />
          {draft.adjustments.length > 0 && (
            <div>
              <h4 className="text-[13px] font-medium text-white">What Revo filled in or changed</h4>
              <ul className="mt-2 list-disc pl-5 space-y-1 text-[13px] text-muted-foreground leading-relaxed">
                {draft.adjustments.map((a) => <li key={a}>{a}</li>)}
              </ul>
            </div>
          )}
          <button type="button" className={primary} disabled={!session || busy} onClick={() => setConfirm('start')} data-testid="button-auto-invest-start">
            Turn on Auto Invest
          </button>
        </section>
      )}

      {trades.length > 0 && (
        <section className="console-card">
          <h3 className="text-[15px] font-medium text-white mb-2">Trades</h3>
          <ul className="divide-y divide-white/[0.06]">
            {trades.map((t) => (
              <li key={t.id} className="py-3 flex justify-between gap-4 text-[13px] leading-relaxed">
                <div className="min-w-0">
                  <div className="text-white">{t.action}</div>
                  <div className="text-muted-foreground">{t.reason}</div>
                </div>
                <div className="shrink-0 text-right">
                  <div className={t.status === 'done' ? 'text-green-400' : t.status === 'refused' ? 'text-red-400' : 'text-yellow-500'}>
                    {t.status === 'done' ? 'Done' : t.status === 'refused' ? 'Not made' : 'Settling'}
                  </div>
                  {t.explorerTxUrl && (
                    <a href={t.explorerTxUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-muted-foreground hover:text-white">
                      View <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Dialog open={confirm === 'start' && !!draft} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent className="text-white">
          <DialogHeader>
            <DialogTitle>Trade {draft && money(draft.rules.budgetUsd)} automatically?</DialogTitle>
            <DialogDescription className="text-muted-foreground leading-relaxed">
              Revo will buy and sell with real funds on Arc mainnet without asking you each time.
              Profit is not guaranteed. It aims to stop at a {draft?.rules.maxTotalLossPct}% loss, but a
              fast fall, a refused sale or an outage can make the loss larger. This switches the
              treasury to Autonomous mode and replaces your active policy.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <button type="button" className={secondary} onClick={() => setConfirm(null)}>Not now</button>
            <button type="button" className={primary} disabled={busy} onClick={() => draft && void turnOn(draft.id)} data-testid="button-auto-invest-confirm">
              {busy ? 'Turning on' : 'Turn on with real funds'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirm === 'stop'} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent className="text-white">
          <DialogHeader>
            <DialogTitle>Turn Auto Invest off?</DialogTitle>
            <DialogDescription className="text-muted-foreground leading-relaxed">
              Sell its tokens into USDC first, or stop now and keep them. Tokens you keep have no
              stop-loss any more.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <button type="button" className={secondary} disabled={busy} onClick={() => turnOff(false)} data-testid="button-stop-keep">Stop and keep tokens</button>
            <button type="button" className={primary} disabled={busy} onClick={() => turnOff(true)} data-testid="button-stop-sell">Sell, then stop</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
