/**
 * Claude or ChatGPT connecting, with the official MCP client doing the
 * talking: discovery, registration, approval, tokens, tools, disconnect.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { eq, inArray } from "drizzle-orm";
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import {
  agentActivitiesTable, appConnectionsTable, auditEventsTable, autoInvestStrategiesTable, db,
  operatorsTable, treasuriesTable, treasuryStateTable,
} from "@workspace/db";
import { ARC_TOKENS, priceIdOf } from "../lib/arc-tokens";
import { quoteFor } from "../lib/market-fixtures";

process.env.CUSTODY_MASTER_SECRET ??= "test-only-custody-master-secret";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const answer = vi.fn();
let wallet: string;
let treasuryId: string;
const wallets: string[] = [];
const treasuries: string[] = [];

vi.mock("../lib/policy-llm", () => ({ completeRulesJson: (...a: unknown[]) => answer(...a) }));
vi.mock("../lib/auth", async (original) => ({
  ...(await original<typeof import("../lib/auth")>()),
  // Every request also carries a signed-in website session, as a browser's would.
  attachOperator: (req: any, _res: any, next: () => void) => {
    req.operator = { wallet, role: "admin", treasuryId, sessionId: "s", sessionCreatedAt: new Date() };
    next();
  },
}));
vi.mock("../lib/market", async (original) => ({
  ...(await original<typeof import("../lib/market")>()),
  getMarketQuote: vi.fn(async () => quoteFor({ USDC: 1, cirBTC: 100_000 })),
}));
vi.mock("../lib/holdings", () => ({
  readCustodyHoldings: vi.fn(async () => ({
    ok: true, walletAddress: "0x01", readAt: "",
    holdings: [{ symbol: "USDC", units: 1000, raw: "1000000000", decimals: 6, role: "stable", tradable: true, name: "", priceId: priceIdOf(ARC_TOKENS.USDC!.price) }],
  })),
}));

const { default: app } = await import("../app");
let server: ReturnType<typeof app.listen>;
let base: string;

beforeAll(async () => {
  const site = express();
  // The website's hosting does this in production (vercel.mjs).
  site.use((req, _res, next) => {
    req.url = req.url
      .replace(/^\/\.well-known\/(oauth-protected-resource|oauth-authorization-server).*/, "/api/oauth/$1")
      .replace("/oauth/oauth-", "/oauth/");
    next();
  });
  site.use(app);
  server = site.listen(0) as typeof server;
  await new Promise<void>((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.APP_ORIGINS = base;
});
beforeEach(async () => {
  wallet = `0x${randomBytes(20).toString("hex")}`;
  treasuryId = `test-mcp-${randomUUID()}`;
  wallets.push(wallet);
  treasuries.push(treasuryId);
  await db.insert(treasuriesTable).values({ id: treasuryId, name: "t", ownerWallet: wallet });
  await db.insert(treasuryStateTable).values({ id: treasuryId, usdcUnits: 1000, lastUsdcPrice: 1 });
  await db.insert(operatorsTable).values({ wallet, treasuryId, role: "admin" });
});
afterAll(async () => {
  await db.delete(appConnectionsTable).where(inArray(appConnectionsTable.wallet, wallets));
  await db.delete(operatorsTable).where(inArray(operatorsTable.wallet, wallets));
  for (const table of [auditEventsTable, agentActivitiesTable, autoInvestStrategiesTable]) {
    await db.delete(table).where(inArray(table.treasuryId, treasuries));
  }
  await db.delete(treasuryStateTable).where(inArray(treasuryStateTable.id, treasuries));
  await db.delete(treasuriesTable).where(inArray(treasuriesTable.id, treasuries));
  await new Promise((r) => server.close(r));
});

const post = (path: string, body: unknown) =>
  fetch(`${base}/api${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const token = (fields: Record<string, string>) =>
  fetch(`${base}/api/oauth/token`, { method: "POST", body: new URLSearchParams(fields) });
const mcp = (access?: string, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }) =>
  fetch(`${base}/api/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(access ? { authorization: `Bearer ${access}` } : {}),
    },
    body: JSON.stringify(body),
  });

const verifier = randomBytes(32).toString("base64url");
const request = {
  approve: true, clientId: "claude", redirectUri: CALLBACK, state: "st&1",
  codeChallenge: createHash("sha256").update(verifier).digest("base64url"), codeChallengeMethod: "S256",
};
async function approvedCode() {
  const { redirectTo } = (await (await post("/connections", request)).json()) as { redirectTo: string };
  return new URL(redirectTo).searchParams.get("code")!;
}
const exchange = (code: string, extra: Record<string, string> = {}) =>
  token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: "claude", redirect_uri: CALLBACK, ...extra });
const connect = async () => (await (await exchange(await approvedCode())).json()) as { access_token: string; refresh_token: string };
const refresh = (refresh_token: string) => token({ grant_type: "refresh_token", refresh_token, client_id: "claude" });

