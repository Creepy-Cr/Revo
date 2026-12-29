import { describe, expect, it } from "vitest";
import type { AutoInvestRules, AutoInvestState } from "@workspace/db";
import { applyFill, decide, markToMarket, openingState, type Market } from "./decide";
import { LIMITS, normalizeCompiled, parseModelJson } from "./rules";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 29, 10);
const compiled = (extra: Record<string, unknown> = {}, asset: Record<string, unknown> = {}) =>
  normalizeCompiled({
    name: "n", summary: "s", budgetUsd: 500, maxTotalLossPct: 8,
    assets: [{ symbol: "cirBTC", entry: { kind: "dip", pct: 5, windowHours: 24 }, buyUsd: 50, takeProfitPct: 10, ...asset }],
    ...extra,
  });
const rulesOf = (c: ReturnType<typeof compiled>) => {
  if (c?.kind !== "rules") throw new Error(JSON.stringify(c));
  return c;
};

describe("turning the model's answer into rules", () => {
  it("fills in protection nobody asked for, and says so", () => {
    const { rules, adjustments } = rulesOf(compiled());
    expect(rules).toMatchObject({ maxDailyLossPct: 3, maxTradePct: 10, maxBuysPerDay: 6 });
    expect(rules.assets[0]).toMatchObject({ stopLossPct: 6, trailingStopPct: null });
    expect(adjustments.join(" ")).toContain("stop-loss was not given, so it is 6%");
  });

  it("clamps every number a prompt could push past the limits, and says so", () => {
    const c = rulesOf(compiled(
      { budgetUsd: 9e9, maxTotalLossPct: 100, maxDailyLossPct: 100, maxTradePct: 100, maxBuysPerDay: 1e6 },
      { buyUsd: 9e9, stopLossPct: 100, takeProfitPct: 9e9, trailingStopPct: 0.0001, maxPositionUsd: 9e9 },
    ));
    expect(c.rules).toMatchObject({ budgetUsd: 25_000, maxTotalLossPct: 20, maxDailyLossPct: 10, maxTradePct: 25, maxBuysPerDay: 12 });
    expect(c.rules.assets[0]).toMatchObject({ buyUsd: 6_250, stopLossPct: 20, takeProfitPct: 200, trailingStopPct: 1, maxPositionUsd: 25_000 });
    expect(c.adjustments.length).toBeGreaterThanOrEqual(8);
  });

  it("never lets the daily limit be looser than the total one", () => {
    expect(rulesOf(compiled({ maxTotalLossPct: 2, maxDailyLossPct: 9 })).rules.maxDailyLossPct).toBe(2);
  });

  it("drops tokens Revo does not trade rather than swapping in another", () => {
    const c = rulesOf(compiled({ assets: [
      { symbol: "PEPE", entry: { kind: "schedule", everyHours: 1 } },
      { symbol: "wARS", entry: { kind: "schedule", everyHours: 1 } },
      { symbol: "WETH", entry: { kind: "schedule", everyHours: 24 } },
    ] }));
    expect(c.rules.assets.map((a) => a.symbol)).toEqual(["WETH"]);
    expect(c.adjustments.join(" ")).toContain("PEPE was left out");
  });

  it.each([
    ["no budget", { budgetUsd: undefined }], ["a negative budget", { budgetUsd: -5 }],
    ["NaN", { budgetUsd: Number.NaN }], ["too small a budget", { budgetUsd: 5 }],
    ["nothing to trade", { assets: [] }], ["only unknown tokens", { assets: [{ symbol: "DOGE", entry: { kind: "dip", pct: 5 } }] }],
  ])("asks instead of guessing for %s", (_l, extra) => {
    expect(compiled(extra)?.kind).toBe("question");
  });

  it("survives garbage", () => {
    for (const bad of ["", "sure!", "[]", "null", "42"]) expect(normalizeCompiled(parseModelJson(bad))).toBeNull();
    expect(parseModelJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(compiled({ assets: "x" })?.kind).toBe("question");
    expect(compiled({ assets: [null, 5, { symbol: {} }] })?.kind).toBe("question");
  });
});

const rules: AutoInvestRules = rulesOf(compiled()).rules;
function market(price: number | undefined, over: Partial<Market> = {}, seen: number[] = [100_000]): Market {
  const now = over.now ?? T0;
  return {
    now,
    prices: price === undefined ? {} : { cirBTC: price },
    history: { cirBTC: seen.map((usd, i) => ({ time: now - (seen.length - i) * HOUR, usd })) },
    book: { totalUsd: 2_000, usdcUsd: 2_000, heldUsd: {} },
    ...over,
  };
}
const fresh = () => openingState(rules, T0);
/** 50 USDC of cirBTC bought at 100,000. */
const holding = (s: AutoInvestState = fresh()) =>
  applyFill(rules, s, { order: { side: "buy", symbol: "cirBTC", reason: "x" }, raw: 50_000n, usdc: 50, now: T0 });
const look = (s: AutoInvestState, m: Market, r = rules) => decide(r, markToMarket(s, m).state, m);

describe("deciding", () => {
  it("buys a dip of the size asked for, and not a smaller one", () => {
    expect(look(fresh(), market(95_100)).kind).toBe("hold");
    expect(look(fresh(), market(95_000))).toMatchObject({ kind: "trade", order: { side: "buy", symbol: "cirBTC", usd: 50 } });
  });

  it("ignores highs older than the window", () => {
    const m = market(95_000);
    m.history.cirBTC = [{ time: T0 - 25 * HOUR, usd: 200_000 }, { time: T0 - HOUR, usd: 95_000 }];
    expect(look(fresh(), m).kind).toBe("hold");
  });

  it("does not buy the same dip twice, only a further fall", () => {
    const s = holding();
    expect(look(s, market(97_000, {}, [110_000])).kind).toBe("hold");
    const wide = { ...rules, assets: [{ ...rules.assets[0]!, stopLossPct: 20 }] };
    expect(look(s, market(94_900, {}, [110_000]), wide)).toMatchObject({ kind: "trade", order: { side: "buy" } });
  });

  it("sells at the stop-loss, the take-profit and the trailing stop", () => {
    expect(look(holding(), market(93_900))).toMatchObject({ order: { side: "sell", raw: "50000", reason: expect.stringContaining("Stop-loss") } });
    expect(look(holding(), market(110_100))).toMatchObject({ order: { side: "sell", reason: expect.stringContaining("Take-profit") } });
    const trailing = { ...rules, assets: [{ ...rules.assets[0]!, takeProfitPct: null, trailingStopPct: 4 }] };
    const up = markToMarket(holding(), market(120_000)).state;
    expect(look(up, market(116_000), trailing).kind).toBe("hold");
    expect(look(up, market(115_000), trailing)).toMatchObject({ order: { side: "sell", reason: expect.stringContaining("Trailing stop") } });
  });

  it("does not buy back a token it was just stopped out of", () => {
    const sold = applyFill(rules, holding(), { order: { side: "sell", symbol: "cirBTC", reason: "Stop-loss: x" }, raw: 50_000n, usdc: 46.9, now: T0 });
    expect(sold.positions).toEqual({});
    expect(sold.cashUsd).toBeCloseTo(496.9);
    expect(look(sold, market(80_000, { now: T0 + 23 * HOUR })).kind).toBe("hold");
    expect(look(sold, market(80_000, { now: T0 + 25 * HOUR })).kind).toBe("trade");
  });

  it("stops everything at the total loss limit, before anything else", () => {
    const s = { ...holding(), cashUsd: 410 };
    expect(look(s, market(99_000))).toMatchObject({ kind: "stop", reason: expect.stringContaining("Total loss") });
  });

  it("stops buying after a bad day but still sells", () => {
    const s = { ...fresh(), cashUsd: 484, dayStartUsd: 500 };
    expect(look(s, market(90_000))).toMatchObject({ kind: "hold", note: expect.stringContaining("today") });
    const held = { ...holding(), cashUsd: 434 };
    expect(look(held, market(93_000))).toMatchObject({ kind: "trade", order: { side: "sell" } });
    expect(look(s, market(90_000, { now: T0 + 24 * HOUR })).kind).toBe("trade");
  });

  it("respects the number of buys a day", () => {
    expect(look({ ...fresh(), buysToday: 6 }, market(90_000))).toMatchObject({ kind: "hold", note: expect.stringContaining("All 6 buys") });
  });

  it("keeps the treasury's USDC floor and per-token share", () => {
    const thin = market(90_000, { book: { totalUsd: 2_000, usdcUsd: 540, heldUsd: {} } });
    expect(look(fresh(), thin)).toMatchObject({ kind: "hold", note: expect.stringContaining("25% in USDC") });
    const heavy = market(90_000, { book: { totalUsd: 2_000, usdcUsd: 1_300, heldUsd: { cirBTC: 660 } } });
    expect(look(fresh(), heavy)).toMatchObject({ kind: "hold", note: expect.stringContaining("35%") });
  });

  it("does nothing, not even a stop, on a price it cannot see", () => {
    const m = market(undefined);
    const marked = markToMarket(holding(), m);
    expect(marked.unpriced).toEqual(["cirBTC"]);
    expect(marked.state.blindSince).toBe(T0);
    expect(decide(rules, marked.state, m).kind).toBe("hold");
  });

  it("runs a schedule on time and never early", () => {
    const r = { ...rules, assets: [{ ...rules.assets[0]!, entry: { kind: "schedule" as const, everyHours: 24 } }] };
    expect(look(fresh(), market(100_000), r).kind).toBe("trade");
    expect(look(holding(), market(100_000, { now: T0 + 23 * HOUR }), r).kind).toBe("hold");
    expect(look(holding(), market(100_000, { now: T0 + 24 * HOUR }), r).kind).toBe("trade");
  });

  it("buys a breakout above the window low", () => {
    const r = { ...rules, assets: [{ ...rules.assets[0]!, entry: { kind: "breakout" as const, pct: 5, windowHours: 24 } }] };
    expect(look(fresh(), market(104_900), r).kind).toBe("hold");
    expect(look(fresh(), market(105_100), r).kind).toBe("trade");
  });

  it("holds its limits over thousands of random price paths", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    for (let run = 0; run < 300; run++) {
      const kinds = [{ kind: "schedule" as const, everyHours: 1 }, { kind: "dip" as const, pct: 1, windowHours: 24 }, { kind: "breakout" as const, pct: 1, windowHours: 24 }];
      const r: AutoInvestRules = { ...rules, maxTradePct: 25, maxBuysPerDay: 12, assets: [{ ...rules.assets[0]!, buyUsd: 125, entry: kinds[run % 3]!, stopLossPct: 5 }] };
      let state = openingState(r, T0);
      let price = 100_000;
      const seen: { time: number; usd: number }[] = [];
      const buys: Record<string, number> = {};
      for (let i = 0; i < 300; i++) {
        const now = T0 + i * HOUR / 4;
        price *= 1 + (random() - 0.5) * 0.02;
        seen.push({ time: now, usd: price });
        const held = Number(state.positions.cirBTC?.raw ?? 0) / 1e8;
        const m: Market = { now, prices: { cirBTC: price }, history: { cirBTC: seen }, book: { totalUsd: 5_000, usdcUsd: 5_000 - held * price, heldUsd: { cirBTC: held * price } } };
        state = markToMarket(state, m).state;
        const d = decide(r, state, m);
        if (d.kind === "stop") {
          // One 15-minute step moves at most 1%, so the overshoot is bounded.
          expect(((500 - state.valueUsd) / 500) * 100).toBeLessThan(r.maxTotalLossPct + 1.5);
          break;
        }
        if (d.kind !== "trade") continue;
        if (d.order.side === "buy") {
          expect(d.order.usd!).toBeLessThanOrEqual(125);
          expect(d.order.usd!).toBeLessThanOrEqual(state.cashUsd + 1e-9);
          buys[state.day] = (buys[state.day] ?? 0) + 1;
          expect(buys[state.day]).toBeLessThanOrEqual(12);
          state = applyFill(r, state, { order: d.order, raw: BigInt(Math.floor((d.order.usd! * 0.997 / price) * 1e8)), usdc: d.order.usd!, now });
        } else {
          state = applyFill(r, state, { order: d.order, raw: BigInt(d.order.raw!), usdc: (Number(d.order.raw) / 1e8) * price * 0.997, now });
        }
        expect(state.cashUsd).toBeGreaterThanOrEqual(-1e-6);
      }
    }
  });
});

it("keeps every fallback inside its own range", () => {
  for (const limit of Object.values(LIMITS)) {
    if (typeof limit === "object" && "fallback" in limit) {
      expect(limit.fallback).toBeGreaterThanOrEqual(limit.min);
      expect(limit.fallback).toBeLessThanOrEqual(limit.max);
    }
  }
});
