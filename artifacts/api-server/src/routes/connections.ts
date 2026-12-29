import { Router, type IRouter, type RequestHandler } from "express";
import {
  ApproveConnectionBody,
  ApproveConnectionResponse,
  DisconnectAppResponse,
  ListConnectionsResponse,
} from "@workspace/api-zod";
import {
  OAuthError,
  SCOPE,
  appForRedirects,
  appName,
  approveConnection,
  declineConnection,
  disconnect,
  exchangeCode,
  issuer,
  listConnections,
  refreshTokens,
  resourceUrl,
} from "../lib/app-connections";
import { auditSafe } from "../lib/audit";
import { requireOperator } from "../lib/auth";
import { llmGuard } from "../lib/llm-guard";
import { logActivity } from "../lib/state";

const router: IRouter = Router();

// Claude and ChatGPT each call from a few shared addresses, so this only stops floods.
const oauthGuard = llmGuard({ scope: "connection", windowMs: 60_000, maxPerWindow: 600, maxConcurrent: 40 });
const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

router.get("/oauth/protected-resource", (_req, res) => {
  res.json({
    resource: resourceUrl(),
    resource_name: "Revo Treasury",
    authorization_servers: [issuer()],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
  });
});

router.get("/oauth/authorization-server", (_req, res) => {
  res.json({
    issuer: issuer(),
    authorization_endpoint: `${issuer()}/connect`,
    token_endpoint: `${issuer()}/api/oauth/token`,
    registration_endpoint: `${issuer()}/api/oauth/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  });
});

router.post("/oauth/register", oauthGuard, noStore, (req, res) => {
  const redirectUris = (req.body as { redirect_uris?: unknown } | undefined)?.redirect_uris;
  const clientId = appForRedirects(redirectUris);
  if (!clientId) {
    res.status(400).json({
      error: "invalid_redirect_uri",
      error_description: "Revo connects to Claude and ChatGPT only.",
    });
    return;
  }
  res.status(201).json({
    client_id: clientId,
    client_name: appName(clientId),
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: SCOPE,
  });
});

router.post("/oauth/token", oauthGuard, noStore, async (req, res): Promise<void> => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const field = (name: string): string => {
    const value = body[name];
    if (typeof value !== "string" || !value) throw new OAuthError("invalid_request", `${name} is required.`);
    return value;
  };
  try {
    if (body.resource !== undefined && body.resource !== resourceUrl()) {
      throw new OAuthError("invalid_target", "Unknown resource.");
    }
    switch (body.grant_type) {
      case "authorization_code":
        res.json(
          await exchangeCode({
            code: field("code"),
            codeVerifier: field("code_verifier"),
            clientId: field("client_id"),
            redirectUri: field("redirect_uri"),
          }),
        );
        return;
      case "refresh_token":
        res.json(await refreshTokens(field("refresh_token"), field("client_id")));
        return;
      default:
        throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
    }
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    res.status(400).json({ error: error.code, error_description: error.message });
  }
});

router.get("/connections", requireOperator(), async (req, res): Promise<void> => {
  res.json(ListConnectionsResponse.parse(await listConnections(req.operator!.wallet)));
});

router.post("/connections", requireOperator(), async (req, res): Promise<void> => {
  const parsed = ApproveConnectionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "The app sent an incomplete request. Start again from the app." });
    return;
  }
  const { approve, ...request } = parsed.data;
  const operator = req.operator!;
  try {
    if (!approve) {
      res.json(ApproveConnectionResponse.parse({ redirectTo: declineConnection(request) }));
      return;
    }
    const { id, redirectTo } = await approveConnection(operator.wallet, request);
    await auditSafe({
      treasuryId: operator.treasuryId, action: "connection.approve", actorWallet: operator.wallet,
      actorRole: operator.role, sessionId: operator.sessionId, resourceId: id, result: "ok",
      detail: { app: request.clientId },
    });
    await logActivity(
      operator.treasuryId, `${appName(request.clientId)} connected`,
      "It can read this treasury, write Auto Invest drafts and turn Auto Invest off. It cannot move money.",
      "verified",
    );
    res.json(ApproveConnectionResponse.parse({ redirectTo }));
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    res.status(400).json({ error: error.message });
  }
});

router.delete("/connections/:connectionId", requireOperator(), async (req, res): Promise<void> => {
  const operator = req.operator!;
  const id = String(req.params.connectionId);
  const app = await disconnect(operator.wallet, id);
  if (!app) {
    res.status(404).json({ error: "This connection has already ended." });
    return;
  }
  await auditSafe({
    treasuryId: operator.treasuryId, action: "connection.end", actorWallet: operator.wallet,
    actorRole: operator.role, sessionId: operator.sessionId, resourceId: id, result: "ok", detail: { app },
  });
  res.json(DisconnectAppResponse.parse(await listConnections(operator.wallet)));
});

export default router;
