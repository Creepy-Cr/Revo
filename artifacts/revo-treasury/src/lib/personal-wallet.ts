import { hexToString, isAddress, isHex, parseUnits, type Hex } from 'viem';
import { ARC_CHAIN_ID, type Eip1193Provider } from './arc-wallet';

const ARC_CHAIN_HEX = `0x${ARC_CHAIN_ID.toString(16)}`;
const AMOUNT_PATTERN = /^\d+(\.\d{1,6})?$/;

/** Calls that need the wallet's key. Everything else is an ordinary read. */
const WALLET_METHODS = new Set([
  'personal_sign',
  'eth_sign',
  'eth_signTypedData',
  'eth_signTypedData_v4',
  'eth_sendTransaction',
  'eth_signTransaction',
]);

/**
 * Revo's own sign-in message for this site. Signing it proves ownership and
 * moves nothing, so it needs no extra confirmation screen. Any other message,
 * a withdrawal included, always gets one.
 */
export function isRevoLoginMessage(message: string, host: string): boolean {
  const lines = message.split('\n');
  return (
    lines[0] === `${host} wants you to sign in with your wallet:` &&
    lines[3] ===
      'Revo Treasury operator login (Arc). This signature proves wallet ownership only; it authorizes no transfers.'
  );
}

/**
 * Presents a Privy wallet as the same kind of provider a browser extension
 * gives, fixed to Arc. Reads go straight to the public Arc endpoint.
 */
export function createPersonalWalletProvider(options: {
  address: string;
  host: string;
  read: Eip1193Provider['request'];
  wallet: Eip1193Provider['request'];
  ensureArc: () => Promise<void>;
  signLogin: (message: string) => Promise<string>;
}): Eip1193Provider {
  const { address, host, read, wallet, ensureArc, signLogin } = options;
  return {
    request: async ({ method, params }) => {
      switch (method) {
        case 'eth_accounts':
        case 'eth_requestAccounts':
          return [address];
        case 'eth_chainId':
          return ARC_CHAIN_HEX;
        case 'wallet_switchEthereumChain': {
          const target = (params as [{ chainId?: string }] | undefined)?.[0]?.chainId;
          if (target?.toLowerCase() !== ARC_CHAIN_HEX) {
            throw new Error('This wallet works on Arc only.');
          }
          await ensureArc();
          return null;
        }
        default:
      }
      if (method === 'personal_sign') {
        const raw = (params as unknown[] | undefined)?.[0];
        const message = isHex(raw) ? hexToString(raw as Hex) : typeof raw === 'string' ? raw : '';
        if (isRevoLoginMessage(message, host)) return signLogin(message);
      }
      if (WALLET_METHODS.has(method)) {
        if (method === 'eth_sendTransaction' || method === 'eth_signTransaction') await ensureArc();
        return wallet({ method, params });
      }
      return read({ method, params });
    },
  };
}

/** Gas a USDC transfer may use, with room to spare, in 6-decimal USDC. */
export function transferFeeReserve(gasPriceWei: bigint): bigint {
  // Arc charges gas in USDC at 18 decimals. Twice the price, 100k gas.
  const wei = gasPriceWei * 2n * 100_000n;
  const micro = wei / 10n ** 12n + 1n;
  const floor = 10_000n; // 0.01 USDC
  return micro > floor ? micro : floor;
}

export type SendCheck = { ok: true; units: bigint } | { ok: false; reason: string };

/** Everything that can be known to be wrong before a transfer is signed. */
export function checkSend(input: {
  to: string;
  amount: string;
  from: string;
  treasuryAddress: string;
  usdcAddress: string;
  sendable: bigint | null;
}): SendCheck {
  const to = input.to.trim();
  const same = (other: string) => to.toLowerCase() === other.toLowerCase();
  if (!isAddress(to)) return { ok: false, reason: 'That is not a valid wallet address.' };
  if (/^0x0{40}$/i.test(to) || same(input.usdcAddress)) {
    return { ok: false, reason: 'Money sent to that address would be lost.' };
  }
  if (same(input.from)) return { ok: false, reason: 'That is this same wallet.' };
  if (same(input.treasuryAddress)) {
    return { ok: false, reason: 'That is your treasury. Use Deposit above so the money is credited.' };
  }
  if (!AMOUNT_PATTERN.test(input.amount)) {
    return { ok: false, reason: 'Enter an amount with up to 6 decimals.' };
  }
  const units = parseUnits(input.amount, 6);
  if (units <= 0n) return { ok: false, reason: 'Enter an amount above zero.' };
  if (input.sendable === null) return { ok: false, reason: 'Your balance could not be read yet.' };
  if (units > input.sendable) {
    return { ok: false, reason: 'Not enough USDC, once the network fee is set aside.' };
  }
  return { ok: true, units };
}
