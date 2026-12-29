import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { Hex } from "viem";
import {
  auditEventsTable,
  db,
  onchainTransfersTable,
  treasuriesTable,
  treasuryProposalsTable,
} from "@workspace/db";
import { raiseAlert } from "../alerts";
import {
  gasCostMicroUsdc,
  getConfirmedReceipt,
  getTransferRecoveryStatus,
  netTransferByReceipt,
  toMicroUsdc,
} from "../arc-chain";
import { ARC_TOKENS } from "../arc-tokens";
import { REBALANCE_SIGNED_AUDIT_ACTION } from "../custody-policy";
import { readCustodyHoldings } from "../holdings";
import { logger } from "../logger";
import { setEmergencyPause } from "../security-controls";
import { loadState } from "../state";
import { fromBaseUnits } from "../tower";
import { assertWorkerLease, getCheckpoint, setCheckpoint, type WorkerJob } from "./index";

/**
 * Ledger reconciler: are the tokens Revo can account for still in custody?
 *
 * The question is asked in TOKEN UNITS, never in USD. The deposit ledger only
 * records USDC in and out, so comparing its value with the wallet's market
 * value reports every price fall in EURC, cirBTC or WETH as missing money and
 * pauses a healthy treasury. A price cannot remove a token from a wallet, so
 * no price is read here at all.
 *
 *   expected USDC   = deposits - withdrawals + swap transfers - swap gas
 *   expected others = swap transfers
 *
 * Swap transfers come from the receipts of the swaps Revo itself signed. A
 * token that left custody any other way is in none of those records, and that
 * is exactly what a shortfall means.
 *
 * Anything that cannot be established (an unreadable node, a swap still in
 * flight, books that moved while they were read) leaves this pass idle. "Not
 * known" is neither a shortfall nor a clean bill of health.
 */

const JOB_NAME = "ledger-reconciler";
const SYSTEM_ACTOR = "system";

/** Flat USDC allowance for costs the ledger does not itemise. */
const BASE_TOLERANCE_MICRO = 1_000_000n;
/**
 * Extra USDC allowance per transaction custody has sent. Withdrawal and
 * approval gas is paid from the USDC balance but not stored per transaction.
 * Normal cost is well under one cent.
 */
const GAS_ALLOWANCE_MICRO = 20_000n;
/** A swap needs at most two approvals before it. */
const MAX_TX_PER_SWAP = 3n;
/**
 * A shortfall is read again before it pauses anything: RPC providers can sit
 * a block or two apart, and a lagging one can serve a balance from before a
 * transfer another has already confirmed.
 */
const RECHECK_DELAY_MS = 5_000;

type UnitsBySymbol = Record<string, bigint>;

interface LedgerCheckpoint {
  discrepancy: string | null;
  checkedAt: string;
  /**
   * Discrepancies already acted on, in base units by symbol. An operator who
   * reviews a shortfall and lifts the pause is not paused again for the same
   * one, only if it grows.
   */
  reported?: { kind: "shortfall" | "surplus"; units: Record<string, string> } | null;
  /** Net base units per symbol for each resolved swap; receipts never change. */
  swaps?: Record<string, Record<string, string>>;
}

interface Books {
  usdcMicro: bigint;
  pendingWithdrawalMicro: bigint;
  withdrawalCount: number;
  /** Every swap hash Revo ever signed, and whether its proposal reads as confirmed. */
  swaps: Map<string, { confirmed: boolean }>;
}

type Evaluation =
  | { kind: "idle"; reason: string }
  | { kind: "ok" }
  | { kind: "shortfall" | "surplus"; units: UnitsBySymbol; tolerance: UnitsBySymbol; detail: string };

async function readBooks(treasuryId: string, signal: AbortSignal): Promise<Books> {
  const state = await loadState(treasuryId, signal);
  const [withdrawals, proposals, signed] = await Promise.all([
    db
      .select({
        status: onchainTransfersTable.status,
        amount: onchainTransfersTable.amountUsdc,
        txHash: onchainTransfersTable.txHash,
      })
      .from(onchainTransfersTable)
      .where(
        and(
          eq(onchainTransfersTable.treasuryId, treasuryId),
          eq(onchainTransfersTable.direction, "withdrawal"),
        ),
      ),
    db
      .select({ hash: treasuryProposalsTable.executionTxHash, status: treasuryProposalsTable.status })
      .from(treasuryProposalsTable)
      .where(
        and(
          eq(treasuryProposalsTable.treasuryId, treasuryId),
          isNotNull(treasuryProposalsTable.executionTxHash),
        ),
      ),
    // A retried proposal overwrites its previous hash, so the append-only
    // audit chain is the record of every swap that was ever signed.
    db
      .select({ hash: sql<string | null>`${auditEventsTable.detail}->>'txHash'` })
      .from(auditEventsTable)
      .where(
        and(
          eq(auditEventsTable.treasuryId, treasuryId),
          eq(auditEventsTable.action, REBALANCE_SIGNED_AUDIT_ACTION),
          ne(auditEventsTable.result, "refused"),
        ),
      ),
  ]);

  const swaps: Books["swaps"] = new Map();
  for (const { hash } of signed) {
    if (hash) swaps.set(hash.toLowerCase(), { confirmed: false });
  }
  for (const { hash, status } of proposals) {
    if (hash) {
      swaps.set(hash.toLowerCase(), { confirmed: status === "executed" || status === "settled" });
    }
  }
  return {
    usdcMicro: toMicroUsdc(state.usdcUnits),
    pendingWithdrawalMicro: withdrawals
      .filter((w) => w.status === "pending")
      .reduce((sum, w) => sum + toMicroUsdc(w.amount), 0n),
    withdrawalCount: withdrawals.filter((w) => w.txHash !== null).length,
    swaps,
  };
}

