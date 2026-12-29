import { and, eq, inArray } from "drizzle-orm";
import { parseAbiItem, type Address } from "viem";
import { db, onchainTransfersTable, workerStateTable } from "@workspace/db";
import { USDC_ADDRESS, arcPublicClient } from "./arc-chain";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const transferEvent = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);
/** Same span the deposit indexer scans per run; further behind is "not known". */
const MAX_BLOCKS = 900n;

/**
 * USDC that has reached custody but that no depositor has been credited for.
 *
 * Between a deposit landing on Arc and the indexer recording it, the balance
 * is higher and the ledger does not say whose it is. Read as profit, someone
 * else's deposit would be the owner's to withdraw. So everything that arrived
 * since the indexer last looked is found here and set aside.
 *
 * Call this AFTER reading the balance it will be subtracted from. Null means
 * it could not be established, and the caller must not assume zero.
 */
export async function uncreditedDepositsMicro(
  executor: Tx | typeof db,
  treasuryId: string,
  custodyAddress: string,
): Promise<bigint | null> {
  const [state] = await executor
    .select({ checkpoint: workerStateTable.checkpoint })
    .from(workerStateTable)
    .where(eq(workerStateTable.id, `deposit-indexer:${treasuryId}`));
  const lastScanned = (state?.checkpoint as { lastScannedBlock?: string } | null | undefined)
    ?.lastScannedBlock;
  if (!lastScanned) return null;

  try {
    const client = arcPublicClient();
    const latest = await client.getBlockNumber();
    const fromBlock = BigInt(lastScanned) + 1n;
    if (latest < fromBlock) return 0n;
    if (latest - fromBlock >= MAX_BLOCKS) return null;
    const logs = await client.getLogs({
      address: USDC_ADDRESS,
      event: transferEvent,
      args: { to: custodyAddress as Address },
      fromBlock,
      toBlock: latest,
    });
    if (logs.length === 0) return 0n;

    const hashes = [...new Set(logs.map((log) => log.transactionHash.toLowerCase()))];
    const credited = new Set(
      (
        await executor
          .select({ txHash: onchainTransfersTable.txHash })
          .from(onchainTransfersTable)
          .where(
            and(
              eq(onchainTransfersTable.treasuryId, treasuryId),
              inArray(onchainTransfersTable.txHash, hashes),
            ),
          )
      ).map((row) => row.txHash),
    );
    let total = 0n;
    for (const hash of hashes) {
      if (credited.has(hash)) continue;
      const receipt = await client.getTransactionReceipt({ hash: hash as `0x${string}` });
      // Custody's own transaction: a swap paying out, not a deposit.
      if (receipt.from.toLowerCase() === custodyAddress.toLowerCase()) continue;
      for (const log of logs) {
        if (log.transactionHash.toLowerCase() === hash) total += log.args.value ?? 0n;
      }
    }
    return total;
  } catch {
    return null;
  }
}
