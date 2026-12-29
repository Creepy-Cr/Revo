/**
 * Auto Invest end to end: instruction, draft, start, trades, limits, off.
 * Real database and real settlement bookkeeping; the model, prices, balances
 * and the swap itself are stubbed, so no test can reach a chain.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Address } from "viem";
import {
  agentActivitiesTable, alertsTable, auditEventsTable, autoInvestStrategiesTable, db, policiesTable,
  priceSamplesTable, securityControlsTable, treasuriesTable, treasuryProposalsTable,
  treasurySettingsTable, treasuryStateTable, type TradeOrder,
} from "@workspace/db";
import { ARC_TOKENS, priceIdOf } from "../lib/arc-tokens";
import { quoteFor } from "../lib/market-fixtures";

process.env.CUSTODY_MASTER_SECRET ??= "test-only-custody-master-secret";
const CUSTODY = "0x00000000000000000000000000000000000ae920" as Address;
const POOL = "0x0000000000000000000000000000000000000002" as Address;
const abi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
let treasuryId: string;
let role = "admin";
let signedInAt = new Date();
const ids: string[] = [];
const world = { btc: 100_000, usdc: 1_000, sats: 0, priced: true, readable: true, refuse: false, uncertain: false };
const receipts = new Map<string, unknown>();
const answer = vi.fn();
const orders: TradeOrder[] = [];

vi.mock("../lib/policy-llm", () => ({ completeRulesJson: (...a: unknown[]) => answer(...a) }));
vi.mock("../lib/llm-guard", () => ({ llmGuard: () => (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../lib/auth", async (original) => {
  const actual = await original<typeof import("../lib/auth")>();
  return {
    ...actual,
    attachOperator: (req: any, _res: any, next: () => void) => {
      req.operator = { wallet: "0x05", role, treasuryId, sessionId: "s", sessionCreatedAt: signedInAt };
      next();
    },
  };
});
vi.mock("../lib/market", async (original) => ({
  ...(await original<typeof import("../lib/market")>()),
  getMarketQuote: vi.fn(async () => quoteFor({ USDC: 1, ...(world.priced ? { cirBTC: world.btc } : {}) })),
}));
vi.mock("../lib/holdings", () => ({
  readCustodyHoldings: vi.fn(async () => ({
    ok: world.readable, walletAddress: CUSTODY, readAt: "",
    holdings: !world.readable ? [] : [
      { symbol: "USDC", units: world.usdc, raw: BigInt(Math.round(world.usdc * 1e6)).toString(), decimals: 6, role: "stable", tradable: true, name: "", priceId: priceIdOf(ARC_TOKENS.USDC!.price) },
      { symbol: "cirBTC", units: world.sats / 1e8, raw: String(world.sats), decimals: 8, role: "risk", tradable: true, name: "", priceId: priceIdOf(ARC_TOKENS.cirBTC!.price) },
    ],
  })),
}));
const log = (symbol: string, from: Address, to: Address, value: bigint) => ({
  address: ARC_TOKENS[symbol]!.address,
  topics: encodeEventTopics({ abi, eventName: "Transfer", args: { from, to } }),
  data: encodeAbiParameters([{ type: "uint256" }], [value]),
});
vi.mock("../lib/rebalance-execution", async (original) => ({
  ...(await original<typeof import("../lib/rebalance-execution")>()),
  settleRebalance: vi.fn(async (_t: string, _targets: unknown, _q: unknown, claim: any, order: TradeOrder) => {
    orders.push(order);
    if (world.refuse) return { kind: "refused", reason: "Pool price is too far from the market." };
    const hash = `0x${randomBytes(32).toString("hex")}`;
    await claim(hash, db);
    if (world.uncertain) return { kind: "uncertain", reason: "No answer.", txHash: hash };
    const buy = order.side === "buy";
    const sats = buy ? Math.floor((order.usd! / world.btc) * 1e8) : Number(order.raw);
    const micro = buy ? Math.round(order.usd! * 1e6) : Math.floor((sats / 1e8) * world.btc * 1e6);
    world.sats += buy ? sats : -sats;
    world.usdc += (buy ? -micro : micro) / 1e6 - 0.003;
    receipts.set(hash, {
      status: "success", gasUsed: 150_000n, effectiveGasPrice: 20_000_000_000n,
      logs: buy
        ? [log("USDC", CUSTODY, POOL, BigInt(micro)), log("cirBTC", POOL, CUSTODY, BigInt(sats))]
        : [log("cirBTC", CUSTODY, POOL, BigInt(sats)), log("USDC", POOL, CUSTODY, BigInt(micro))],
    });
    return {
      kind: "settled",
      settlement: {
        txHash: hash, inputSymbol: "", outputSymbol: "", amountIn: "", expectedOutput: "", minOutput: "",
        feeTier: 3000, explorerUrl: "", realisedOutput: null, realisedSlippagePct: null, gasCostUsdc: null, holdingsAfter: [],
      },
    };
  }),
}));
vi.mock("../lib/arc-chain", async (original) => ({
  ...(await original<typeof import("../lib/arc-chain")>()),
  getConfirmedReceipt: vi.fn(async (hash: string) => receipts.get(hash) ?? null),
}));

const { runStrategy, samplePrices } = await import("../lib/auto-invest/engine");
const { drainProposalSettlements } = await import("../lib/rebalance-settlement");
const { setEmergencyPause } = await import("../lib/security-controls");
const { default: app } = await import("../app");

let base: string;
let server: ReturnType<typeof app.listen>;
const START = Date.now();
let clock = START;
const call = async (path: string, body?: unknown) => {
  const res = await fetch(`${base}/api/treasury/auto-invest${path}`, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const instruct = () => call("/draft", { command: "invest 500, buy BTC on 5% dips" });
const RULES = {
  name: "BTC dips", summary: "Buys dips.", budgetUsd: 500, maxTotalLossPct: 8, maxDailyLossPct: 8,
  assets: [{ symbol: "cirBTC", entry: { kind: "dip", pct: 5, windowHours: 24 }, buyUsd: 50, takeProfitPct: 10, stopLossPct: 6 }],
};
async function turnOn(rules: unknown = RULES) {
  answer.mockResolvedValue(JSON.stringify(rules));
  const { body } = await instruct();
  return call(`/${body.draft.id}/start`, {});
}
/** One worker look, a minute later, with any trade it starts fully settled. */
async function tick(btc = world.btc, minutes = 1) {
  world.btc = btc;
  clock += minutes * 60_000;
  await runStrategy(treasuryId, clock);
  await drainProposalSettlements();
}
const live = async () => (await call("")).body.live;
const alerts = async () => (await db.select().from(alertsTable).where(eq(alertsTable.treasuryId, treasuryId))).map((a) => a.kind);

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
beforeEach(async () => {
  Object.assign(world, { btc: 100_000, usdc: 1_000, sats: 0, priced: true, readable: true, refuse: false, uncertain: false });
  orders.length = 0;
  receipts.clear();
  role = "admin";
  signedInAt = new Date();
  clock = START;
  treasuryId = `test-auto-${randomUUID()}`;
  ids.push(treasuryId);
  await db.insert(treasuriesTable).values({ id: treasuryId, name: "t", ownerWallet: `x${randomUUID()}` });
  await db.insert(treasuryStateTable).values({ id: treasuryId, usdcUnits: 1_000, lastUsdcPrice: 1 });
  await db.delete(priceSamplesTable);
  await samplePrices(quoteFor({ USDC: 1, cirBTC: 100_000 }), START);
});
afterAll(async () => {
  await drainProposalSettlements();
  for (const table of [auditEventsTable, alertsTable, treasuryProposalsTable, policiesTable, agentActivitiesTable, autoInvestStrategiesTable]) {
    await db.delete(table).where(inArray(table.treasuryId, ids));
  }
  for (const table of [securityControlsTable, treasurySettingsTable, treasuryStateTable, treasuriesTable]) {
    await db.delete(table).where(inArray(table.id, ids));
  }
  await db.delete(priceSamplesTable);
  await new Promise((r) => server.close(r));
});

