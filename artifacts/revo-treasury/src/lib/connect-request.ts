import type { ConnectionDecision } from '@workspace/api-client-react';

/** Same list as the server, which has the final say. */
const APP_NAMES: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT' };
const STORAGE_KEY = 'revo.connect-request';

export type ConnectRequest = Omit<ConnectionDecision, 'approve'>;

export const connectAppName = (request: ConnectRequest): string | null =>
  Object.hasOwn(APP_NAMES, request.clientId) ? APP_NAMES[request.clientId]! : null;

/**
 * What an assistant asked for in its link. Signing in can leave this page and
 * come back, so the request is kept for this tab until it is answered.
 */
export function takeConnectRequest(): ConnectRequest | null {
  const query = new URLSearchParams(window.location.search);
  const value = (name: string) => query.get(name) ?? undefined;
  if (query.has('client_id')) {
    const request: ConnectRequest = {
      clientId: value('client_id') ?? '',
      redirectUri: value('redirect_uri') ?? '',
      codeChallenge: value('code_challenge') ?? '',
      codeChallengeMethod: value('code_challenge_method') ?? '',
      state: value('state'),
      resource: value('resource'),
    };
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(request));
      window.history.replaceState(null, '', window.location.pathname);
    } catch {
      // Storage can be blocked. The link itself then still holds the request.
    }
    return request;
  }
  try {
    const saved = window.sessionStorage.getItem(STORAGE_KEY);
    return saved ? (JSON.parse(saved) as ConnectRequest) : null;
  } catch {
    return null;
  }
}

export function clearConnectRequest(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing was stored.
  }
}