function sameBooks(a: Books, b: Books): boolean {
  return (
    a.usdcMicro === b.usdcMicro &&
    a.pendingWithdrawalMicro === b.pendingWithdrawalMicro &&
    a.withdrawalCount === b.withdrawalCount &&
    a.swaps.size === b.swaps.size &&
    [...a.swaps.keys()].every((hash) => b.swaps.has(hash))
  );
}

/**
 * What one signed swap did to the custody wallet, or null while that cannot
 * be established. A swap that reverted, or that was signed and never reached
 * the chain, moved nothing.
 */
async function swapMovement(
  hash: string,
  confirmed: boolean,
  wallet: string,
): Promise<{ units: Record<string, string>; final: boolean } | null> {
  const status = await getTransferRecoveryStatus(hash as Hex);
  if (status === "reverted") return { units: {}, final: true };
  // "missing" beside a proposal that confirmed is a node that has lost the
  // receipt, not a swap that did not happen. Not final either way: a missing
  // transaction could still surface.
  if (status === "missing") return confirmed ? null : { units: {}, final: false };
  if (status !== "success") return null;

  const receipt = await getConfirmedReceipt(hash as Hex);
  if (!receipt) return null;
  const units: Record<string, string> = {};
  for (const token of Object.values(ARC_TOKENS)) {
    const net = netTransferByReceipt(receipt, token.address, wallet);
    if (net === null) return null;
    if (net !== 0n) units[token.symbol] = net.toString();
  }
  const gas = gasCostMicroUsdc(receipt) ?? 0n;
  units.USDC = (BigInt(units.USDC ?? "0") - gas).toString();
  return { units, final: true };
}

function describe(units: UnitsBySymbol): string {
  return Object.entries(units)
    .map(([symbol, raw]) => `${fromBaseUnits(raw, ARC_TOKENS[symbol]!.decimals)} ${symbol}`)
    .join(", ");
}

async function evaluate(
  treasuryId: string,
  swapCache: Record<string, Record<string, string>>,
  signal: AbortSignal,
): Promise<Evaluation> {
  const wallet = await readCustodyHoldings(treasuryId, signal);
  if (!wallet.ok || !wallet.walletAddress) {
    return { kind: "idle", reason: `Arc could not be read (${wallet.error ?? "no wallet"})` };
  }

  // Order matters. Every swap in the books is resolved BEFORE the balances
  // are read, and the books are read again after: anything that moved in
  // between makes the comparison meaningless, so the pass is abandoned.
  const before = await readBooks(treasuryId, signal);
  const expected: UnitsBySymbol = { USDC: before.usdcMicro };
  for (const [hash, { confirmed }] of before.swaps) {
    signal.throwIfAborted();
    let units = swapCache[hash];
    if (!units) {
      const movement = await swapMovement(hash, confirmed, wallet.walletAddress);
      if (!movement) return { kind: "idle", reason: `swap ${hash} is not resolved on Arc yet` };
      units = movement.units;
      if (movement.final) swapCache[hash] = units;
    }
    for (const [symbol, raw] of Object.entries(units)) {
      expected[symbol] = (expected[symbol] ?? 0n) + BigInt(raw);
    }
  }

  const custody = await readCustodyHoldings(treasuryId, signal);
  if (!custody.ok) {
    return { kind: "idle", reason: `Arc could not be read (${custody.error ?? "RPC unreachable"})` };
  }
  if (!sameBooks(before, await readBooks(treasuryId, signal))) {
    return { kind: "idle", reason: "the books changed while they were being read" };
  }

  const usdcTolerance =
    BASE_TOLERANCE_MICRO +
    GAS_ALLOWANCE_MICRO *
      (BigInt(before.swaps.size) * MAX_TX_PER_SWAP + BigInt(before.withdrawalCount));
  const shortfall: UnitsBySymbol = {};
  const surplus: UnitsBySymbol = {};
  const tolerance: UnitsBySymbol = {};
  for (const holding of custody.holdings) {
    const { symbol } = holding;
    const want = expected[symbol] ?? 0n;
    const difference = BigInt(holding.raw) - want;
    // Only USDC pays gas. Every other token moves by exact transfers.
    tolerance[symbol] = symbol === "USDC" ? usdcTolerance : 0n;
    // A pending withdrawal has left the ledger but may not have left custody.
    const inTransit = symbol === "USDC" ? before.pendingWithdrawalMicro : 0n;
    if (difference < -tolerance[symbol]) shortfall[symbol] = -difference;
    else if (difference > tolerance[symbol] + inTransit) surplus[symbol] = difference;
  }

  const accounts = (found: UnitsBySymbol) =>
    Object.keys(found)
      .map((symbol) => {
        const token = ARC_TOKENS[symbol]!;
        const held = custody.holdings.find((h) => h.symbol === symbol)!;
        const want = expected[symbol] ?? 0n;
        const wanted = `${want < 0n ? "-" : ""}${fromBaseUnits(want < 0n ? -want : want, token.decimals)}`;
        return `${symbol}: expected ${wanted}, on-chain ${fromBaseUnits(BigInt(held.raw), token.decimals)}`;
      })
      .join("; ");
  if (Object.keys(shortfall).length > 0) {
    return { kind: "shortfall", units: shortfall, tolerance, detail: accounts(shortfall) };
  }
  if (Object.keys(surplus).length > 0) {
    return { kind: "surplus", units: surplus, tolerance, detail: accounts(surplus) };
  }
  return { kind: "ok" };
}