describe("from words to a draft", () => {
  it("shows the rules and changes nothing else", async () => {
    answer.mockResolvedValue(JSON.stringify({ ...RULES, maxTotalLossPct: 90 }));
    const { status, body } = await instruct();
    expect(status).toBe(201);
    expect(body.draft.rules.maxTotalLossPct).toBe(20);
    expect(body.draft.adjustments.join(" ")).toContain("from 90% to 20%");
    expect(body.live).toBeNull();
    await tick(80_000);
    expect(orders).toEqual([]);
  });

  it("passes the model's question on, and fails closed on nonsense", async () => {
    answer.mockResolvedValue('{"question":"Kitna paisa lagana hai?"}');
    expect(await instruct()).toMatchObject({ status: 422, body: { code: "needs_detail", error: "Kitna paisa lagana hai?" } });
    answer.mockResolvedValue("I will make you rich");
    expect((await instruct()).status).toBe(502);
  });

  it("keeps one draft, the newest", async () => {
    answer.mockResolvedValue(JSON.stringify(RULES));
    const first = (await instruct()).body.draft.id;
    await instruct();
    expect((await call(`/${first}/start`, {})).status).toBe(409);
  });
});

describe("turning it on", () => {
  it("needs an admin with a recent sign-in", async () => {
    answer.mockResolvedValue(JSON.stringify(RULES));
    const { id } = (await instruct()).body.draft;
    role = "approver";
    expect((await call(`/${id}/start`, {})).status).toBe(403);
    role = "admin";
    signedInAt = new Date(Date.now() - 16 * 60_000);
    expect(await call(`/${id}/start`, {})).toMatchObject({ status: 401, body: { code: "stale_session" } });
    expect(await live()).toBeNull();
  });

  it("refuses a budget the treasury cannot cover", async () => {
    world.usdc = 600;
    const refused = await turnOn();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("at most 450 USDC");
  });

  it("refuses while paused, and never runs two at once", async () => {
    await setEmergencyPause({ treasuryId, active: true, reason: "t", actorWallet: "w", actorRole: "guardian" });
    expect((await turnOn()).status).toBe(409);
    await setEmergencyPause({ treasuryId, active: false, reason: "t", actorWallet: "w", actorRole: "admin" });
    expect((await turnOn()).status).toBe(200);
    expect((await turnOn()).status).toBe(409);
  });

  it("retires the policy it would compete with, and blocks approving another", async () => {
    const add = async (status: string) => {
      const id = `p-${randomUUID()}`;
      await db.insert(policiesTable).values({ id, treasuryId, name: "p", summary: "s", sourceCommand: "c", rules: {} as never, status });
      return id;
    };
    const old = await add("active");
    await turnOn();
    expect((await db.select().from(policiesTable).where(eq(policiesTable.id, old)))[0]!.status).toBe("superseded");
    const next = await add("draft");
    const res = await fetch(`${base}/api/treasury/policies/${next}/approve`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toContain("Auto Invest is on");
  });
});

describe("trading", () => {
  it("buys the dip, takes the profit, and reports what the chain did", async () => {
    await turnOn();
    await tick(98_000);
    expect(orders).toEqual([]);
    await tick(95_000);
    expect(orders).toMatchObject([{ side: "buy", symbol: "cirBTC", usd: 50 }]);
    await tick();
    expect((await live()).performance).toMatchObject({ cashUsd: 450 });
    expect((await live()).positions[0].costUsd).toBeCloseTo(50, 1);
    await tick(105_000);
    expect(orders).toHaveLength(2);
    await tick();
    const done = await live();
    expect(done.positions).toEqual([]);
    expect(done.performance.profitUsd).toBeCloseTo(5.26, 1);
    const { trades } = (await call("")).body;
    expect(trades.map((t: any) => [t.side, t.status])).toEqual([["sell", "done"], ["buy", "done"]]);
    expect(trades[0].reason).toContain("Take-profit");
    expect(trades[0].explorerTxUrl).toContain("/tx/0x");
  });

  it("does one trade at a time, even when two workers look at once", async () => {
    await turnOn();
    world.btc = 95_000;
    await Promise.all([runStrategy(treasuryId, clock + 60_000), runStrategy(treasuryId, clock + 60_000)]);
    await drainProposalSettlements();
    expect(orders).toHaveLength(1);
  });

  it("decides nothing while a trade's outcome is unknown", async () => {
    await turnOn();
    world.uncertain = true;
    await tick(95_000);
    await tick(80_000);
    await tick(70_000, 60);
    expect(orders).toHaveLength(1);
    expect((await live()).note).toContain("settling");
  });

  it("waits an hour after a refused buy instead of hammering it", async () => {
    await turnOn();
    world.refuse = true;
    await tick(95_000);
    await tick();
    await tick(95_000, 30);
    expect(orders).toHaveLength(1);
    expect((await live()).performance.cashUsd).toBe(500);
    await tick(95_000, 60);
    expect(orders).toHaveLength(2);
  });

  it("alerts and keeps trying when a stop-loss sale is refused", async () => {
    await turnOn();
    await tick(95_000);
    await tick();
    world.refuse = true;
    await tick(89_000);
    await tick();
    expect(await alerts()).toContain("auto-invest.sale-refused");
    // The dip rule is met too. Buying more of what it cannot sell is the bug.
    expect((await live()).note).toContain("No buying until then");
    world.refuse = false;
    await tick(89_000, 4);
    expect(orders.map((o) => o.side)).toEqual(["buy", "sell", "sell"]);
    expect(world.sats).toBe(0);
  });

  it("trades nothing in Managed or Safe mode or under a pause, and resumes after", async () => {
    await turnOn();
    const mode = (m: string) => db.update(treasurySettingsTable).set({ mode: m }).where(eq(treasurySettingsTable.id, treasuryId));
    for (const m of ["managed", "safe"]) {
      await mode(m);
      await tick(95_000);
    }
    await mode("autonomous");
    const pause = (active: boolean) => setEmergencyPause({ treasuryId, active, reason: "t", actorWallet: "w", actorRole: "admin" });
    await pause(true);
    await tick(95_000);
    expect(orders).toEqual([]);
    expect((await live()).note).toContain("emergency pause");
    await pause(false);
    await tick(95_000);
    expect(orders).toHaveLength(1);
  });

  it("does nothing without prices or balances, and alerts once when it is blind", async () => {
    await turnOn();
    await tick(95_000);
    await tick();
    world.priced = false;
    for (let i = 0; i < 25; i++) await tick();
    expect(orders).toHaveLength(1);
    expect((await alerts()).filter((k) => k === "auto-invest.no-price")).toHaveLength(1);
    world.readable = false;
    await tick();
    expect((await live()).note).toContain("could not be read");
  });
});

describe("the loss limit and switching off", () => {
  it("sells everything and switches off at the total loss limit", async () => {
    await turnOn({ ...RULES, maxTotalLossPct: 1, maxDailyLossPct: 1, assets: [{ ...RULES.assets[0], stopLossPct: 20 }] });
    await tick(95_000);
    await tick();
    await tick(84_000);
    expect((await live()).status).toBe("stopping");
    await tick();
    expect(orders.at(-1)).toMatchObject({ side: "sell" });
    await tick();
    const { body } = await call("");
    expect(body.live).toBeNull();
    expect(body.last).toMatchObject({ status: "stopped", stopReason: expect.stringContaining("Total loss"), positions: [] });
    expect(await alerts()).toContain("auto-invest.loss-limit");
    await tick(50_000);
    expect(orders).toHaveLength(2);
  });

  it("switches off at once and keeps the tokens when asked to", async () => {
    await turnOn();
    await tick(95_000);
    await tick();
    expect((await call("/stop", { sell: false })).body.live).toBeNull();
    await tick(50_000);
    expect(orders).toHaveLength(1);
    expect(world.sats).toBeGreaterThan(0);
  });

  it("sells first when asked to, in Managed mode too", async () => {
    await turnOn();
    await tick(95_000);
    await tick();
    await call("/stop", { sell: true });
    await db.update(treasurySettingsTable).set({ mode: "managed" }).where(eq(treasurySettingsTable.id, treasuryId));
    await tick();
    await tick();
    expect(world.sats).toBe(0);
    expect((await call("")).body.live).toBeNull();
  });

  it("lets a guardian stop it but not sell", async () => {
    await turnOn();
    role = "guardian";
    expect((await call("/stop", { sell: true })).status).toBe(403);
    expect((await call("/stop", { sell: false })).status).toBe(200);
  });

  it("cannot restart itself through a stale worker", async () => {
    await turnOn();
    world.btc = 95_000;
    const [, stop] = await Promise.all([runStrategy(treasuryId, clock + 60_000), call("/stop", { sell: false })]);
    await drainProposalSettlements();
    expect(stop.status).toBe(200);
    expect(await live()).toBeNull();
    const before = orders.length;
    await tick(80_000);
    expect(orders).toHaveLength(before);
  });
});
