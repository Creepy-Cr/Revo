import { Router, type IRouter } from "express";
import {
  DraftAutoInvestBody,
  DraftAutoInvestResponse,
  GetAutoInvestResponse,
  StartAutoInvestResponse,
  StopAutoInvestBody,
  StopAutoInvestResponse,
} from "@workspace/api-zod";
import { auditSafe } from "../lib/audit";
import { requireFreshAuth, requireOperator } from "../lib/auth";
import { startStrategy } from "../lib/auto-invest/engine";
import { autoInvestOverview, draftStrategy, turnOffAutoInvest } from "../lib/auto-invest/service";
import { llmGuard } from "../lib/llm-guard";
import { logActivity } from "../lib/state";

const router: IRouter = Router();
router.get("/treasury/auto-invest", requireOperator(), async (req, res): Promise<void> => {
  res.json(GetAutoInvestResponse.parse(await autoInvestOverview(req.operator!.treasuryId)));
});

/** Shared with the assistant endpoint, so one person has one allowance. */
export const draftGuard = llmGuard({ scope: "Auto Invest", windowMs: 60_000, maxPerWindow: 4, maxConcurrent: 4 });

router.post("/treasury/auto-invest/draft", requireOperator(["strategist"]), draftGuard, async (req, res): Promise<void> => {
  const parsed = DraftAutoInvestBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Write what Auto Invest should do, in 4 to 600 characters." });
    return;
  }
  const treasuryId = req.operator!.treasuryId;
  const result = await draftStrategy(treasuryId, parsed.data.command);
  if (result.kind === "failed") {
    res.status(502).json({ error: "The instruction could not be turned into rules. Nothing was changed. Try again." });
    return;
  }
  if (result.kind === "question") {
    res.status(422).json({ error: result.question, code: "needs_detail" });
    return;
  }
  res.status(201).json(DraftAutoInvestResponse.parse(await autoInvestOverview(treasuryId)));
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
    res.json(StartAutoInvestResponse.parse(await autoInvestOverview(operator.treasuryId)));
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
  if (!(await turnOffAutoInvest(operator, parsed.data.sell))) {
    res.status(409).json({ error: "Auto Invest is not on." });
    return;
  }
  res.json(StopAutoInvestResponse.parse(await autoInvestOverview(operator.treasuryId)));
});

export default router;
