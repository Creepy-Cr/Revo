import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  autoInvestStrategiesTable as strategies,
  db,
  treasuryProposalsTable,
  type AutoInvestStrategy,
} from "@workspace/db";
import { EXPLORER_URL } from "../arc-chain";
import { auditSafe } from "../audit";
import type { AuthContext } from "../auth";
import { logger } from "../logger";
import { completeRulesJson } from "../policy-llm";
import { logActivity } from "../state";
import { unitsOf } from "./decide";
import { stopStrategy } from "./engine";
import { compilerPrompt, normalizeCompiled, parseModelJson } from "./rules";

/**
 * What people and connected assistants can both do with Auto Invest. Turning
 * it on is not here: that needs a fresh signature and lives in the route.
 */

const round = (n: number) => Math.round(n * 100) / 100;

function serialize(s: AutoInvestStrategy) {
  const { state, rules } = s;
  return {
    id: s.id,
    status: s.status,
    name: s.name,
    summary: s.summary,
    sourceCommand: s.sourceCommand,
    rules,
    adjustments: s.adjustments,
    note: state?.note ?? null,
    stopReason: s.stopReason,
    performance: state
      ? {
          valueUsd: round(state.valueUsd),
          cashUsd: round(state.cashUsd),
          profitUsd: round(state.valueUsd - rules.budgetUsd),
          profitPct: round(((state.valueUsd - rules.budgetUsd) / rules.budgetUsd) * 100),
          todayPct: round(((state.valueUsd - state.dayStartUsd) / state.dayStartUsd) * 100),
        }
      : null,
    positions: Object.entries(state?.positions ?? {}).map(([symbol, p]) => ({
      symbol,
      units: unitsOf(symbol, p.raw),
      costUsd: round(p.costUsd),
      averageUsd: p.costUsd / unitsOf(symbol, p.raw),
    })),
    createdAt: s.createdAt.toISOString(),
    activatedAt: s.activatedAt?.toISOString() ?? null,
    stoppedAt: s.stoppedAt?.toISOString() ?? null,
  };
}

export async function autoInvestOverview(treasuryId: string) {
  const rows = await db
    .select()
    .from(strategies)
    .where(eq(strategies.treasuryId, treasuryId))
    .orderBy(desc(strategies.createdAt))
    .limit(20);
  const live = rows.find((s) => s.status === "active" || s.status === "stopping") ?? null;
  const last = rows.filter((s) => s.stoppedAt).sort((a, b) => b.stoppedAt!.getTime() - a.stoppedAt!.getTime())[0] ?? null;
  const shown = live ?? last;
  const trades = shown
    ? await db
        .select()
        .from(treasuryProposalsTable)
        .where(
          and(
            eq(treasuryProposalsTable.treasuryId, treasuryId),
            sql`${treasuryProposalsTable.order}->>'strategyId' = ${shown.id}`,
          ),
        )
        .orderBy(desc(treasuryProposalsTable.createdAt))
        .limit(30)
    : [];
  return {
    live: live && serialize(live),
    draft: (() => {
      const draft = rows.find((s) => s.status === "draft");
      return draft ? serialize(draft) : null;
    })(),
    last: last && serialize(last),
    trades: trades.map((t) => ({
      id: t.id,
      side: t.order!.side,
      symbol: t.order!.symbol,
      action: t.action,
      reason: t.order!.reason,
      status: t.status === "executed" ? "done" : t.status === "rejected" ? "refused" : "settling",
      time: t.createdAt.toISOString(),
      explorerTxUrl: t.executionTxHash ? `${EXPLORER_URL}/tx/${t.executionTxHash}` : null,
    })),
  };
}

export type DraftResult = { kind: "drafted" } | { kind: "question"; question: string } | { kind: "failed" };

export async function draftStrategy(treasuryId: string, command: string): Promise<DraftResult> {
  let compiled;
  try {
    compiled = normalizeCompiled(parseModelJson(await completeRulesJson(compilerPrompt(), command)));
  } catch (error) {
    logger.error({ err: error }, "Auto Invest compile failed");
    compiled = null;
  }
  if (!compiled) return { kind: "failed" };
  if (compiled.kind === "question") return compiled;
  const { name, summary, rules, adjustments } = compiled;
  await db.transaction(async (tx) => {
    // One draft at a time: turning on a forgotten one would be a surprise.
    await tx
      .update(strategies)
      .set({ status: "discarded" })
      .where(and(eq(strategies.treasuryId, treasuryId), eq(strategies.status, "draft")));
    await tx.insert(strategies).values({
      id: `auto-${randomUUID()}`, treasuryId, status: "draft", name, summary,
      sourceCommand: command, rules, adjustments, state: null,
    });
  });
  return { kind: "drafted" };
}

/** False when Auto Invest was not on. `via` names a connected app acting for the operator. */
export async function turnOffAutoInvest(operator: AuthContext, sell: boolean, via?: string): Promise<boolean> {
  const stopped = await stopStrategy(
    operator.treasuryId, sell, via ? `Turned off by an operator through ${via}.` : "Turned off by an operator.",
  );
  if (!stopped) return false;
  await auditSafe({
    treasuryId: operator.treasuryId, action: "auto-invest.stop", actorWallet: operator.wallet,
    actorRole: operator.role, sessionId: operator.sessionId, resourceId: stopped.id, result: "ok",
    detail: { sell, ...(via ? { via } : {}) },
  });
  await logActivity(
    operator.treasuryId, sell ? "Auto Invest is selling out" : "Auto Invest is off",
    sell ? "Every position it opened is being sold into USDC." : "No further trades. Its tokens stay in the treasury.",
    "verified",
  );
  return true;
}