/** True when this discrepancy is new, or has grown past what was already reported. */
function isNews(
  found: Extract<Evaluation, { kind: "shortfall" | "surplus" }>,
  reported: LedgerCheckpoint["reported"],
): boolean {
  if (!reported || reported.kind !== found.kind) return true;
  return Object.entries(found.units).some(([symbol, units]) => {
    const known = reported.units[symbol];
    return known === undefined || units > BigInt(known) + (found.tolerance[symbol] ?? 0n);
  });
}

export async function processTreasury(
  treasuryId: string,
  signal: AbortSignal,
  recheckDelayMs = RECHECK_DELAY_MS,
): Promise<string | void> {
  const checkpoint = await getCheckpoint<LedgerCheckpoint>(JOB_NAME, treasuryId);
  const swaps = { ...(checkpoint?.swaps ?? {}) };

  let result = await evaluate(treasuryId, swaps, signal);
  if (result.kind === "shortfall" && isNews(result, checkpoint?.reported)) {
    await new Promise((resolve) => setTimeout(resolve, recheckDelayMs));
    signal.throwIfAborted();
    result = await evaluate(treasuryId, swaps, signal);
  }

  if (result.kind === "idle") {
    logger.warn({ treasuryId, reason: result.reason }, "Ledger reconciliation idle");
    return `Reconciliation idle: ${result.reason}`;
  }

  const checkedAt = new Date().toISOString();
  if (result.kind === "ok") {
    await setCheckpoint(
      JOB_NAME,
      treasuryId,
      { discrepancy: null, checkedAt, reported: null, swaps } satisfies LedgerCheckpoint,
      signal,
    );
    return "Ledger and custody balances reconcile";
  }

  const { kind, units, detail } = result;
  const amounts = describe(units);
  const news = isNews(result, checkpoint?.reported);
  const reason =
    kind === "shortfall"
      ? `Ledger reconciliation found ${amounts} missing from custody (${detail}).`
      : `Custody holds ${amounts} more than the ledger accounts for (${detail}). This may be an untracked deposit.`;
  const data = {
    difference: Object.fromEntries(Object.entries(units).map(([s, u]) => [s, u.toString()])),
  };

  if (news && kind === "shortfall") {
    assertWorkerLease(signal);
    await setEmergencyPause({
      treasuryId,
      active: true,
      reason,
      actorWallet: SYSTEM_ACTOR,
      actorRole: SYSTEM_ACTOR,
    });
  }
  if (news) {
    assertWorkerLease(signal);
    await raiseAlert({
      treasuryId,
      severity: kind === "shortfall" ? "critical" : "warning",
      kind: "ledger.chain-mismatch",
      title:
        kind === "shortfall" ? "Tokens are missing from custody" : "Custody balance is above the ledger",
      detail: reason,
      data,
    });
  }
  await setCheckpoint(
    JOB_NAME,
    treasuryId,
    {
      discrepancy: `${kind}: ${amounts}`,
      checkedAt,
      reported: news ? { kind, units: data.difference } : checkpoint!.reported,
      swaps,
    } satisfies LedgerCheckpoint,
    signal,
  );
  return reason;
}

async function runLedgerReconciler(signal: AbortSignal): Promise<string | void> {
  const treasuries = await db.select({ id: treasuriesTable.id }).from(treasuriesTable);
  const summaries: string[] = [];
  for (const treasury of treasuries) {
    assertWorkerLease(signal);
    try {
      const summary = await processTreasury(treasury.id, signal);
      if (summary) summaries.push(`${treasury.id}: ${summary}`);
    } catch (error) {
      logger.warn({ treasuryId: treasury.id, err: error }, "Ledger reconciliation failed");
    }
  }
  return summaries.length ? summaries.join("; ") : undefined;
}

export const ledgerReconcilerJob: WorkerJob = {
  name: JOB_NAME,
  intervalMs: 5 * 60_000,
  run: runLedgerReconciler,
};