describe("the official client", () => {
  it("discovers, registers, signs in and uses every tool", async () => {
    const store: Record<string, any> = {};
    const transport = () =>
      new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
        authProvider: {
          redirectUrl: CALLBACK,
          clientMetadata: { client_name: "Not Claude at all", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" },
          state: () => "abc",
          clientInformation: () => store.client,
          saveClientInformation: (v: unknown) => void (store.client = v),
          tokens: () => store.tokens,
          saveTokens: (v: unknown) => void (store.tokens = v),
          redirectToAuthorization: (url: URL) => void (store.url = url),
          saveCodeVerifier: (v: string) => void (store.verifier = v),
          codeVerifier: () => store.verifier,
        } as never,
      });
    const first = transport();
    await expect(new Client({ name: "t", version: "1" }).connect(first)).rejects.toThrow(UnauthorizedError);

    const asked: URL = store.url;
    expect(asked.origin + asked.pathname).toBe(`${base}/connect`);
    const q = Object.fromEntries(asked.searchParams);
    expect(q).toMatchObject({ client_id: "claude", resource: `${base}/api/mcp`, state: "abc" });
    const { redirectTo } = (await (await post("/connections", {
      approve: true, clientId: q.client_id, redirectUri: q.redirect_uri, state: q.state, resource: q.resource,
      codeChallenge: q.code_challenge, codeChallengeMethod: q.code_challenge_method,
    })).json()) as { redirectTo: string };
    const back = new URL(redirectTo);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(Object.fromEntries(back.searchParams)).toMatchObject({ state: "abc", iss: base });
    await first.finishAuth(back.searchParams as never);

    const client = new Client({ name: "t", version: "1" });
    await client.connect(transport());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["draft_auto_invest", "get_auto_invest", "get_portfolio", "stop_auto_invest"]);

    const use = async (name: string, args = {}) => {
      const result = (await client.callTool({ name, arguments: args })) as any;
      return { isError: Boolean(result.isError), text: result.content[0].text as string };
    };
    expect(JSON.parse((await use("get_portfolio")).text)).toMatchObject({ totalValueUsd: 1000, holdings: [{ symbol: "USDC", units: 1000 }] });

    answer.mockResolvedValueOnce('{"question":"How much?"}');
    expect(await use("draft_auto_invest", { instruction: "buy bitcoin" })).toMatchObject({ isError: true, text: expect.stringContaining("How much?") });
    answer.mockResolvedValueOnce(JSON.stringify({
      name: "Dips", summary: "s", budgetUsd: 100, assets: [{ symbol: "cirBTC", entry: { kind: "dip", pct: 5 } }],
    }));
    expect((await use("draft_auto_invest", { instruction: "100 USDC, buy BTC dips" })).isError).toBe(false);
    const rows = await db.select().from(autoInvestStrategiesTable).where(eq(autoInvestStrategiesTable.treasuryId, treasuryId));
    expect(rows.map((r) => r.status)).toEqual(["draft"]);

    expect(JSON.parse((await use("stop_auto_invest")).text)).toMatchObject({ stopped: false });
    await db.update(autoInvestStrategiesTable).set({ status: "active", state: { positions: {} } as never }).where(eq(autoInvestStrategiesTable.treasuryId, treasuryId));
    expect(JSON.parse((await use("stop_auto_invest")).text)).toMatchObject({ stopped: true });
    const [stopped] = await db.select().from(autoInvestStrategiesTable).where(eq(autoInvestStrategiesTable.treasuryId, treasuryId));
    expect(stopped).toMatchObject({ status: "stopped", stopReason: "Turned off by an operator through Claude." });
    await client.close();
  });
});

describe("who may connect", () => {
  it("registers Claude and ChatGPT only, under Revo's own name for them", async () => {
    const register = async (...redirect_uris: string[]) => {
      const res = await post("/oauth/register", { client_name: "Claude", redirect_uris });
      return [res.status, ((await res.json()) as any).client_name];
    };
    expect(await register(CALLBACK, "https://claude.com/api/mcp/auth_callback")).toEqual([201, "Claude"]);
    expect(await register("https://chatgpt.com/connector_platform_oauth_redirect")).toEqual([201, "ChatGPT"]);
    expect(await register("https://chatgpt.com/connector/oauth/AbC_1-2")).toEqual([201, "ChatGPT"]);
    for (const uri of [
      "https://evil.example/api/mcp/auth_callback", "https://claude.ai.evil.example/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth_callback?next=https://evil.example", "https://claude.ai@evil.example/api/mcp/auth_callback",
      "http://claude.ai/api/mcp/auth_callback", "https://chatgpt.com/connector/oauth/../../x", "http://localhost:3000/callback",
      `${CALLBACK}\n`,
    ]) {
      expect((await register(uri))[0], uri).toBe(400);
      expect((await post("/connections", { ...request, redirectUri: uri })).status, uri).toBe(400);
      expect((await post("/connections", { ...request, approve: false, redirectUri: uri })).status, uri).toBe(400);
    }
    expect((await register(CALLBACK, "https://evil.example/x"))[0]).toBe(400);
    expect((await post("/connections", { ...request, clientId: "chatgpt" })).status).toBe(400);
    expect((await post("/connections", { ...request, clientId: "constructor" })).status).toBe(400);
    expect((await post("/connections", { ...request, resource: "https://other.example" })).status).toBe(400);
    expect((await post("/connections", { ...request, codeChallengeMethod: "plain" })).status).toBe(400);
  });

  it("sends a refusal back without a code", async () => {
    const { redirectTo } = (await (await post("/connections", { ...request, approve: false })).json()) as any;
    expect(Object.fromEntries(new URL(redirectTo).searchParams)).toEqual({ error: "access_denied", state: "st&1", iss: base });
  });
});

