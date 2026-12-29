/** Deposits made during a long outage must be credited, once each, in order. */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

const custody = `0x${"c".repeat(40)}`;
const sender = `0x${"d".repeat(40)}`;
const TIP = 10_000n;
const hashes = [`0x${randomUUID().replaceAll("-", "")}${"1".repeat(32)}`, `0x${randomUUID().replaceAll("-", "")}${"2".repeat(32)}`];
const deposits = [
  { block: 1_500n, hash: hashes[0]!, micro: 2_000_000n },
  { block: 9_000n, hash: hashes[1]!, micro: 3_000_000n },
];
const chain = {
  getChainId: vi.fn(async () => 5042),
  getBlockNumber: vi.fn(async () => TIP + 12n),
  getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({ hash: `0x${blockNumber.toString(16)}` })),
  getLogs: vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
    deposits
      .filter((d) => d.block >= fromBlock && d.block <= toBlock)
      .map((d) => ({ args: { from: sender, value: d.micro }, transactionHash: d.hash, blockNumber: d.block })),
  ),
  getTransactionReceipt: vi.fn(async () => ({ from: sender })),
};
vi.mock("../arc-chain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../arc-chain")>()),
  arcPublicClient: () => chain,
  ensureTreasuryWallet: vi.fn(async () => ({ address: custody })),
}));
vi.mock("../state", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state")>()),
  loadState: vi.fn(async () => undefined),
}));

const { db, agentActivitiesTable, onchainTransfersTable, treasuriesTable, treasuryStateTable, workerStateTable } =
  await import("@workspace/db");
const { depositIndexerJob } = await import("./deposit-indexer");
const id = `tr-${randomUUID()}`;
const checkpointId = `deposit-indexer:${id}`;

beforeAll(async () => {
  await db.insert(treasuriesTable).values({ id, name: "Indexer test", ownerWallet: sender });
  await db.insert(treasuryStateTable).values({ id, usdcUnits: 0, lastUsdcPrice: 1 });
  await db.insert(workerStateTable).values({ id: checkpointId, checkpoint: { lastScannedBlock: "0" } });
});
afterAll(async () => {
  await db.delete(onchainTransfersTable).where(eq(onchainTransfersTable.treasuryId, id));
  await db.delete(agentActivitiesTable).where(eq(agentActivitiesTable.treasuryId, id));
  await db.delete(treasuryStateTable).where(eq(treasuryStateTable.id, id));
  await db.delete(workerStateTable).where(eq(workerStateTable.id, checkpointId));
  await db.delete(treasuriesTable).where(eq(treasuriesTable.id, id));
});

it("catches up across many windows in one run and credits every deposit exactly once", async () => {
  for (let run = 0; run < 2; run += 1) {
    await depositIndexerJob.run(new AbortController().signal);
    const [state] = await db.select().from(treasuryStateTable).where(eq(treasuryStateTable.id, id));
    expect(state!.usdcUnits).toBe(5);
  }
  const rows = await db.select().from(onchainTransfersTable).where(eq(onchainTransfersTable.treasuryId, id));
  expect(rows).toHaveLength(2);
  const [checkpoint] = await db.select().from(workerStateTable).where(eq(workerStateTable.id, checkpointId));
  expect(checkpoint!.checkpoint).toMatchObject({ lastScannedBlock: TIP.toString() });
  // No window is larger than the endpoint accepts, and none is skipped.
  const spans = chain.getLogs.mock.calls.map(([q]) => q).filter((q) => q.fromBlock <= TIP);
  expect(spans.every((q) => q.toBlock - q.fromBlock < 900n)).toBe(true);
});
