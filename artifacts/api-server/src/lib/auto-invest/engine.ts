import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Hex } from "viem";
import {
  autoInvestStrategiesTable as strategies,
  db,
  policiesTable,
  priceSamplesTable,
  treasuryProposalsTable as proposals,
  treasurySettingsTable,
  type AutoInvestState,
  type AutoInvestStrategy,
  type TreasuryProposal,
} from "@workspace/db";
import { raiseAlert } from "../alerts";
import { gasCostMicroUsdc, getConfirmedReceipt, netTransferByReceipt } from "../arc-chain";
import { ARC_TOKENS, priceIdOf, tradableRiskTokens } from "../arc-tokens";
import { auditSafe } from "../audit";
import { isCurrentReference } from "../custody-policy";
import { readCustodyHoldings } from "../holdings";
import { logger } from "../logger";
import { getMarketQuote, referenceEntryFor, type MarketQuote } from "../market";
import { getMode } from "../operating-mode";
import { startProposalSettlement } from "../rebalance-settlement";
import { getSecurityControls, treasuryTransitionLock } from "../security-controls";
import { logActivity } from "../state";
import {
  applyFill,
  decide,
  markToMarket,
  openingState,
  sellable,
  type Decision,
  type Market,
  type PricePoint,
} from "./decide";
import { MIN_LIQUID_PCT } from "./rules";

/**
 * Runs live strategies: turns a decision into a real trade on Arc and keeps
 * the strategy's own books from what the chain says happened.
 *
 * Trades go through the proposal and settlement path every other swap takes,
 * so price, slippage, depth, issuer, USD and pause checks all still apply and
 * a crash mid-trade is recovered the same way. This module never signs.
 *
 * One trade at a time per treasury. Books move only on a confirmed receipt.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const LIVE = ["active", "stopping"];
const OPEN = ["pending", "simulation-ready", "approved", "settled"];

const SAMPLE_MS = 5 * 60_000;
const SAMPLE_KEEP_MS = 8 * 24 * 3_600_000;
const BUY_RETRY_MS = 60 * 60_000;
const SELL_RETRY_MS = 3 * 60_000;
const BLIND_ALERT_MS = 15 * 60_000;

export async function liveStrategy(
  treasuryId: string,
  executor: Tx | typeof db = db,
): Promise<AutoInvestStrategy | null> {
  const [row] = await executor
    .select()
    .from(strategies)
    .where(and(eq(strategies.treasuryId, treasuryId), inArray(strategies.status, LIVE)));
  return row ?? null;
}

/** Records one observed price per token per 5 minutes. */
export async function samplePrices(quote: MarketQuote | null, now = Date.now()): Promise<void> {
  const time = new Date(Math.floor(now / SAMPLE_MS) * SAMPLE_MS);
  const rows = Object.entries(currentPrices(quote)).map(([symbol, usd]) => ({ symbol, time, usd }));
  if (rows.length === 0) return;
  await db.insert(priceSamplesTable).values(rows).onConflictDoNothing();
  await db.delete(priceSamplesTable).where(lt(priceSamplesTable.time, new Date(now - SAMPLE_KEEP_MS)));
}

function currentPrices(quote: MarketQuote | null): Record<string, number> {
  const prices: Record<string, number> = {};
  for (const token of tradableRiskTokens()) {
    const entry = referenceEntryFor(priceIdOf(token.price), quote);
    if (entry && isCurrentReference(entry)) prices[token.symbol] = entry.usd;
  }
  return prices;
}

