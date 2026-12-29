import { and, eq, ne } from "drizzle-orm";
import { db, onchainTransfersTable, operatorsTable, treasuriesTable } from "@workspace/db";
import { gasReserveMicroUsdc, toMicroUsdc } from "./arc-chain";
import { readCustodyHoldings } from "./holdings";
import { uncreditedDepositsMicro } from "./uncredited-deposits";

/**
 * Whether anyone besides the owner has been invited into this treasury.
 *
 * Operators are never removed, so this can only go from false to true: an
 * owner cannot make another member's claim disappear by changing it.
 */
async function hasOtherMembers(executor: Executor, treasuryId: string, owner: string): Promise<boolean> {
  const [other] = await executor
    .select({ wallet: operatorsTable.wallet })
    .from(operatorsTable)
    .where(and(eq(operatorsTable.treasuryId, treasuryId), ne(operatorsTable.wallet, owner)))
    .limit(1);
  return other !== undefined;
}

/**
 * How much USDC one wallet may take out of a treasury right now.
 *
 * Two different claims meet in one custody wallet:
 *
 *   - A depositor is owed what it put in and has not taken out. That amount
 *     is fixed; trading results do not change it.
 *   - The treasury's owner is owed everything else: its own deposits plus
 *     whatever trading made, less whatever trading lost.
 *
 * So the owner is limited by what custody really holds after every other
 * depositor's claim is set aside, not by what the owner once deposited.
 * Capping the owner at its deposits left profit in custody with nobody able
 * to withdraw it. The same rule means a loss falls on the owner first.
 *
 * A treasury with a single member has nobody to hold anything back for: a
 * deposit from an address that is not a member is the owner's own, typically
 * sent straight from an exchange, and that address can never sign for it.
 *
 * The balance is read from Arc, never from the ledger: the ledger records
 * deposits and withdrawals and knows nothing about what a swap did.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Tx | typeof db;

/** Generous for one ERC-20 transfer; what is not used stays in custody. */
const WITHDRAWAL_GAS_UNITS = 100_000n;

export interface WithdrawalLimit {
  isOwner: boolean;
  /** Most this wallet can withdraw now, in micro-USDC. */
  limitMicro: bigint;
  /** Deposits minus withdrawals for this wallet, in micro-USDC. */
  netDepositedMicro: bigint;
  /** What other depositors are still owed, in micro-USDC. */
  owedToOthersMicro: bigint;
  /** USDC in custody after gas and withdrawals already on their way. */
  spendableMicro: bigint;
}

/**
 * Net deposits by wallet: confirmed deposits minus confirmed AND pending
 * withdrawals (a pending withdrawal has already been reserved).
 */
export async function netDepositsByWallet(
  executor: Executor,
  treasuryId: string,
): Promise<{ net: Map<string, bigint>; pendingMicro: bigint }> {
  const rows = await executor
    .select({
      wallet: onchainTransfersTable.wallet,
      direction: onchainTransfersTable.direction,
      status: onchainTransfersTable.status,
      amountUsdc: onchainTransfersTable.amountUsdc,
    })
    .from(onchainTransfersTable)
    .where(and(eq(onchainTransfersTable.treasuryId, treasuryId)));
  const net = new Map<string, bigint>();
  let pendingMicro = 0n;
  for (const row of rows) {
    const micro = toMicroUsdc(row.amountUsdc);
    const current = net.get(row.wallet) ?? 0n;
    if (row.direction === "deposit" && row.status === "confirmed") {
      net.set(row.wallet, current + micro);
    } else if (row.direction === "withdrawal" && row.status !== "failed") {
      net.set(row.wallet, current - micro);
      if (row.status === "pending") pendingMicro += micro;
    }
  }
  return { net, pendingMicro };
}

/**
 * Reads the limit. Returns null when Arc cannot be read: an unreadable
 * balance is not a zero balance, and nothing may be reserved against it.
 */
export async function readWithdrawalLimit(
  executor: Executor,
  treasuryId: string,
  wallet: string,
): Promise<WithdrawalLimit | null> {
  const address = wallet.toLowerCase();
  const custody = await readCustodyHoldings(treasuryId);
  const usdc = custody.holdings.find((h) => h.symbol === "USDC");
  if (!custody.ok || !custody.walletAddress || !usdc) return null;
  let gasReserve: bigint;
  try {
    gasReserve = await gasReserveMicroUsdc(WITHDRAWAL_GAS_UNITS);
  } catch {
    return null;
  }

  const [treasury] = await executor
    .select({ ownerWallet: treasuriesTable.ownerWallet })
    .from(treasuriesTable)
    .where(eq(treasuriesTable.id, treasuryId));
  const isOwner = treasury?.ownerWallet.toLowerCase() === address;

  // After the balance, before the ledger: a deposit credited in between is
  // then counted as owed to its sender rather than missed by both.
  const shared = !isOwner || (await hasOtherMembers(executor, treasuryId, address));
  const uncredited = isOwner && shared
    ? await uncreditedDepositsMicro(executor, treasuryId, custody.walletAddress)
    : 0n;
  const { net, pendingMicro } = await netDepositsByWallet(executor, treasuryId);
  let owedToOthersMicro = 0n;
  for (const [other, amount] of net) {
    if (shared && other !== address && amount > 0n) owedToOthersMicro += amount;
  }
  const netDepositedMicro = net.get(address) ?? 0n;

  const available = BigInt(usdc.raw) - gasReserve - pendingMicro;
  const spendableMicro = available > 0n ? available : 0n;
  let claim = netDepositedMicro;
  if (isOwner) {
    const surplus = spendableMicro - owedToOthersMicro - (uncredited ?? 0n);
    // Without knowing what has just arrived, anything above the owner's own
    // deposits might be someone else's, so profit waits.
    claim = uncredited === null && surplus > netDepositedMicro ? netDepositedMicro : surplus;
  }
  const capped = claim < spendableMicro ? claim : spendableMicro;
  return {
    isOwner,
    limitMicro: capped > 0n ? capped : 0n,
    netDepositedMicro,
    owedToOthersMicro,
    spendableMicro,
  };
}
