import { randomUUID } from "node:crypto";
import { Router, type IRouter } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  DraftAutoInvestBody,
  DraftAutoInvestResponse,
  GetAutoInvestResponse,
  StartAutoInvestResponse,
  StopAutoInvestBody,
  StopAutoInvestResponse,
} from "@workspace/api-zod";
import {
  autoInvestStrategiesTable as strategies,
  db,
  treasuryProposalsTable,
  type AutoInvestStrategy,
} from "@workspace/db";
import { EXPLORER_URL } from "../lib/arc-chain";
import { auditSafe } from "../lib/audit";
import { requireFreshAuth, requireOperator } from "../lib/auth";
import { unitsOf } from "../lib/auto-invest/decide";
import { startStrategy, stopStrategy } from "../lib/auto-invest/engine";
import { compilerPrompt, normalizeCompiled, parseModelJson } from "../lib/auto-invest/rules";
import { llmGuard } from "../lib/llm-guard";
import { completeRulesJson } from "../lib/policy-llm";
import { logActivity } from "../lib/state";

const router: IRouter = Router();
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

async function overview(treasuryId: string) {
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

router.get("/treasury/auto-invest", requireOperator(), async (req, res): Promise<void> => {
  res.json(GetAutoInvestResponse.parse(await overview(req.operator!.treasuryId)));
});

const draftGuard = llmGuard({ scope: "Auto Invest", windowMs: 60_000, maxPerWindow: 4, maxConcurrent: 4 });

router.post("/treasury/auto-invest/draft", requireOperator(["strategist"]), draftGuard, async (req, res): Promise<void> => {
  const parsed = DraftAutoInvestBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Write what Auto Invest should do, in 4 to 600 characters." });
    return;
  }
  const treasuryId = req.operator!.treasuryId;
  let compiled;
  try {
    compiled = normalizeCompiled(parseModelJson(await completeRulesJson(compilerPrompt(), parsed.data.command)));
  } catch (error) {
    req.log.error({ err: error }, "Auto Invest compile failed");
    compiled = null;
  }
  if (!compiled) {
    res.status(502).json({ error: "The instruction could not be turned into rules. Nothing was changed. Try again." });
    return;
  }
  if (compiled.kind === "question") {
    res.status(422).json({ error: compiled.question, code: "needs_detail" });
    return;
  }
  const { name, summary, rules, adjustments } = compiled;
  await db.transaction(async (tx) => {
    // One draft at a time: turning on a forgotten one would be a surprise.
    await tx
      .update(strategies)
      .set({ status: "discarded" })
      .where(and(eq(strategies.treasuryId, treasuryId), eq(strategies.status, "draft")));
    await tx.insert(strategies).values({
      id: `auto-${randomUUID()}`, treasuryId, status: "draft", name, summary,
      sourceCommand: parsed.data.command, rules, adjustments, state: null,
    });
  });
  res.status(201).json(DraftAutoInvestResponse.parse(await overview(treasuryId)));
});

router.post(
  "/treasury/auto-invest/:strategyId/start",
  requireOperator(["admin"]),
  requireFreshAuth,
  async (req, res): Promise<void> => {
    const operator = req.operator!;
    const result = await startStrategy(operator.treasuryId, String(req.params.strategyId));
    if ("error" in result) {
      res.status(409).json({ error: result.error });
      return;
    }
    const { strategy } = result;
    await auditSafe({
      treasuryId: operator.treasuryId, action: "auto-invest.start", actorWallet: operator.wallet,
      actorRole: operator.role, sessionId: operator.sessionId, resourceId: strategy.id, result: "ok",
      detail: { rules: strategy.rules as unknown as Record<string, unknown> },
    });
    await logActivity(
      operator.treasuryId, "Auto Invest is on",
      `"${strategy.name}" may trade up to ${strategy.rules.budgetUsd} USDC by itself and stops at a ${strategy.rules.maxTotalLossPct}% loss.`,
      "verified",
    );
    res.json(StartAutoInvestResponse.parse(await overview(operator.treasuryId)));
  },
);

router.post("/treasury/auto-invest/stop", requireOperator(["approver", "guardian"]), async (req, res): Promise<void> => {
  const parsed = StopAutoInvestBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Say whether to sell the positions." });
    return;
  }
  const operator = req.operator!;
  // Guardians may always stop trading; selling is a trade and needs approval rights.
  if (parsed.data.sell && operator.role === "guardian") {
    res.status(403).json({ error: "A guardian can stop Auto Invest but not sell its positions." });
    return;
  }
  const stopped = await stopStrategy(operator.treasuryId, parsed.data.sell, "Turned off by an operator.");
  if (!stopped) {
    res.status(409).json({ error: "Auto Invest is not on." });
    return;
  }
  await auditSafe({
    treasuryId: operator.treasuryId, action: "auto-invest.stop", actorWallet: operator.wallet,
    actorRole: operator.role, sessionId: operator.sessionId, resourceId: stopped.id, result: "ok",
    detail: { sell: parsed.data.sell },
  });
  await logActivity(
    operator.treasuryId, parsed.data.sell ? "Auto Invest is selling out" : "Auto Invest is off",
    parsed.data.sell ? "Every position it opened is being sold into USDC." : "No further trades. Its tokens stay in the treasury.",
    "verified",
  );
  res.json(StopAutoInvestResponse.parse(await overview(operator.treasuryId)));
});

export default router;
