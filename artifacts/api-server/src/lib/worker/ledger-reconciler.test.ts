import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import {
  auditEventsTable,
  db,
  onchainTransfersTable,
  treasuriesTable,
  treasuryProposalsTable,
  treasuryStateTable,
  workerStateTable,
} from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Address } from "viem";
import { ARC_TOKENS } from "../arc-tokens";

const readCustodyHoldings = vi.fn();
const raiseAlert = vi.fn();
const setEmergencyPause = vi.fn();
const getTransferRecoveryStatus = vi.fn();
const getConfirmedReceipt = vi.fn();
const getMarketQuote = vi.fn();

vi.mock("../holdings", () => ({ readCustodyHoldings }));
vi.mock("../alerts", () => ({ raiseAlert }));
vi.mock("../security-controls", () => ({ setEmergencyPause }));
vi.mock("../market", () => ({ getMarketQuote, referencePriceFor: vi.fn() }));
vi.mock("../arc-chain", async (original) => ({
  ...(await original<typeof import("../arc-chain")>()),
  getTransferRecoveryStatus,
  getConfirmedReceipt,
}));

const { recordAudit } = await import("../audit");
const { REBALANCE_SIGNED_AUDIT_ACTION } = await import("../custody-policy");
const { processTreasury } = await import("./ledger-reconciler");

const WALLET = "0x0000000000000000000000000000000000000001" as Address;
const POOL = "0x0000000000000000000000000000000000000002" as Address;
const transferAbi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
const usd = (n: number) => BigInt(Math.round(n * 1e6));
const treasuryIds: string[] = [];
let treasuryId: string;

/** Base units by symbol; anything not named is a real zero balance. */
function holdings(raw: Record<string, bigint>) {
  return {
    ok: true,
    walletAddress: WALLET,
    readAt: new Date().toISOString(),
    holdings: Object.values(ARC_TOKENS).map((t) => ({
      symbol: t.symbol,
      decimals: t.decimals,
      raw: (raw[t.symbol] ?? 0n).toString(),
    })),
  };
}

