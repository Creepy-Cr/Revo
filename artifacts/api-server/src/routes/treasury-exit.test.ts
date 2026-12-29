/**
 * Taking everything out: what the owner may withdraw once trading has made or
 * lost money, what stays set aside for other depositors, and the exit that
 * turns holdings back into USDC. Real database, stubbed chain.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import {
  agentActivitiesTable,
  alertsTable,
  auditEventsTable,
  db,
  onchainTransfersTable,
  operatorsTable,
  policiesTable,
  securityControlsTable,
  treasuriesTable,
  treasuryProposalsTable,
  treasurySettingsTable,
  treasuryStateTable,
} from "@workspace/db";
import { ARC_TOKENS } from "../lib/arc-tokens";

process.env.CUSTODY_MASTER_SECRET ??= "test-only-custody-master-secret";
const CUSTODY = "0x00000000000000000000000000000000000Ae918";
const GAS_MICRO = 10_000n;
let treasuryId: string;
const treasuryIds: string[] = [];
const custody: { usdc: number; ok: boolean; uncredited: bigint | null } = { usdc: 0, ok: true, uncredited: 0n };
vi.mock("../lib/uncredited-deposits", () => ({ uncreditedDepositsMicro: vi.fn(async () => custody.uncredited) }));
const settleRebalance = vi.fn();
const planRebalanceLeg = vi.fn();

vi.mock("../lib/auth", async (original) => ({
  ...(await original<typeof import("../lib/auth")>()),
  requireOperator: vi.fn(() => (req: any, _res: any, next: () => void) => {
    req.operator = {
      wallet: "0x0000000000000000000000000000000000000004",
      role: "admin",
      treasuryId,
      sessionId: "s",
      sessionCreatedAt: new Date(),
    };
    next();
  }),
}));
vi.mock("../lib/rebalance-execution", () => ({ settleRebalance, planRebalanceLeg }));
vi.mock("../lib/market", async (original) => ({
  ...(await original<typeof import("../lib/market")>()),
  getMarketQuote: vi.fn(async () => null),
}));
vi.mock("../lib/holdings", () => ({
  readCustodyHoldings: vi.fn(async () => ({
    ok: custody.ok,
    walletAddress: CUSTODY,
    readAt: "",
    holdings: custody.ok ? [{ symbol: "USDC", raw: BigInt(Math.round(custody.usdc * 1e6)).toString() }] : [],
  })),
}));
vi.mock("../lib/arc-chain", async (original) => ({
  ...(await original<typeof import("../lib/arc-chain")>()),
  ensureTreasuryWallet: vi.fn(async () => ({ address: CUSTODY })),
  gasReserveMicroUsdc: vi.fn(async () => GAS_MICRO),
  signUsdcTransfer: vi.fn(async (_w: unknown, _to: string, micro: bigint) => {
    custody.usdc -= Number(micro) / 1e6;
    return { hash: `0x${randomBytes(32).toString("hex")}` as Hex, serialized: "0x00" as Hex, nonce: 1 };
  }),
  broadcastSignedTransfer: vi.fn(async () => {}),
  confirmTransfer: vi.fn(async () => {}),
}));
vi.mock("../lib/custody-policy", async (original) => ({
  ...(await original<typeof import("../lib/custody-policy")>()),
  assertIssuerAllows: vi.fn(async () => {}),
}));

const { signUsdcTransfer, withdrawalAuthMessage } = await import("../lib/arc-chain");
const { drainProposalSettlements, EXIT_COMMAND } = await import("../lib/rebalance-settlement");
const { setEmergencyPause } = await import("../lib/security-controls");
const { default: app } = await import("../app");
const sign = vi.mocked(signUsdcTransfer);

const owner = privateKeyToAccount(generatePrivateKey());
const member = privateKeyToAccount(generatePrivateKey());
let baseUrl: string;
let server: ReturnType<typeof app.listen>;

const api = (path: string, init?: RequestInit) =>
  fetch(`${baseUrl}/api${path}`, { headers: { "content-type": "application/json" }, ...init });

async function withdraw(account: typeof owner, amountUsdc: number) {
  const address = account.address.toLowerCase();
  const issuedAt = new Date().toISOString();
  const signature = await account.signMessage({
    message: withdrawalAuthMessage(address, amountUsdc.toString(), issuedAt),
  });
  const res = await api("/treasury/wallet/withdrawals", {
    method: "POST",
    body: JSON.stringify({ address, amountUsdc, issuedAt, signature }),
  });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
}
async function position(account: typeof owner) {
  return (await (await api(`/treasury/wallet/${account.address}/position`)).json()) as {
    withdrawableUsdc: number | null; isOwner: boolean; owedToOthersUsdc: number | null; netDepositedUsdc: number;
  };
}
/** Deposits as an invited member, or as a bare address when `invited` is false. */
async function deposit(account: typeof owner, amountUsdc: number, invited = true) {
  if (invited) {
    const wallet = account.address.toLowerCase();
    await db.insert(operatorsTable).values({ wallet, treasuryId, role: "viewer" })
      .onConflictDoUpdate({ target: operatorsTable.wallet, set: { treasuryId } });
  }
  await db.insert(onchainTransfersTable).values({
    id: `t-${randomUUID()}`, treasuryId, direction: "deposit", wallet: account.address.toLowerCase(),
    amountUsdc, status: "confirmed", txHash: `0x${randomBytes(32).toString("hex")}`,
  });
}
const proposals = () =>
  db.select().from(treasuryProposalsTable).where(eq(treasuryProposalsTable.treasuryId, treasuryId));
