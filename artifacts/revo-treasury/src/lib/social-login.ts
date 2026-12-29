/**
 * Google, email and X sign-in runs on Privy, which gives each person an
 * embedded wallet. That wallet then signs Revo's ordinary login nonce, so the
 * server needs no second identity system: one wallet, one treasury.
 *
 * The app ID is public. Without it the buttons are hidden and Revo works with
 * browser wallets only.
 */
export const PRIVY_APP_ID: string = (import.meta.env.VITE_PRIVY_APP_ID ?? '').trim();

export type SocialMethod = 'google' | 'twitter' | 'email';

const PREFERRED_KEY = 'revo.personal-wallet';
const OAUTH_PARAMS = ['privy_oauth_code', 'privy_oauth_state'];

/** The browser has just come back from Google or X. */
export function isOAuthReturn(): boolean {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  return OAUTH_PARAMS.some((name) => params.has(name));
}

function readPreferred(): boolean {
  if (typeof window === 'undefined' || !PRIVY_APP_ID) return false;
  if (isOAuthReturn()) return true;
  try {
    return window.localStorage.getItem(PREFERRED_KEY) === '1';
  } catch {
    return false;
  }
}

let preferred = readPreferred();

/**
 * True while this browser is using a personal (Privy) wallet. A browser
 * extension must not step in as the active wallet while that one loads: money
 * would then move from, or to, an address the person did not choose.
 */
export function personalWalletPreferred(): boolean {
  return preferred;
}

export function setPersonalWalletPreferred(value: boolean): void {
  preferred = value;
  try {
    if (value) window.localStorage.setItem(PREFERRED_KEY, '1');
    else window.localStorage.removeItem(PREFERRED_KEY);
  } catch {
    // Storage can be blocked. The choice then lasts until the page reloads.
  }
}