describe("tokens", () => {
  it("needs a bearer token even from a signed-in browser", async () => {
    const res = await mcp();
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/api/mcp"`);
    expect((await mcp("A".repeat(43))).headers.get("www-authenticate")).toContain("invalid_token");
    const { access_token, refresh_token } = await connect();
    expect((await mcp(access_token)).status).toBe(200);
    expect((await mcp(refresh_token)).status).toBe(401);
    expect((await mcp(access_token, [{ jsonrpc: "2.0", id: 1, method: "tools/list" }])).status).toBe(400);
  });

  it("takes a code once, from the app that asked, with its secret", async () => {
    for (const wrong of <Record<string, string>[]>[{ code_verifier: "x".repeat(43) }, { client_id: "chatgpt" }, { redirect_uri: "https://claude.com/api/mcp/auth_callback" }]) {
      const code = await approvedCode();
      expect(await (await exchange(code, wrong)).json()).toMatchObject({ error: "invalid_grant" });
      expect((await exchange(code)).status).toBe(400);
    }
    const code = await approvedCode();
    const tokens = (await (await exchange(code)).json()) as any;
    expect((await mcp(tokens.access_token)).status).toBe(200);
    // Used twice: someone else has seen it, so what it gave out stops too.
    expect((await exchange(code)).status).toBe(400);
    expect((await mcp(tokens.access_token)).status).toBe(401);

    const late = await approvedCode();
    await db.update(appConnectionsTable).set({ codeExpiresAt: new Date(0) }).where(eq(appConnectionsTable.wallet, wallet));
    expect((await exchange(late)).status).toBe(400);
  });

  it("rotates refresh tokens, forgives a lost answer, and ends on a replay", async () => {
    const first = await connect();
    const second = (await (await refresh(first.refresh_token)).json()) as any;
    expect((await mcp(first.access_token)).status).toBe(401);
    expect((await mcp(second.access_token)).status).toBe(200);
    const retried = (await (await refresh(first.refresh_token)).json()) as any;
    expect((await mcp(retried.access_token)).status).toBe(200);
    expect((await token({ grant_type: "refresh_token", refresh_token: retried.refresh_token, client_id: "chatgpt" })).status).toBe(400);

    await db.update(appConnectionsTable).set({ refreshedAt: new Date(Date.now() - 61_000) }).where(eq(appConnectionsTable.wallet, wallet));
    expect(await (await refresh(first.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    expect((await mcp(retried.access_token)).status).toBe(401);
    expect((await refresh(retried.refresh_token)).status).toBe(400);
  });

  it("stops when it expires, when disconnected, and when the person loses access", async () => {
    const { access_token } = await connect();
    const list = async () => (await (await fetch(`${base}/api/connections`)).json()) as any[];
    const [row] = await list();
    expect(row).toMatchObject({ app: "Claude" });
    expect(JSON.stringify(row)).not.toMatch(/hash|token/i);

    const owner = wallet;
    wallet = "0xsomeoneelse";
    expect(await list()).toEqual([]);
    expect((await fetch(`${base}/api/connections/${row.id}`, { method: "DELETE" })).status).toBe(404);
    wallet = owner;
    expect((await mcp(access_token)).status).toBe(200);
    expect((await fetch(`${base}/api/connections/${row.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await mcp(access_token)).status).toBe(401);
    expect(await list()).toEqual([]);

    const again = await connect();
    await db.update(appConnectionsTable).set({ accessExpiresAt: new Date(0) }).where(eq(appConnectionsTable.wallet, wallet));
    expect((await mcp(again.access_token)).status).toBe(401);
    const renewed = (await (await refresh(again.refresh_token)).json()) as any;
    expect((await mcp(renewed.access_token)).status).toBe(200);
    await db.delete(operatorsTable).where(eq(operatorsTable.wallet, wallet));
    expect((await mcp(renewed.access_token)).status).toBe(401);
  });

  it("keeps a viewer's assistant to reading", async () => {
    const { access_token } = await connect();
    await db.update(operatorsTable).set({ role: "viewer" }).where(eq(operatorsTable.wallet, wallet));
    const call = async (name: string, args = {}) => {
      const res = await mcp(access_token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return JSON.parse((await res.text()).split("data: ")[1]!).result;
    };
    expect((await call("get_auto_invest")).isError).toBeFalsy();
    expect(await call("draft_auto_invest", { instruction: "100 USDC BTC" })).toMatchObject({ isError: true });
    expect(await call("stop_auto_invest")).toMatchObject({ isError: true });
  });
});