const setMode = (mode: string) => db.insert(treasurySettingsTable).values({ id: treasuryId, mode });
const exit = () => api("/treasury/exit", { method: "POST" });
async function policy(status: string) {
  const id = `policy-${randomUUID()}`;
  await db.insert(policiesTable).values({
    id, treasuryId, name: "Balanced", summary: "s", sourceCommand: "c", rules: {} as never, status,
  });
  return id;
}

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
beforeEach(async () => {
  vi.clearAllMocks();
  settleRebalance.mockReset();
  planRebalanceLeg.mockReset();
  custody.ok = true;
  custody.usdc = 0;
  custody.uncredited = 0n;
  treasuryId = `test-exit-${randomUUID()}`;
  treasuryIds.push(treasuryId);
  // One owner wallet can own one treasury, so the previous test's is renamed.
  await db.update(treasuriesTable).set({ ownerWallet: `x${randomUUID()}` })
    .where(eq(treasuriesTable.ownerWallet, owner.address.toLowerCase()));
  await db.insert(treasuriesTable).values({ id: treasuryId, name: "t", ownerWallet: owner.address.toLowerCase() });
  await db.insert(treasuryStateTable).values({ id: treasuryId, usdcUnits: 100, lastUsdcPrice: 1 });
});
afterAll(async () => {
  await drainProposalSettlements();
  for (const id of treasuryIds) {
    await db.delete(operatorsTable).where(eq(operatorsTable.treasuryId, id));
    for (const table of [auditEventsTable, alertsTable, onchainTransfersTable, treasuryProposalsTable, policiesTable, agentActivitiesTable]) {
      await db.delete(table).where(eq(table.treasuryId, id));
    }
    for (const table of [securityControlsTable, treasurySettingsTable, treasuryStateTable, treasuriesTable]) {
      await db.delete(table).where(eq(table.id, id));
    }
  }
  await new Promise((r) => server.close(r));
});

