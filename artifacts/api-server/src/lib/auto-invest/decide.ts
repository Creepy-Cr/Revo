import type { AutoInvestRules, AutoInvestState, TradeOrder } from "@workspace/db";
import { ARC_TOKENS } from "../arc-tokens";
import { MAX_ASSET_PCT, MIN_LIQUID_PCT } from "./rules";

/**
 * The whole trading decision, as pure functions of the rules, the strategy's
 * own books, and prices. No clock, network, database or model in here, so the
 * same inputs always produce the same trade and every branch can be tested.
 *
 * Order of concerns, first match wins: the total loss limit, then getting out
 * of positions, then the daily loss limit, then buying. Selling to protect
 * money is never held back by a limit meant for buying.
 */

const HOUR = 3_600_000;
/** After a stop-loss the same token is left alone this long, so a falling price is not bought back. */
const STOP_COOLDOWN_MS = 24 * HOUR;
/** Below this a position costs more to sell than it returns; it is left in the treasury. */
const DUST_USD = 1;

export interface PricePoint {
  time: number;
  usd: number;
}

export interface Market {
  now: number;
  /** Current reference prices only. A stale or missing price is absent. */
  prices: Record<string, number>;
  /** Observed prices, oldest first. */
  history: Record<string, PricePoint[]>;
  /** The whole treasury, not just this strategy. */
  book: { totalUsd: number; usdcUsd: number; heldUsd: Record<string, number> };
}

export type Decision =
  | { kind: "trade"; order: Omit<TradeOrder, "strategyId">; note: string }
  | { kind: "stop"; reason: string }
  | { kind: "hold"; note: string };

export function openingState(rules: AutoInvestRules, now: number): AutoInvestState {
  return {
    cashUsd: rules.budgetUsd,
    positions: {},
    day: dayOf(now),
    dayStartUsd: rules.budgetUsd,
    buysToday: 0,
    lastBuyAt: {},
    buyAfter: {},
    sellAfter: {},
    blindSince: null,
    valueUsd: rules.budgetUsd,
    note: "Started. Watching prices.",
  };
}

export const dayOf = (now: number): string => new Date(now).toISOString().slice(0, 10);

