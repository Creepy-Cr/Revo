import { AlertCircle, Loader2, Mail } from 'lucide-react';
import { FcGoogle } from 'react-icons/fc';
import { FaXTwitter } from 'react-icons/fa6';
import { trackEvent } from '@/lib/analytics';
import type { SocialMethod } from '@/lib/social-login';
import { useSocialLogin } from './social-login-context';

const METHODS: { id: SocialMethod; label: string; icon: React.ReactNode }[] = [
  { id: 'google', label: 'Continue with Google', icon: <FcGoogle className="w-5 h-5" /> },
  { id: 'twitter', label: 'Continue with X', icon: <FaXTwitter className="w-[18px] h-[18px]" /> },
  { id: 'email', label: 'Continue with email', icon: <Mail className="w-[18px] h-[18px]" /> },
];

export function SocialLoginButtons({ disabled }: { disabled: boolean }) {
  const { start, busy, error } = useSocialLogin();

  return (
    <div className="space-y-2.5">
      {METHODS.map(({ id, label, icon }) => (
        <button
          key={id}
          type="button"
          disabled={disabled || busy !== null}
          onClick={() => {
            trackEvent('social_login_selected', { method: id });
            start(id);
          }}
          data-testid={`button-login-${id}`}
          className="w-full h-12 px-4 flex items-center gap-3 border border-white/15 bg-white/[0.04] hover:bg-white/[0.08] hover:border-white/30 text-[15px] font-medium text-white transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
        >
          <span className="w-5 flex justify-center">{icon}</span>
          <span className="flex-1 text-left">{label}</span>
          {busy === id && <Loader2 className="w-4 h-4 animate-spin text-white/60" />}
        </button>
      ))}
      {busy === 'restore' && (
        <p className="flex items-center gap-2 text-[13px] text-muted-foreground" role="status">
          <Loader2 className="w-4 h-4 animate-spin" /> Opening your wallet…
        </p>
      )}
      {error && (
        <p className="flex items-start gap-2 text-[13px] text-red-400 leading-relaxed" role="alert">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /> {error}
        </p>
      )}
      <p className="text-[12px] text-muted-foreground leading-relaxed">
        No crypto wallet needed. We make one for you, run by our login partner Privy, and it opens
        your own private treasury.
      </p>
    </div>
  );
}
