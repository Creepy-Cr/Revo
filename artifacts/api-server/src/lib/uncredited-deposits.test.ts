import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, onchainTransfersTable, workerStateTable } from "@workspace/db";

const client = { getBlockNumber: vi.fn(), getLogs: vi.fn(), getTransactionReceipt: vi.fn() };
vi.mock("./arc-chain", async (original) => ({
  ...(await original<typeof import("./arc-chain")>()),
  arcPublicClient: () => client,
}));
const { uncreditedDepositsMicro } = await import("./uncredited-deposits");

const CUSTODY = "0x00000000000000000000000000000000000Ae919";
const MEMBER = "0x0000000000000000000000000000000000000009";
const treasuryId = `test-uncredited-${randomUUID()}`;
const hash = () => `0x${randomBytes(32).toString("hex")}`;
const checkpoint = (block: string | null) =>
  db.insert(workerStateTable)
    .values({ id: `deposit-indexer:${treasuryId}`, checkpoint: block ? { lastScannedBlock: block } : {} })
    .onConflictDoUpdate({ target: workerStateTable.id, set: { checkpoint: block ? { lastScannedBlock: block } : {} } });
const read = () => uncreditedDepositsMicro(db, treasuryId, CUSTODY);

beforeEach(async () => {
  vi.resetAllMocks();
  client.getBlockNumber.mockResolvedValue(1_060n);
  await checkpoint("1000");
});
afterAll(async () => {
  await db.delete(workerStateTable).where(eq(workerStateTable.id, `deposit-indexer:${treasuryId}`));
  await db.delete(onchainTransfersTable).where(eq(onchainTransfersTable.treasuryId, treasuryId));
});

describe("deposits that landed but are not credited", () => {
  it("counts new arrivals, but not credited ones or custody's own swaps", async () => {
    const [fresh, credited, swap] = [hash(), hash(), hash()];
    await db.insert(onchainTransfersTable).values({
      id: `t-${randomUUID()}`, treasuryId, direction: "deposit", wallet: MEMBER, amountUsdc: 7,
      status: "confirmed", txHash: credited,
    });
    client.getLogs.mockResolvedValue([
      { transactionHash: fresh, args: { value: 5_000_000n } },
      { transactionHash: credited, args: { value: 7_000_000n } },
      { transactionHash: swap, args: { value: 9_000_000n } },
    ]);
    client.getTransactionReceipt.mockImplementation(async ({ hash: h }: { hash: string }) => ({
      from: h === swap ? CUSTODY : MEMBER,
    }));
    expect(await read()).toBe(5_000_000n);
    expect(client.getLogs.mock.calls[0]![0]).toMatchObject({ fromBlock: 1_001n, toBlock: 1_060n });
  });

  it("answers unknown, never zero, when it cannot tell", async () => {
    client.getLogs.mockRejectedValue(new Error("rpc down"));
    expect(await read()).toBeNull();
    client.getBlockNumber.mockResolvedValue(5_000n);
    expect(await read()).toBeNull();
    await checkpoint(null);
    expect(await read()).toBeNull();
  });
});
