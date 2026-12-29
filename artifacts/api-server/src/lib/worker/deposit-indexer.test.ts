/** Deposits made during a long outage must be credited, once each, in order. */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

const custody = `0x${"c".repeat(40)}`;
const sender = `0x${"d".repeat(40)}`;
const TIP = 20_000n;
const hashes = [`0x${randomUUID().replaceAll("-", "")}${"1".repeat(32)}`, `0x${randomUUID().replaceAll("-", "")}${"2".repeat(32)}`];
const deposits = [
  { block: 1_500n, hash: hashes[0]!, micro: 2_000_000n },
  { block: 18_500n, hash: hashes[1]!, micro: 3_000_000n },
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

const { db, agentActivitiesTable, alertsTable, onchainTransfersTable, treasuriesTable, treasuryStateTable, workerStateTable } =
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
  await db.delete(alertsTable).where(eq(alertsTable.treasuryId, id));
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
});

it("eases off when an endpoint refuses a wide range, and alerts only when no progress is made", async () => {
  const setCheckpoint = (lastScannedBlock: string) =>
    db.update(workerStateTable).set({ checkpoint: { lastScannedBlock } }).where(eq(workerStateTable.id, checkpointId));
  const read = async () => {
    const [row] = await db.select().from(workerStateTable).where(eq(workerStateTable.id, checkpointId));
    return (row!.checkpoint as { lastScannedBlock: string }).lastScannedBlock;
  };
  const alerts = () => db.select().from(alertsTable).where(eq(alertsTable.treasuryId, id));
  const refuse = new Error("ranges over 100 blocks are not supported");

  await setCheckpoint("0");
  chain.getLogs.mockClear();
  chain.getLogs.mockRejectedValueOnce(refuse);
  await depositIndexerJob.run(new AbortController().signal);
  const widths = chain.getLogs.mock.calls.map(([q]) => q.toBlock - q.fromBlock + 1n);
  expect(widths.slice(0, 3)).toEqual([9_000n, 900n, 9_000n]);
  expect(await read()).toBe(TIP.toString());

  // Some progress, then refused twice: resumes later without an alert.
  await setCheckpoint("0");
  chain.getLogs.mockResolvedValueOnce([]).mockRejectedValueOnce(refuse).mockRejectedValueOnce(refuse);
  await depositIndexerJob.run(new AbortController().signal);
  expect(await read()).toBe("9000");
  expect(await alerts()).toHaveLength(0);

  // No progress at all is a failure.
  chain.getLogs.mockRejectedValueOnce(refuse).mockRejectedValueOnce(refuse);
  await depositIndexerJob.run(new AbortController().signal);
  expect(await read()).toBe("9000");
  expect(await alerts()).toHaveLength(1);
}, 30_000);
