import { useState } from 'react';
import { useExitTreasuryToUsdc } from '@workspace/api-client-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { apiErrorMessage } from '@/lib/api-error';
import { trackEvent } from '@/lib/analytics';

/** Sells every tradable holding into USDC, after the operator confirms. */
export function ExitToUsdc({ disabled, onStarted }: { disabled: boolean; onStarted: () => void }) {
  const [open, setOpen] = useState(false);
  const exit = useExitTreasuryToUsdc();
  const { toast } = useToast();

  const confirm = () => {
    trackEvent('custody_action_started', { action: 'exit' });
    exit.mutate(undefined, {
      onSuccess: () => {
        trackEvent('custody_action_succeeded', { action: 'exit' });
        setOpen(false);
        toast({
          title: 'Exit started',
          description: 'Holdings are being sold into USDC one swap at a time. Follow it under Proposals.',
        });
        onStarted();
      },
      onError: (error) => {
        setOpen(false);
        toast({
          title: 'Exit not started',
          description: apiErrorMessage(error, 'Nothing was sold.'),
          variant: 'destructive',
        });
      },
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        disabled={disabled || exit.isPending}
        data-testid="button-exit-to-usdc"
        className="w-full px-5 py-3 text-[11px] font-mono uppercase tracking-[0.1em] font-bold text-white/90 bg-transparent hover:bg-white/[0.05] border border-white/[0.12] rounded-[4px] transition-colors disabled:opacity-50 disabled:pointer-events-none"
      >
        EXIT TO USDC
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="text-white">
          <DialogHeader>
            <DialogTitle>Sell everything into USDC?</DialogTitle>
            <DialogDescription className="text-muted-foreground leading-relaxed">
              Revo will sell every token it can trade at the current market price, one swap at a
              time. Your active policy is switched off, so nothing is bought back until you approve
              a new one. A sale cannot be undone, and amounts under about $1 stay as they are.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="px-4 py-2.5 text-[11px] font-mono uppercase tracking-[0.1em] text-white/70 hover:text-white border border-white/[0.08] rounded-[4px]"
            >
              Keep holdings
            </button>
            <button
              type="button"
              onClick={confirm}
              disabled={exit.isPending}
              data-testid="button-exit-confirm"
              className="px-4 py-2.5 text-[11px] font-mono uppercase tracking-[0.1em] font-bold text-white bg-primary hover:bg-orange-600 rounded-[4px] disabled:opacity-50"
            >
              {exit.isPending ? 'Starting...' : 'Sell into USDC'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