function transferLog(symbol: string, from: Address, to: Address, value: bigint) {
  return {
    address: ARC_TOKENS[symbol]!.address,
    topics: encodeEventTopics({ abi: transferAbi, eventName: "Transfer", args: { from, to } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  };
}

/** A confirmed swap: `sold` leaves custody, `bought` arrives, gas is 0.003 USDC. */
function swapReceipt(sold: [string, bigint], bought: [string, bigint]) {
  return {
    status: "success",
    gasUsed: 150_000n,
    effectiveGasPrice: 20_000_000_000n,
    logs: [transferLog(sold[0], WALLET, POOL, sold[1]), transferLog(bought[0], POOL, WALLET, bought[1])],
  };
}

async function addSwap(status: string, hash = `0x${randomBytes(32).toString("hex")}`) {
  await db.insert(treasuryProposalsTable).values({
    id: `test-${randomUUID()}`,
    treasuryId,
    title: "t",
    summary: "s",
    status,
    action: "a",
    safetyChecks: [],
    command: "c",
    executionTxHash: hash,
  });
  return hash;
}

async function setLedger(usdc: number) {
  await db.update(treasuryStateTable).set({ usdcUnits: usdc }).where(eq(treasuryStateTable.id, treasuryId));
}

async function checkpoint() {
  const [row] = await db
    .select()
    .from(workerStateTable)
    .where(eq(workerStateTable.id, `ledger-reconciler:${treasuryId}`));
  return row?.checkpoint as { discrepancy?: string | null; checkedAt?: string } | undefined;
}

const run = () => processTreasury(treasuryId, new AbortController().signal, 0);

beforeEach(async () => {
  vi.resetAllMocks();
  treasuryId = `test-ledger-reconciler-${randomUUID()}`;
  treasuryIds.push(treasuryId);
  await db.insert(treasuriesTable).values({
    id: treasuryId,
    name: "Ledger reconciler test",
    ownerWallet: `0x${randomUUID().replace(/-/g, "")}`,
  });
  await db.execute(sql`
    INSERT INTO treasury_state (id, usdc_units, last_usdc_price)
    VALUES (${treasuryId}, 100, 1)
  `);
  setEmergencyPause.mockResolvedValue({});
});

afterAll(async () => {
  for (const id of treasuryIds) {
    await db.delete(workerStateTable).where(eq(workerStateTable.id, `ledger-reconciler:${id}`));
    await db.delete(onchainTransfersTable).where(eq(onchainTransfersTable.treasuryId, id));
    await db.delete(treasuryProposalsTable).where(eq(treasuryProposalsTable.treasuryId, id));
    await db.delete(auditEventsTable).where(eq(auditEventsTable.treasuryId, id));
    await db.delete(treasuryStateTable).where(eq(treasuryStateTable.id, id));
    await db.delete(treasuriesTable).where(eq(treasuriesTable.id, id));
  }
});

describe("ledger reconciler", () => {
  it("never treats a price move as missing money, and never asks for a price", async () => {
    // 10,000 USDC deposited, 1,600 of it swapped into cirBTC. What cirBTC is
    // worth today changes nothing about what custody should hold.
    await setLedger(10_000);
    await addSwap("executed");
    getTransferRecoveryStatus.mockResolvedValue("success");
    getConfirmedReceipt.mockResolvedValue(swapReceipt(["USDC", usd(1_600)], ["cirBTC", 2_000_000n]));
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(8_399.99), cirBTC: 2_000_000n }));

    expect(await run()).toBe("Ledger and custody balances reconcile");
    expect(setEmergencyPause).not.toHaveBeenCalled();
    expect(raiseAlert).not.toHaveBeenCalled();
    expect(getMarketQuote).not.toHaveBeenCalled();
  });

  it("does not read a profitable round trip as a discrepancy", async () => {
    const buy = await addSwap("executed");
    await addSwap("executed");
    getTransferRecoveryStatus.mockResolvedValue("success");
    getConfirmedReceipt.mockImplementation(async (hash: string) =>
      hash === buy
        ? swapReceipt(["USDC", usd(50)], ["cirBTC", 60_000n])
        : swapReceipt(["cirBTC", 60_000n], ["USDC", usd(70)]),
    );
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(119.98) }));

    expect(await run()).toBe("Ledger and custody balances reconcile");
  });

  it("pauses when a risk token really leaves custody", async () => {
    await addSwap("executed");
    getTransferRecoveryStatus.mockResolvedValue("success");
    getConfirmedReceipt.mockResolvedValue(swapReceipt(["USDC", usd(10)], ["EURC", usd(9)]));
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(90), EURC: usd(4) }));
    await run();

    expect(setEmergencyPause).toHaveBeenCalledOnce();
    expect(setEmergencyPause.mock.calls[0]![0].reason).toContain("5 EURC missing");
  });

  it("pauses and alerts once for a repeated shortfall", async () => {
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(90) }));
    await run();
    await run();

    expect(setEmergencyPause).toHaveBeenCalledOnce();
    expect(setEmergencyPause.mock.calls[0]![0]).toMatchObject({
      active: true,
      actorWallet: "system",
      actorRole: "system",
      reason: "Ledger reconciliation found 10 USDC missing from custody (USDC: expected 100, on-chain 90).",
    });
    expect(raiseAlert).toHaveBeenCalledOnce();
    expect(raiseAlert.mock.calls[0]![0]).toMatchObject({
      severity: "critical", kind: "ledger.chain-mismatch",
    });
  });

  it("does not re-pause a reviewed shortfall over small change, but does when it grows", async () => {
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(90) }));
    await run();
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(89.99) }));
    await run();
    expect(setEmergencyPause).toHaveBeenCalledOnce();

    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(80) }));
    await run();
    expect(setEmergencyPause).toHaveBeenCalledTimes(2);
  });

  it("catches a slow drain made of steps each inside the tolerance", async () => {
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(90) }));
    await run();
    for (const left of [89.4, 88.8]) {
      readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(left) }));
      await run();
    }
    expect(setEmergencyPause).toHaveBeenCalledTimes(2);
  });

  it("does not pause on a lagging balance that a second read corrects", async () => {
    readCustodyHoldings
      .mockResolvedValueOnce(holdings({ USDC: usd(50) }))
      .mockResolvedValueOnce(holdings({ USDC: usd(50) }))
      .mockResolvedValue(holdings({ USDC: usd(100) }));

    expect(await run()).toBe("Ledger and custody balances reconcile");
    expect(setEmergencyPause).not.toHaveBeenCalled();
  });

  it.each(["pending", "unknown"])("stays idle while a swap is %s", async (status) => {
    await addSwap("approved");
    getTransferRecoveryStatus.mockResolvedValue(status);
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(50) }));

    expect(await run()).toContain("idle");
    expect(setEmergencyPause).not.toHaveBeenCalled();
    expect(await checkpoint()).toBeUndefined();
  });

  it("stays idle when a node has lost the receipt of a swap that confirmed", async () => {
    await addSwap("executed");
    getTransferRecoveryStatus.mockResolvedValue("missing");
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(50) }));

    expect(await run()).toContain("idle");
    expect(setEmergencyPause).not.toHaveBeenCalled();
  });

  it("still catches a loss when a swap was signed but never reached Arc", async () => {
    await addSwap("approved");
    getTransferRecoveryStatus.mockResolvedValue("missing");
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(50) }));
    await run();
    expect(setEmergencyPause).toHaveBeenCalledOnce();
  });

  it("counts a signed swap that only the audit chain still names", async () => {
    await recordAudit({
      treasuryId,
      action: REBALANCE_SIGNED_AUDIT_ACTION,
      actorRole: "system",
      result: "ok",
      detail: { txHash: `0x${randomBytes(32).toString("hex")}` },
    });
    getTransferRecoveryStatus.mockResolvedValue("success");
    getConfirmedReceipt.mockResolvedValue(swapReceipt(["USDC", usd(40)], ["EURC", usd(36)]));
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(60), EURC: usd(36) }));

    expect(await run()).toBe("Ledger and custody balances reconcile");
  });

  it("reads each confirmed swap's receipt only once", async () => {
    await addSwap("executed");
    getTransferRecoveryStatus.mockResolvedValue("success");
    getConfirmedReceipt.mockResolvedValue(swapReceipt(["USDC", usd(40)], ["EURC", usd(36)]));
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(60), EURC: usd(36) }));
    await run();
    await run();
    expect(getConfirmedReceipt).toHaveBeenCalledOnce();
  });

  it.each([
    ["signed", `0x${randomBytes(32).toString("hex")}`],
    ["not yet signed", null],
  ])("does not call a reserved withdrawal (%s) still in custody a surplus", async (_label, txHash) => {
    await setLedger(70);
    await db.insert(onchainTransfersTable).values({
      id: `test-${randomUUID()}`, treasuryId, direction: "withdrawal", wallet: WALLET,
      amountUsdc: 30, status: "pending", txHash,
    });
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(100) }));

    expect(await run()).toBe("Ledger and custody balances reconcile");
  });

  it("stays idle when the books change while they are being read", async () => {
    readCustodyHoldings
      .mockResolvedValueOnce(holdings({ USDC: usd(100) }))
      .mockImplementationOnce(async () => {
        await setLedger(60);
        return holdings({ USDC: usd(50) });
      });
    expect(await run()).toContain("books changed");
    expect(setEmergencyPause).not.toHaveBeenCalled();
  });

  it("warns only for an on-chain surplus", async () => {
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(105) }));
    await run();
    await run();

    expect(setEmergencyPause).not.toHaveBeenCalled();
    expect(raiseAlert).toHaveBeenCalledOnce();
    expect(raiseAlert).toHaveBeenCalledWith(expect.objectContaining({
      severity: "warning", kind: "ledger.chain-mismatch",
    }));
  });

  it("does nothing when the RPC read fails", async () => {
    readCustodyHoldings.mockResolvedValue({
      ok: false, walletAddress: null, holdings: [], error: "RPC down", readAt: new Date().toISOString(),
    });
    await run();

    expect(setEmergencyPause).not.toHaveBeenCalled();
    expect(raiseAlert).not.toHaveBeenCalled();
    expect(await checkpoint()).toBeUndefined();
  });

  it("absorbs gas and writes a healthy checkpoint", async () => {
    readCustodyHoldings.mockResolvedValue(holdings({ USDC: usd(99.5) }));
    await run();

    expect(await checkpoint()).toMatchObject({ discrepancy: null, checkedAt: expect.any(String) });
    expect(raiseAlert).not.toHaveBeenCalled();
  });
});