/** Everything the decision needs to see, or null when the treasury cannot be read or fully valued. */
async function readMarket(treasuryId: string, now: number): Promise<{ market: Market; quote: MarketQuote } | null> {
  const [quote, custody] = await Promise.all([getMarketQuote(), readCustodyHoldings(treasuryId)]);
  if (!quote || !custody.ok) return null;
  const usdcEntry = referenceEntryFor(priceIdOf(ARC_TOKENS.USDC!.price), quote);
  if (!usdcEntry || !isCurrentReference(usdcEntry)) return null;
  const heldUsd: Record<string, number> = {};
  let totalUsd = 0;
  for (const holding of custody.holdings) {
    if (holding.units <= 0) continue;
    const entry = referenceEntryFor(holding.priceId, quote);
    // A token that cannot be priced is worth something, not nothing. Counting
    // it as nothing makes the treasury look smaller, which only tightens the
    // share limits, so buying stays safe and selling is never blocked by it.
    const value = entry ? holding.units * entry.usd : 0;
    heldUsd[holding.symbol] = value;
    totalUsd += value;
  }
  const rows = await db
    .select()
    .from(priceSamplesTable)
    .where(gte(priceSamplesTable.time, new Date(now - SAMPLE_KEEP_MS)))
    .orderBy(asc(priceSamplesTable.time));
  const history: Record<string, PricePoint[]> = {};
  for (const row of rows) (history[row.symbol] ??= []).push({ time: row.time.getTime(), usd: row.usd });
  return {
    quote,
    market: {
      now,
      prices: currentPrices(quote),
      history,
      book: { totalUsd, usdcUsd: heldUsd.USDC ?? 0, heldUsd },
    },
  };
}

/**
 * Brings the books up to date with every trade that has finished since the
 * last look. Null means a confirmed trade's receipt could not be read, and
 * nothing may be decided on books known to be behind.
 */
async function applyFinishedTrades(
  strategy: AutoInvestStrategy,
  walletAddress: string,
  now: number,
): Promise<{ state: AutoInvestState; applied: TreasuryProposal[]; refusedSale: TreasuryProposal | null } | null> {
  const rows = await db
    .select()
    .from(proposals)
    .where(
      and(
        eq(proposals.treasuryId, strategy.treasuryId),
        sql`${proposals.order}->>'strategyId' = ${strategy.id}`,
        sql`${proposals.order}->>'applied' is null`,
        inArray(proposals.status, ["executed", "rejected"]),
      ),
    )
    .orderBy(asc(proposals.createdAt));
  let state = strategy.state!;
  let refusedSale: TreasuryProposal | null = null;
  for (const row of rows) {
    const order = row.order!;
    if (row.status === "executed" && row.executionTxHash) {
      const receipt = await getConfirmedReceipt(row.executionTxHash as Hex);
      if (!receipt) return null;
      const token = netTransferByReceipt(receipt, ARC_TOKENS[order.symbol]!.address, walletAddress);
      const usdc = netTransferByReceipt(receipt, ARC_TOKENS.USDC!.address, walletAddress);
      if (token === null || usdc === null || token === 0n || usdc === 0n) return null;
      const gas = gasCostMicroUsdc(receipt) ?? 0n;
      const net = usdc - gas;
      state = applyFill(strategy.rules, state, {
        order,
        raw: token < 0n ? -token : token,
        usdc: Math.abs(Number(net)) / 1e6,
        now: (row.decidedAt ?? row.createdAt).getTime(),
      });
    } else {
      // Nothing moved. Wait before trying the same thing again.
      state = structuredClone(state);
      if (order.side === "buy") state.buyAfter[order.symbol] = now + BUY_RETRY_MS;
      else {
        state.sellAfter[order.symbol] = now + SELL_RETRY_MS;
        refusedSale = row;
      }
    }
  }
  return { state, applied: rows, refusedSale };
}

/** Writes only if nobody else changed the strategy since it was read. */
async function save(
  tx: Tx,
  strategy: AutoInvestStrategy,
  values: Partial<typeof strategies.$inferInsert>,
  applied: TreasuryProposal[],
): Promise<boolean> {
  const [updated] = await tx
    .update(strategies)
    .set({ ...values, revision: strategy.revision + 1 })
    .where(
      and(
        eq(strategies.id, strategy.id),
        eq(strategies.revision, strategy.revision),
        eq(strategies.status, strategy.status),
      ),
    )
    .returning({ id: strategies.id });
  if (!updated) return false;
  for (const row of applied) {
    await tx
      .update(proposals)
      .set({ order: { ...row.order!, applied: true } })
      .where(eq(proposals.id, row.id));
  }
  return true;
}

