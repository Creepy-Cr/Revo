import { inArray } from "drizzle-orm";
import { autoInvestStrategiesTable, db } from "@workspace/db";
import { raiseAlert } from "../alerts";
import { LIVE, runStrategy, samplePrices } from "../auto-invest/engine";
import { getMarketQuote } from "../market";
import { assertWorkerLease, type WorkerJob } from "./index";

/** Looks at every live strategy once a minute. Prices are sampled even when none is live. */
export const autoInvestJob: WorkerJob = {
  name: "auto-invest",
  intervalMs: 60_000,
  run: async (signal) => {
    await samplePrices(await getMarketQuote());
    const live = await db
      .select({ treasuryId: autoInvestStrategiesTable.treasuryId })
      .from(autoInvestStrategiesTable)
      .where(inArray(autoInvestStrategiesTable.status, LIVE));
    const done: string[] = [];
    for (const { treasuryId } of live) {
      assertWorkerLease(signal);
      try {
        const summary = await runStrategy(treasuryId);
        if (summary) done.push(`${treasuryId}: ${summary}`);
      } catch (error) {
        assertWorkerLease(signal);
        await raiseAlert({
          treasuryId,
          severity: "critical",
          kind: "worker.auto-invest.failed",
          title: "Auto Invest could not run",
          detail: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
      }
    }
    return done.length ? done.join("; ") : undefined;
  },
};
