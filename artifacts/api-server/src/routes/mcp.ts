import { Router, type IRouter, type RequestHandler } from "express";
import { McpServer, createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";
import { SCOPE, appName, issuer, operatorForToken } from "../lib/app-connections";
import type { AuthContext, OperatorRole } from "../lib/auth";
import { autoInvestOverview, draftStrategy, turnOffAutoInvest } from "../lib/auto-invest/service";
import { llmGuard } from "../lib/llm-guard";
import { logger } from "../lib/logger";
import { computeDashboard } from "../lib/state";
import { draftGuard } from "./auto-invest";

/**
 * The treasury as an MCP server, for Claude and ChatGPT.
 *
 * An assistant can be talked into things by text it reads, so nothing here
 * moves money or lets money be moved: it can read, write a draft that a person
 * must turn on in Revo with a signature, and stop Auto Invest without selling.
 */
const DRAFT_TOOL = "draft_auto_invest";
const router: IRouter = Router();

const answer = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const mayAct = (operator: AuthContext, roles: OperatorRole[]) =>
  operator.role === "admin" || roles.includes(operator.role);

function treasuryServer(authInfo: AuthInfo | undefined): McpServer {
  const operator = authInfo?.extra?.operator as AuthContext | undefined;
  if (!authInfo || !operator) throw new Error("MCP request reached the server without an operator");
  const { treasuryId } = operator;
  const server = new McpServer(
    { name: "revo-treasury", title: "Revo Treasury", version: "1.0.0" },
    {
      instructions:
        "Revo holds real funds on Arc mainnet. You can read the treasury, write an Auto Invest draft, and turn Auto Invest off. " +
        `You cannot turn it on, trade, deposit or withdraw: the person does that at ${issuer()}/app. Never say a trade happened unless the data shows it, and never promise profit.`,
    },
  );

  server.registerTool(
    "get_portfolio",
    {
      title: "Get portfolio",
      description: "Balances held by the treasury, their value in US dollars, the operating mode and recent activity.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const d = await computeDashboard(treasuryId);
      return answer({
        totalValueUsd: d.totalValue,
        dayChangePct: d.dayChange,
        valuation: d.valuation,
        mode: d.status,
        network: d.network,
        holdings: d.allocations
          .filter((a) => a.units > 0)
          .map(({ symbol, name, units, value, percentage }) => ({ symbol, name, units, valueUsd: value, percentage })),
        recentActivity: d.activities.slice(0, 10).map(({ time, title, detail }) => ({ time, title, detail })),
      });
    },
  );

  server.registerTool(
    "get_auto_invest",
    {
      title: "Get Auto Invest",
      description: "The live Auto Invest strategy with its limits and results, the current draft, and recent trades.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => answer(await autoInvestOverview(treasuryId)),
  );

  server.registerTool(
    DRAFT_TOOL,
    {
      title: "Write an Auto Invest draft",
      description:
        "Turns the person's own instruction into Auto Invest rules and saves them as a draft, replacing any earlier draft. " +
        "Nothing trades until they review it and turn it on in Revo. Pass their words, with a budget in USDC; do not invent amounts.",
      inputSchema: z.object({ instruction: z.string().trim().min(4).max(600) }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ instruction }) => {
      if (!mayAct(operator, ["strategist"])) return refuse("This person's role cannot write Auto Invest drafts.");
      const result = await draftStrategy(treasuryId, instruction);
      if (result.kind === "failed") return refuse("The instruction could not be turned into rules. Nothing was changed.");
      if (result.kind === "question") return refuse(`More detail is needed. Ask the person: ${result.question}`);
      const { draft } = await autoInvestOverview(treasuryId);
      return answer({ draft, next: `Not running yet. The person can review it and turn it on at ${issuer()}/app under Auto Invest.` });
    },
  );

  server.registerTool(
    "stop_auto_invest",
    {
      title: "Turn Auto Invest off",
      description: "Stops all further automatic trading. Tokens it bought stay in the treasury; selling them is done in Revo.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (!mayAct(operator, ["approver", "guardian"])) return refuse("This person's role cannot turn Auto Invest off.");
      const stopped = await turnOffAutoInvest(operator, false, appName(authInfo.clientId));
      return answer({ stopped, note: stopped ? "Auto Invest is off." : "Auto Invest was not on." });
    },
  );
  return server;
}

const handler = toNodeHandler(
  createMcpHandler(({ authInfo }) => treasuryServer(authInfo), {
    responseMode: "json",
    onerror: (error) => logger.warn({ err: error }, "MCP request failed"),
  }),
);

/** Only a bearer token counts here. The website's session cookie never does. */
const requireConnection: RequestHandler = async (req, res, next) => {
  const token = /^Bearer ([A-Za-z0-9_-]{20,200})$/i.exec(req.headers.authorization ?? "")?.[1];
  const found = token ? await operatorForToken(token) : null;
  if (!token || !found) {
    res.setHeader(
      "WWW-Authenticate",
      `Bearer resource_metadata="${issuer()}/.well-known/oauth-protected-resource/api/mcp", scope="${SCOPE}"` +
        (token ? ', error="invalid_token", error_description="The connection has expired or was ended"' : ""),
    );
    res.status(401).json({ error: "Connect to Revo first." });
    return;
  }
  req.operator = found.operator;
  (req as typeof req & { auth?: AuthInfo }).auth = {
    token,
    clientId: found.clientId,
    scopes: [SCOPE],
    extra: { operator: found.operator },
  };
  next();
};

const mcpGuard = llmGuard({ scope: "assistant", windowMs: 60_000, maxPerWindow: 120, maxConcurrent: 20 });

/** Drafting costs a model call, so it shares the console's allowance. */
const guardDrafts: RequestHandler = (req, res, next) => {
  const body = req.body as { method?: unknown; params?: { name?: unknown } } | undefined;
  if (Array.isArray(body)) {
    res.status(400).json({ error: "Send one message at a time." });
    return;
  }
  if (body?.method === "tools/call" && body.params?.name === DRAFT_TOOL) {
    draftGuard(req, res, next);
    return;
  }
  next();
};

router.all("/mcp", requireConnection, mcpGuard, guardDrafts, async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  await handler(req, res, req.body);
});

export default router;
