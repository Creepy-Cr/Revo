import { Router, type IRouter } from "express";
import healthRouter from "./health";
import treasuryRouter from "./treasury";
import chainRouter from "./chain";
import treasuryWalletRouter from "./treasury-wallet";
import treasuryCrosschainRouter from "./treasury-crosschain";
import treasurySwapRouter from "./treasury-swap";
import autoInvestRouter from "./auto-invest";
import connectionsRouter from "./connections";
import mcpRouter from "./mcp";
import authRouter from "./auth";
import securityRouter from "./security";

const router: IRouter = Router();

// Artifact deployments probe the service mount path before promotion.
router.get("/", (_req, res) => {
  res.status(200).json({ status: "ok", service: "revo-treasury-api" });
});

router.use(healthRouter);
router.use(authRouter);
router.use(connectionsRouter);
router.use(mcpRouter);
router.use(securityRouter);
router.use(treasuryWalletRouter);
router.use(treasuryCrosschainRouter);
router.use(treasurySwapRouter);
router.use(autoInvestRouter);
router.use(treasuryRouter);
router.use(chainRouter);

export default router;