/** One look at one treasury's live strategy. */
export async function runStrategy(treasuryId: string, now = Date.now()): Promise<string | void> {
  const strategy = await liveStrategy(treasuryId);
  if (!strategy?.state) return;
  const note = async (text: string) => {
    if (strategy.state!.note === text) return;
    await db.transaction((tx) => save(tx, strategy, { state: { ...strategy.state!, note: text } }, []));
  };

  const [open] = await db
    .select({ id: proposals.id })
    .from(proposals)
    .where(and(eq(proposals.treasuryId, treasuryId), inArray(proposals.status, OPEN)))
    .limit(1);
  if (open) return note("A trade is settling on Arc.");

  const custody = await readCustodyHoldings(treasuryId);
  if (!custody.ok || !custody.walletAddress) return note("Arc could not be read. Trying again shortly.");
  const caughtUp = await applyFinishedTrades(strategy, custody.walletAddress, now);
  if (!caughtUp) return note("A finished trade could not be read back from Arc yet.");
  const read = await readMarket(treasuryId, now);
  if (!read) return note("Prices or balances could not be read. Trying again shortly.");
  const { market, quote } = read;

  const { state, unpriced } = markToMarket(caughtUp.state, market);
  let decision: Decision;
  let status = strategy.status;
  if (strategy.status === "stopping") {
    const symbol = sellable(state, market).find((s) => now >= (state.sellAfter[s] ?? 0));
    if (unpriced.length > 0) {
      decision = { kind: "hold", note: `Selling out. Waiting for a price for ${unpriced.join(", ")}.` };
    } else if (symbol) {
      const reason = `Selling ${symbol} because Auto Invest is switching off.`;
      decision = { kind: "trade", order: { side: "sell", symbol, raw: state.positions[symbol]!.raw, reason }, note: reason };
    } else if (sellable(state, market).length > 0) {
      decision = { kind: "hold", note: "Selling out. The last sale was refused and will be tried again." };
    } else {
      decision = { kind: "hold", note: "Everything is sold. Auto Invest is off." };
      status = "stopped";
    }
  } else {
    decision = decide(strategy.rules, state, market);
    if (decision.kind === "stop") status = "stopping";
  }

  const mode = await getMode(treasuryId);
  const result = await db.transaction(async (tx) => {
    await tx.execute(treasuryTransitionLock(treasuryId));
    const paused = (await getSecurityControls(treasuryId, tx)).pauseActive;
    const currentMode = await getMode(treasuryId, tx);
    // Selling out was ordered by a person or by the loss limit, so it only
    // needs trading to be allowed at all. New decisions need Autonomous mode.
    const allowed =
      !paused && (strategy.status === "stopping" ? currentMode !== "safe" : currentMode === "autonomous");
    const waiting = paused
      ? "Waiting: the emergency pause is on, so nothing can be bought or sold."
      : `Waiting: the treasury is in ${currentMode === "safe" ? "Safe" : "Managed"} mode, so nothing trades by itself.`;

    const finalState: AutoInvestState = {
      ...state,
      note: decision.kind === "stop" ? decision.reason : !allowed && status !== "stopped" ? waiting : decision.note,
    };
    const stopReason = decision.kind === "stop" ? { stopReason: decision.reason } : {};
    const saved = await save(
      tx,
      strategy,
      {
        state: finalState,
        status,
        ...stopReason,
        ...(status === "stopped" ? { stoppedAt: new Date(now) } : {}),
      },
      caughtUp.applied,
    );
    if (!saved) return null;
    if (decision.kind !== "trade" || !allowed) return { proposal: null };

    // Re-checked under the lock: an exit or an approval may have opened a
    // swap since the first look.
    const [raced] = await tx
      .select({ id: proposals.id })
      .from(proposals)
      .where(and(eq(proposals.treasuryId, treasuryId), inArray(proposals.status, OPEN)))
      .limit(1);
    if (raced) return { proposal: null };

    const { order } = decision;
    const size = order.side === "buy" ? `${order.usd} USDC of ${order.symbol}` : `the ${order.symbol} position`;
    const [proposal] = await tx
      .insert(proposals)
      .values({
        id: `revo-${randomUUID()}`,
        treasuryId,
        title: order.side === "buy" ? `Auto Invest: buy ${order.symbol}` : `Auto Invest: sell ${order.symbol}`,
        summary: order.reason,
        status: "approved",
        createdAt: new Date(now),
        action: `${order.side === "buy" ? "Buy" : "Sell"} ${size}`,
        safetyChecks: [
          `Total loss limit ${strategy.rules.maxTotalLossPct}%, daily loss limit ${strategy.rules.maxDailyLossPct}%`,
          `At least ${MIN_LIQUID_PCT}% of the treasury stays in USDC when buying`,
          "Price, slippage, pool depth and USD limits are checked again before signing",
        ],
        command: `AUTO INVEST: ${strategy.name}`,
        order: { ...order, strategyId: strategy.id },
        decidedAt: new Date(now),
      })
      .returning();
    return { proposal: proposal! };
  });
  if (!result) return;

  if (decision.kind === "stop") {
    await raiseAlert({
      treasuryId, severity: "critical", kind: "auto-invest.loss-limit",
      title: "Auto Invest hit its loss limit", detail: decision.reason, data: { strategyId: strategy.id },
    });
    await logActivity(treasuryId, "Auto Invest is switching off", decision.reason, "verified");
    await auditSafe({
      treasuryId, action: "auto-invest.loss-limit", actorRole: "system", resourceId: strategy.id,
      result: "ok", reason: decision.reason,
    });
  }
  if (status === "stopped") {
    await logActivity(treasuryId, "Auto Invest is off", strategy.stopReason ?? "Every position is sold.", "verified");
  }
  if (caughtUp.refusedSale) {
    await raiseAlert({
      treasuryId, severity: "critical", kind: "auto-invest.sale-refused",
      title: `Auto Invest could not sell ${caughtUp.refusedSale.order!.symbol}`,
      detail: `${caughtUp.refusedSale.order!.reason} The sale was refused by a safety check and will be tried again in a few minutes.`,
      data: { strategyId: strategy.id, proposalId: caughtUp.refusedSale.id },
    });
  }
  const blindFor = state.blindSince === null ? 0 : now - state.blindSince;
  const alreadyWarned = strategy.state.blindSince !== null && now - strategy.state.blindSince >= BLIND_ALERT_MS + 60_000;
  if (blindFor >= BLIND_ALERT_MS && !alreadyWarned) {
    await raiseAlert({
      treasuryId, severity: "critical", kind: "auto-invest.no-price",
      title: "Auto Invest cannot see a price it needs",
      detail: `There has been no current price for ${unpriced.join(", ")} for 15 minutes. Stop-losses cannot work until it is back.`,
      data: { strategyId: strategy.id },
    });
  }

  if (result.proposal) {
    const { order } = result.proposal;
    await auditSafe({
      treasuryId, action: "auto-invest.trade", actorRole: "system", resourceId: result.proposal.id,
      result: "ok", reason: order!.reason,
      detail: { strategyId: strategy.id, side: order!.side, symbol: order!.symbol, usd: order!.usd ?? null },
    });
    startProposalSettlement(treasuryId, result.proposal, quote);
    logger.info({ treasuryId, strategyId: strategy.id, mode, order }, "Auto Invest trade started");
    return `${order!.side} ${order!.symbol}`;
  }
}