describe("what each wallet may withdraw", () => {
  it("lets the owner withdraw profit, all of it, leaving only gas", async () => {
    await deposit(owner, 100, false);
    custody.usdc = 130;
    expect(await position(owner)).toMatchObject({ isOwner: true, withdrawableUsdc: 129.99, netDepositedUsdc: 100 });
    expect((await withdraw(owner, 129.99)).status).toBe(201);
    expect(sign).toHaveBeenCalledOnce();
    expect(await position(owner)).toMatchObject({ withdrawableUsdc: 0, netDepositedUsdc: 0 });
  });

  it("never lets the owner take what another depositor is owed", async () => {
    await deposit(owner, 100);
    await deposit(member, 50);
    custody.usdc = 170;
    expect(await position(owner)).toMatchObject({ withdrawableUsdc: 119.99, owedToOthersUsdc: 50 });
    const refused = await withdraw(owner, 120);
    expect(refused).toMatchObject({ status: 409 });
    expect(refused.error).toContain("50 USDC of that is owed to other depositors");
    expect(sign).not.toHaveBeenCalled();
    expect((await withdraw(owner, 119.99)).status).toBe(201);
    expect((await withdraw(member, 50)).status).toBe(201);
  });

  it("lets a lone owner withdraw what an exchange sent straight to the treasury", async () => {
    await db.insert(operatorsTable).values({ wallet: owner.address.toLowerCase(), treasuryId, role: "admin" })
      .onConflictDoUpdate({ target: operatorsTable.wallet, set: { treasuryId } });
    await deposit(member, 50, false);
    custody.usdc = 50;
    custody.uncredited = null;
    expect(await position(owner)).toMatchObject({ withdrawableUsdc: 49.99, owedToOthersUsdc: 0 });
    expect((await withdraw(owner, 49.99)).status).toBe(201);
  });

  it("still protects an outside deposit once anyone else is a member", async () => {
    const outsider = privateKeyToAccount(generatePrivateKey());
    await deposit(member, 10);
    await deposit(outsider, 50, false);
    custody.usdc = 70;
    expect((await position(owner)).withdrawableUsdc).toBe(9.99);
  });

  it("puts a loss on the owner before anyone else", async () => {
    await deposit(owner, 100);
    await deposit(member, 50);
    custody.usdc = 60;
    expect((await position(owner)).withdrawableUsdc).toBe(9.99);
    expect((await position(member)).withdrawableUsdc).toBe(50);
  });

  it("holds a member to its own deposit, however much profit there is", async () => {
    await deposit(member, 50);
    custody.usdc = 500;
    const refused = await withdraw(member, 50.01);
    expect(refused).toMatchObject({ status: 409 });
    expect(refused.error).toContain("only withdraw what it deposited");
  });

  it("gives a wallet with no deposit and no ownership nothing", async () => {
    custody.usdc = 500;
    expect((await position(member)).withdrawableUsdc).toBe(0);
    expect((await withdraw(member, 1)).status).toBe(409);
  });

  it("does not offer the owner a deposit that has landed but is not credited yet", async () => {
    await deposit(owner, 100);
    await deposit(member, 0.000001);
    custody.usdc = 180;
    custody.uncredited = 50_000_000n;
    expect((await position(owner)).withdrawableUsdc).toBeCloseTo(129.99, 4);
    expect((await withdraw(owner, 130)).status).toBe(409);
  });

  it("holds the owner to its own deposits while recent arrivals are unknown", async () => {
    await deposit(owner, 100);
    await deposit(member, 1);
    custody.usdc = 180;
    custody.uncredited = null;
    expect((await position(owner)).withdrawableUsdc).toBe(100);
    expect((await withdraw(owner, 101)).status).toBe(409);
    expect((await withdraw(owner, 100)).status).toBe(201);
  });

  it("sends nothing, and shows unknown rather than zero, when Arc cannot be read", async () => {
    await deposit(owner, 100);
    custody.ok = false;
    expect((await position(owner)).withdrawableUsdc).toBeNull();
    expect((await withdraw(owner, 1)).status).toBe(503);
    expect(sign).not.toHaveBeenCalled();
  });

  it("does not let two owner withdrawals at once spend the same balance", async () => {
    await deposit(owner, 100);
    await deposit(member, 50);
    custody.usdc = 150;
    const results = await Promise.all([withdraw(owner, 90), withdraw(owner, 91)]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(custody.usdc).toBeGreaterThanOrEqual(50);
  });
});

describe("exiting to USDC", () => {
  const sold = {
    kind: "settled",
    settlement: {
      txHash: `0x${"cd".repeat(32)}`, inputSymbol: "EURC", outputSymbol: "USDC", amountIn: "10",
      expectedOutput: "11", minOutput: "10.9", feeTier: 500, explorerUrl: "", realisedOutput: "11",
      realisedSlippagePct: 0, gasCostUsdc: "0.003", holdingsAfter: [],
    },
  };
  const sellWeth = {
    kind: "swap",
    leg: { input: ARC_TOKENS.WETH, output: ARC_TOKENS.USDC, amount: "1", amountBaseUnits: 1n, notionalUsd: 40 },
    outputHeldBefore: 0n,
  };

  it("sells every holding without further approval, and retires the policy", async () => {
    await setMode("managed");
    const active = await policy("active");
    await db.insert(treasuryProposalsTable).values({
      id: `waiting-${treasuryId}`, treasuryId, title: "w", summary: "s", status: "pending", action: "a",
      safetyChecks: [], command: "c", policyId: active,
    });
    settleRebalance.mockResolvedValue(sold);
    planRebalanceLeg.mockResolvedValueOnce(sellWeth).mockResolvedValue({ kind: "nothing-to-do", reason: "done" });

    expect((await exit()).status).toBe(202);
    await drainProposalSettlements();

    expect(settleRebalance).toHaveBeenCalledTimes(2);
    expect(settleRebalance.mock.calls.every((c) => c[1][0].symbol === "USDC" && c[1][0].percentage === 100)).toBe(true);
    const rows = await proposals();
    expect(rows.filter((p) => p.command === EXIT_COMMAND).map((p) => p.status)).toEqual(["executed", "executed"]);
    expect(rows.find((p) => p.id === `waiting-${treasuryId}`)!.status).toBe("rejected");
    const [row] = await db.select().from(policiesTable).where(eq(policiesTable.id, active));
    expect(row!.status).toBe("superseded");
  });

  it("stops between legs when the pause lands, and waits for an operator", async () => {
    await setMode("managed");
    settleRebalance.mockImplementation(async () => {
      await setEmergencyPause({ treasuryId, active: true, reason: "t", actorWallet: "w", actorRole: "guardian" });
      return sold;
    });
    planRebalanceLeg.mockResolvedValue(sellWeth);
    await exit();
    await drainProposalSettlements();
    expect(settleRebalance).toHaveBeenCalledOnce();
    expect((await proposals()).filter((p) => p.status === "pending")).toHaveLength(1);
  });

  it("stops when Safe mode is switched on, and when a new policy is approved", async () => {
    await setMode("managed");
    planRebalanceLeg.mockResolvedValue(sellWeth);
    settleRebalance.mockImplementation(async () => {
      await db.update(treasurySettingsTable).set({ mode: "safe" }).where(eq(treasurySettingsTable.id, treasuryId));
      return sold;
    });
    await exit();
    await drainProposalSettlements();
    expect(settleRebalance).toHaveBeenCalledOnce();

    await db.delete(treasuryProposalsTable).where(eq(treasuryProposalsTable.treasuryId, treasuryId));
    await db.update(treasurySettingsTable).set({ mode: "managed" }).where(eq(treasurySettingsTable.id, treasuryId));
    settleRebalance.mockImplementation(async () => {
      await policy("active");
      return sold;
    });
    await exit();
    await drainProposalSettlements();
    expect(settleRebalance).toHaveBeenCalledTimes(2);
    expect((await proposals()).map((p) => p.status)).toEqual(["executed"]);
  });

  it.each(["safe mode", "a pause", "a swap already settling"])("refuses during %s and sells nothing", async (state) => {
    await setMode(state === "safe mode" ? "safe" : "managed");
    if (state === "a pause") {
      await setEmergencyPause({ treasuryId, active: true, reason: "t", actorWallet: "w", actorRole: "guardian" });
    }
    if (state === "a swap already settling") {
      await db.insert(treasuryProposalsTable).values({
        id: `busy-${treasuryId}`, treasuryId, title: "w", summary: "s", status: "approved", action: "a",
        safetyChecks: [], command: "c",
      });
    }
    expect((await exit()).status).toBe(409);
    await drainProposalSettlements();
    expect(settleRebalance).not.toHaveBeenCalled();
  });

  it("starts one exit when two are requested at once", async () => {
    await setMode("managed");
    settleRebalance.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return sold;
    });
    planRebalanceLeg.mockResolvedValue({ kind: "nothing-to-do", reason: "done" });
    const statuses = (await Promise.all([exit(), exit()])).map((r) => r.status).sort();
    expect(statuses).toEqual([202, 409]);
    await drainProposalSettlements();
    expect(settleRebalance).toHaveBeenCalledOnce();
  });
});
