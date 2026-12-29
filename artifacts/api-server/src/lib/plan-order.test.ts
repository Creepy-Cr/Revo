import { beforeEach, describe, expect, it, vi } from "vitest";
import { ARC_TOKENS, priceIdOf } from "./arc-tokens";
import { quoteFor } from "./market-fixtures";

const held: Record<string, bigint> = {};
let ok = true;
vi.mock("./holdings", () => ({
  readCustodyHoldings: vi.fn(async () => ({
    ok, walletAddress: "0x1", readAt: "", error: "down",
    holdings: Object.values(ARC_TOKENS).map((t) => ({ symbol: t.symbol, raw: String(held[t.symbol] ?? 0n), units: 0, priceId: priceIdOf(t.price) })),
  })),
}));
vi.mock("./arc-chain", async (original) => ({
  ...(await original<typeof import("./arc-chain")>()),
  gasReserveMicroUsdc: vi.fn(async () => 10_000n),
}));
const { planOrder } = await import("./rebalance-execution");
const quote = quoteFor({ USDC: 1, cirBTC: 100_000, wARS: 0.0006 });
const buy = (usd: number, symbol = "cirBTC") => planOrder("t", { strategyId: "s", side: "buy", symbol, usd, reason: "r" }, quote);
const sell = (raw: string) => planOrder("t", { strategyId: "s", side: "sell", symbol: "cirBTC", raw, reason: "r" }, quote);

beforeEach(() => {
  ok = true;
  held.USDC = 100_000_000n;
  held.cirBTC = 50_000n;
});

describe("sizing one exact order", () => {
  it("buys exactly the amount asked for", async () => {
    expect(await buy(50)).toMatchObject({ kind: "swap", leg: { input: { symbol: "USDC" }, output: { symbol: "cirBTC" }, amountBaseUnits: 50_000_000n } });
  });
  it("refuses a buy it cannot fund after gas, rather than shrinking it", async () => {
    expect((await buy(100)).kind).toBe("refused");
    expect((await buy(99.99)).kind).toBe("swap");
  });
  it("never sells more than is held", async () => {
    expect(await sell("20000")).toMatchObject({ leg: { amountBaseUnits: 20_000n } });
    expect(await sell("9999999")).toMatchObject({ leg: { amountBaseUnits: 50_000n } });
  });
  it("refuses held-only and unknown tokens, USDC itself, stale prices and an unreadable chain", async () => {
    for (const symbol of ["wARS", "PEPE", "USDC", "WETH"]) expect((await buy(50, symbol)).kind).toBe("refused");
    const stale = quoteFor({ USDC: 1, cirBTC: 100_000 }, { stale: true });
    expect((await planOrder("t", { strategyId: "s", side: "sell", symbol: "cirBTC", raw: "1", reason: "" }, stale)).kind).toBe("refused");
    ok = false;
    expect((await buy(50)).kind).toBe("refused");
  });
  it("does not bother with dust", async () => {
    expect((await sell("900")).kind).toBe("nothing-to-do");
  });
});