export type StartResult = { error: string } | { strategy: AutoInvestStrategy };

/**
 * Turns a draft on. From here real money moves without a further approval, so
 * everything that could make that surprising is settled first: competing
 * policies are retired, waiting proposals withdrawn, and the budget checked
 * against USDC that is really there.
 */
export async function startStrategy(treasuryId: string, id: string): Promise<StartResult> {
  const now = Date.now();
  const read = await readMarket(treasuryId, now);
  if (!read) return { error: "Prices or balances could not be read just now, so Auto Invest was not turned on. Try again shortly." };
  return db.transaction(async (tx): Promise<StartResult> => {
    await tx.execute(treasuryTransitionLock(treasuryId));
    if ((await getSecurityControls(treasuryId, tx)).pauseActive) {
      return { error: "Emergency pause is active. Lift it before turning Auto Invest on." };
    }
    if (await liveStrategy(treasuryId, tx)) return { error: "Auto Invest is already on. Turn it off first." };
    const [settling] = await tx
      .select({ id: proposals.id })
      .from(proposals)
      .where(and(eq(proposals.treasuryId, treasuryId), inArray(proposals.status, ["approved", "settled"])))
      .limit(1);
    if (settling) return { error: "A swap is still settling. Try again once it finishes." };
    const [draft] = await tx
      .select()
      .from(strategies)
      .where(and(eq(strategies.id, id), eq(strategies.treasuryId, treasuryId), eq(strategies.status, "draft")));
    if (!draft) return { error: "That draft is no longer available. Write the instruction again." };

    const { book } = read.market;
    const most = Math.max(0, Math.floor((book.usdcUsd - (book.totalUsd * MIN_LIQUID_PCT) / 100) * 100) / 100);
    if (draft.rules.budgetUsd > most) {
      return {
        error: `The budget is ${draft.rules.budgetUsd} USDC, but Auto Invest can use at most ${most} USDC here. ${MIN_LIQUID_PCT}% of the treasury always stays in USDC. Deposit more or choose a smaller budget.`,
      };
    }

    await tx
      .update(policiesTable)
      .set({ status: "superseded" })
      .where(and(eq(policiesTable.treasuryId, treasuryId), eq(policiesTable.status, "active")));
    await tx
      .update(proposals)
      .set({ status: "rejected", decidedAt: new Date(now) })
      .where(and(eq(proposals.treasuryId, treasuryId), inArray(proposals.status, ["pending", "simulation-ready"])));
    await tx
      .insert(treasurySettingsTable)
      .values({ id: treasuryId, mode: "autonomous" })
      .onConflictDoUpdate({ target: treasurySettingsTable.id, set: { mode: "autonomous", updatedAt: new Date(now) } });
    const [strategy] = await tx
      .update(strategies)
      .set({
        status: "active",
        activatedAt: new Date(now),
        state: openingState(draft.rules, now),
        revision: draft.revision + 1,
      })
      .where(eq(strategies.id, id))
      .returning();
    return { strategy: strategy! };
  });
}

/**
 * Turns Auto Invest off. With `sell`, its positions are sold first and the
 * strategy ends once they are. Without it, no further trade is made and the
 * tokens stay in the treasury. Null when nothing was on.
 */
export async function stopStrategy(
  treasuryId: string,
  sell: boolean,
  reason: string,
  executor?: Tx,
): Promise<AutoInvestStrategy | null> {
  const stop = async (tx: Tx) => {
    const live = await liveStrategy(treasuryId, tx);
    if (!live?.state) return null;
    const [row] = await tx
      .update(strategies)
      .set({
        status: sell ? "stopping" : "stopped",
        stopReason: reason,
        ...(sell ? {} : { stoppedAt: new Date() }),
        state: { ...live.state, note: sell ? "Selling every position, then switching off." : "Auto Invest is off." },
        revision: live.revision + 1,
      })
      .where(eq(strategies.id, live.id))
      .returning();
    return row ?? null;
  };
  if (executor) return stop(executor);
  return db.transaction(async (tx) => {
    await tx.execute(treasuryTransitionLock(treasuryId));
    return stop(tx);
  });
}