export function unitsOf(symbol: string, raw: string): number {
  return Number(raw) / 10 ** ARC_TOKENS[symbol]!.decimals;
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const pct = (n: number) => `${Math.abs(n).toFixed(1)}%`;

/** Values the books, moves high-water marks and rolls the day. Never trades. */
export function markToMarket(state: AutoInvestState, market: Market): { state: AutoInvestState; unpriced: string[] } {
  const next: AutoInvestState = structuredClone(state);
  const unpriced: string[] = [];
  let value = next.cashUsd;
  for (const [symbol, position] of Object.entries(next.positions)) {
    const price = market.prices[symbol];
    if (price === undefined) {
      unpriced.push(symbol);
      continue;
    }
    value += unitsOf(symbol, position.raw) * price;
    position.highUsd = Math.max(position.highUsd, price);
  }
  if (unpriced.length > 0) {
    next.blindSince ??= market.now;
    return { state: next, unpriced };
  }
  next.blindSince = null;
  next.valueUsd = value;
  const today = dayOf(market.now);
  if (next.day !== today) {
    next.day = today;
    next.dayStartUsd = value;
    next.buysToday = 0;
  }
  return { state: next, unpriced };
}

function sell(state: AutoInvestState, symbol: string, reason: string): Decision {
  return {
    kind: "trade",
    order: { side: "sell", symbol, raw: state.positions[symbol]!.raw, reason },
    note: reason,
  };
}

/** Positions still worth selling, largest first. */
export function sellable(state: AutoInvestState, market: Market): string[] {
  const worth = (s: string) => unitsOf(s, state.positions[s]!.raw) * (market.prices[s] ?? 0);
  return Object.keys(state.positions)
    .filter((s) => market.prices[s] !== undefined && worth(s) >= DUST_USD)
    .sort((a, b) => worth(b) - worth(a));
}

/** `state` must already be marked to `market`. */
export function decide(rules: AutoInvestRules, state: AutoInvestState, market: Market): Decision {
  const { now, prices } = market;
  const missing = Object.keys(state.positions).filter((s) => prices[s] === undefined);
  if (missing.length > 0) {
    return { kind: "hold", note: `No current price for ${missing.join(", ")}, so nothing is traded until it is back.` };
  }

  const lossPct = ((rules.budgetUsd - state.valueUsd) / rules.budgetUsd) * 100;
  if (lossPct >= rules.maxTotalLossPct) {
    return {
      kind: "stop",
      reason: `Total loss reached ${pct(lossPct)} of the budget. The limit is ${rules.maxTotalLossPct}%, so Auto Invest is selling everything and switching off.`,
    };
  }

  let waitingToSell: string | null = null;
  for (const symbol of sellable(state, market)) {
    const reason = exitReason(rules, state, symbol, prices[symbol]!);
    if (!reason) continue;
    if (now >= (state.sellAfter[symbol] ?? 0)) return sell(state, symbol, reason);
    waitingToSell ??= symbol;
  }
  // A refused sale is waiting to be retried. Buying anything meanwhile, above
  // all more of the token that is falling, would work against getting out.
  if (waitingToSell) {
    return { kind: "hold", note: `The last ${waitingToSell} sale was refused by a safety check. Trying again in a few minutes. No buying until then.` };
  }

  const dayLossPct = ((state.dayStartUsd - state.valueUsd) / state.dayStartUsd) * 100;
  if (dayLossPct >= rules.maxDailyLossPct) {
    return { kind: "hold", note: `Down ${pct(dayLossPct)} today, so no more buying until tomorrow (UTC). Stops still work.` };
  }
  if (state.buysToday >= rules.maxBuysPerDay) {
    return { kind: "hold", note: `All ${rules.maxBuysPerDay} buys for today are used. Stops still work.` };
  }

  let blocked: string | null = null;
  for (const rule of rules.assets) {
    const { symbol } = rule;
    const price = prices[symbol];
    if (price === undefined || now < (state.buyAfter[symbol] ?? 0)) continue;
    const trigger = entryTrigger(rule.entry, symbol, price, state, market);
    if (!trigger) continue;

    const cost = state.positions[symbol]?.costUsd ?? 0;
    const amount = Math.floor(Math.min(rule.buyUsd, state.cashUsd, rule.maxPositionUsd - cost) * 100) / 100;
    // Never a token-sized remainder: a buy is the size the rules say or not at all.
    if (amount < rule.buyUsd * 0.5 || amount < DUST_USD * 2) {
      blocked = `${symbol} met its buying rule, but the budget for it is already used.`;
      continue;
    }
    if (market.book.usdcUsd - amount < (market.book.totalUsd * MIN_LIQUID_PCT) / 100) {
      blocked = `${symbol} met its buying rule, but the treasury must keep ${MIN_LIQUID_PCT}% in USDC.`;
      continue;
    }
    if ((market.book.heldUsd[symbol] ?? 0) + amount > (market.book.totalUsd * MAX_ASSET_PCT) / 100) {
      blocked = `${symbol} met its buying rule, but it may not pass ${MAX_ASSET_PCT}% of the treasury.`;
      continue;
    }
    return { kind: "trade", order: { side: "buy", symbol, usd: amount, reason: trigger }, note: trigger };
  }
  return { kind: "hold", note: blocked ?? "Watching prices. No rule is met right now." };
}

/** Why this position should be closed now, or null to keep it. */
function exitReason(rules: AutoInvestRules, state: AutoInvestState, symbol: string, price: number): string | null {
  const position = state.positions[symbol]!;
  const rule = rules.assets.find((a) => a.symbol === symbol);
  if (!rule) return `${symbol} is no longer part of the strategy.`;
  const average = position.costUsd / unitsOf(symbol, position.raw);
  const change = (price / average - 1) * 100;
  if (change <= -rule.stopLossPct) return `Stop-loss: ${symbol} is ${pct(change)} below its average cost.`;
  const fromHigh = (1 - price / position.highUsd) * 100;
  if (rule.trailingStopPct !== null && position.highUsd > average && fromHigh >= rule.trailingStopPct) {
    return `Trailing stop: ${symbol} fell ${pct(fromHigh)} from its high of ${usd(position.highUsd)}.`;
  }
  if (rule.takeProfitPct !== null && change >= rule.takeProfitPct) {
    return `Take-profit: ${symbol} is ${pct(change)} above its average cost.`;
  }
  return null;
}

function entryTrigger(
  entry: AutoInvestRules["assets"][number]["entry"],
  symbol: string,
  price: number,
  state: AutoInvestState,
  market: Market,
): string | null {
  if (entry.kind === "schedule") {
    const last = state.lastBuyAt[symbol];
    return last === undefined || market.now - last >= entry.everyHours * HOUR
      ? `Scheduled buy of ${symbol}, every ${entry.everyHours} hours.`
      : null;
  }
  const since = market.now - entry.windowHours * HOUR;
  const seen = (market.history[symbol] ?? []).filter((p) => p.time >= since).map((p) => p.usd);
  if (seen.length === 0) return null;
  const last = state.positions[symbol]?.lastBuyPriceUsd;
  if (entry.kind === "dip") {
    const high = Math.max(...seen);
    const fell = (1 - price / high) * 100;
    if (fell < entry.pct) return null;
    // Already bought this dip: wait for a further fall of the same size.
    if (last !== undefined && price > last * (1 - entry.pct / 100)) return null;
    return `Dip buy: ${symbol} is ${pct(fell)} below its ${entry.windowHours}-hour high.`;
  }
  const low = Math.min(...seen);
  const rose = (price / low - 1) * 100;
  if (rose < entry.pct) return null;
  if (last !== undefined && price < last * (1 + entry.pct / 100)) return null;
  return `Breakout buy: ${symbol} is ${pct(rose)} above its ${entry.windowHours}-hour low.`;
}

/** What a confirmed swap did, read from its receipt. */
export interface Fill {
  order: Omit<TradeOrder, "strategyId">;
  /** Token base units received (buy) or given up (sell), always positive. */
  raw: bigint;
  /** USDC spent including gas (buy) or received net of gas (sell). */
  usdc: number;
  now: number;
}

export function applyFill(rules: AutoInvestRules, state: AutoInvestState, fill: Fill): AutoInvestState {
  const next: AutoInvestState = structuredClone(state);
  const { symbol, side, reason } = fill.order;
  if (side === "buy") {
    const price = fill.usdc / unitsOf(symbol, fill.raw.toString());
    const held = next.positions[symbol];
    next.positions[symbol] = {
      raw: (BigInt(held?.raw ?? "0") + fill.raw).toString(),
      costUsd: (held?.costUsd ?? 0) + fill.usdc,
      highUsd: Math.max(held?.highUsd ?? 0, price),
      lastBuyPriceUsd: price,
    };
    next.cashUsd -= fill.usdc;
    next.buysToday += 1;
    next.lastBuyAt[symbol] = fill.now;
    return next;
  }
  next.cashUsd += fill.usdc;
  const held = next.positions[symbol];
  if (held) {
    const left = BigInt(held.raw) - fill.raw;
    if (left <= 0n) delete next.positions[symbol];
    else {
      held.costUsd *= Number(left) / Number(held.raw);
      held.raw = left.toString();
    }
  }
  const entry = rules.assets.find((a) => a.symbol === symbol)?.entry;
  const window = entry && entry.kind !== "schedule" ? entry.windowHours * HOUR : HOUR;
  next.buyAfter[symbol] = fill.now + (reason.startsWith("Stop-loss") ? STOP_COOLDOWN_MS : window);
  return next;
}
