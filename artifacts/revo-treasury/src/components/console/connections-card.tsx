import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Copy } from 'lucide-react';
import {
  getListConnectionsQueryKey,
  useDisconnectApp,
  useListConnections,
} from '@workspace/api-client-react';
import { useToast } from '@/hooks/use-toast';
import { apiErrorMessage } from '@/lib/api-error';
import { SITE_ORIGIN } from '@/lib/page-metadata';

const MCP_URL = `${SITE_ORIGIN}/api/mcp`;
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });

/** Claude and ChatGPT: how to connect them, and which ones are connected. */
export function ConnectionsCard() {
  const { data: connections } = useListConnections({
    query: { queryKey: getListConnectionsQueryKey(), refetchInterval: 30_000 },
  });
  const disconnect = useDisconnectApp();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(MCP_URL);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast({ title: 'Copy failed', description: 'Select the address and copy it by hand.', variant: 'destructive' });
    }
  };

  const end = (id: string, app: string) =>
    disconnect.mutate(
      { connectionId: id },
      {
        onSuccess: (rest) => {
          queryClient.setQueryData(getListConnectionsQueryKey(), rest);
          toast({ title: `${app} disconnected`, description: 'It can no longer read this treasury.' });
        },
        onError: (error) => {
          toast({ title: 'Not disconnected', description: apiErrorMessage(error), variant: 'destructive' });
          void queryClient.invalidateQueries({ queryKey: getListConnectionsQueryKey() });
        },
      },
    );

  return (
    <div className="console-card space-y-5" data-testid="panel-connections">
      <h3 className="text-[10px] font-mono tracking-[0.1em] text-muted-foreground uppercase">CLAUDE AND CHATGPT</h3>
      <p className="text-[13px] text-muted-foreground leading-relaxed">
        Ask about your treasury from Claude or ChatGPT. They can read it, write Auto Invest drafts and turn Auto Invest
        off. They cannot move money or turn Auto Invest on.
      </p>
      <div className="space-y-2">
        <p className="text-[13px] text-white/90">In the app, add a custom connector with this address:</p>
        <div className="flex gap-2 items-stretch">
          <code className="flex-1 min-w-0 break-all select-all bg-[#0a0a0a] border border-white/[0.08] rounded-[4px] px-4 py-3 text-[12px] font-mono text-white/90">
            {MCP_URL}
          </code>
          <button
            type="button"
            onClick={() => void copy()}
            aria-label="Copy connector address"
            className="px-4 text-white/90 bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.1] rounded-[4px] transition-colors"
          >
            {copied ? <Check className="w-4 h-4 text-green-400" /> : <Copy className="w-4 h-4" />}
          </button>
        </div>
      </div>
      {connections && connections.length > 0 && (
        <ul className="border-t border-white/[0.08]">
          {connections.map((c) => (
            <li key={c.id} className="flex items-center gap-4 py-3 border-b border-white/[0.04]">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-white/90">{c.app}</p>
                <p className="text-[12px] text-muted-foreground">
                  Connected {day(c.createdAt)}
                  {c.lastUsedAt ? `, last used ${day(c.lastUsedAt)}` : ', not used yet'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => end(c.id, c.app)}
                disabled={disconnect.isPending}
                className="text-[12px] text-red-400 hover:text-red-300 disabled:opacity-50"
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
