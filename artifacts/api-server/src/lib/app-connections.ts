import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { appConnectionsTable as connections, db, operatorsTable } from "@workspace/db";
import { isOperatorRole, primaryOrigin, type AuthContext } from "./auth";

/**
 * OAuth 2.1 for assistants that connect to a treasury over MCP.
 *
 * The apps that may connect are fixed here, each with the exact addresses it
 * may be sent back to. "Registering" therefore stores nothing, no stranger can
 * put a familiar name on the approval screen, and a code can only ever be
 * delivered to Claude or ChatGPT themselves.
 */
const APPS: Record<string, { name: string; redirects: RegExp }> = {
  claude: {
    name: "Claude",
    redirects: /^https:\/\/claude\.(ai|com)\/api\/mcp\/auth_callback$/,
  },
  chatgpt: {
    name: "ChatGPT",
    redirects: /^https:\/\/chatgpt\.com\/(connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,128})$/,
  },
};

export const SCOPE = "treasury";
const CODE_TTL_MS = 2 * 60_000;
const ACCESS_TTL_MS = 60 * 60_000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
/** A refresh whose answer got lost may be repeated for this long. */
const REFRESH_RETRY_MS = 60_000;

export const issuer = (): string => primaryOrigin();
export const resourceUrl = (): string => `${issuer()}/api/mcp`;
export const appName = (clientId: string): string => APPS[clientId]?.name ?? "Unknown app";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const inFuture = (ms: number) => new Date(Date.now() + ms);

export class OAuthError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The app that owns every one of these addresses, or null. */
export function appForRedirects(uris: unknown): string | null {
  if (!Array.isArray(uris) || uris.length === 0) return null;
  const match = Object.entries(APPS).find(([, app]) =>
    uris.every((uri) => typeof uri === "string" && app.redirects.test(uri)),
  );
  return match?.[0] ?? null;
}

export interface ApprovalRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state?: string;
  resource?: string;
}

/** Where to send the browser back to. Throws before trusting any address that is not on the list. */
function returnTo(request: ApprovalRequest, params: Record<string, string>): string {
  const url = new URL(request.redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (request.state) url.searchParams.set("state", request.state);
  url.searchParams.set("iss", issuer());
  return url.toString();
}

function assertRequest(request: ApprovalRequest): void {
  if (!Object.hasOwn(APPS, request.clientId) || !APPS[request.clientId]!.redirects.test(request.redirectUri)) {
    throw new OAuthError("invalid_client", "This app may not connect to Revo.");
  }
  if (request.codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(request.codeChallenge)) {
    throw new OAuthError("invalid_request", "The app sent an incomplete request. Start again from the app.");
  }
  if (request.resource && request.resource !== resourceUrl()) {
    throw new OAuthError("invalid_target", "The app asked for a different service.");
  }
}

export function declineConnection(request: ApprovalRequest): string {
  assertRequest(request);
  return returnTo(request, { error: "access_denied" });
}

export async function approveConnection(
  wallet: string,
  request: ApprovalRequest,
): Promise<{ id: string; redirectTo: string }> {
  assertRequest(request);
  const id = `conn-${randomUUID()}`;
  const code = secret();
  await db.insert(connections).values({
    id,
    wallet,
    clientId: request.clientId,
    redirectUri: request.redirectUri,
    codeHash: hash(code),
    codeChallenge: request.codeChallenge,
    codeExpiresAt: inFuture(CODE_TTL_MS),
  });
  // Approvals the app never collected.
  await db
    .delete(connections)
    .where(and(isNull(connections.accessHash), sql`${connections.codeExpiresAt} < now() - interval '1 hour'`));
  return { id, redirectTo: returnTo(request, { code }) };
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function mint() {
  const access = secret();
  const refresh = secret();
  return {
    columns: {
      accessHash: hash(access),
      accessExpiresAt: inFuture(ACCESS_TTL_MS),
      refreshHash: hash(refresh),
      refreshExpiresAt: inFuture(REFRESH_TTL_MS),
      refreshedAt: new Date(),
    },
    response: {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: refresh,
      scope: SCOPE,
    } satisfies TokenResponse,
  };
}

async function revoke(id: string): Promise<void> {
  await db
    .update(connections)
    .set({ revokedAt: new Date() })
    .where(and(eq(connections.id, id), isNull(connections.revokedAt)));
}

const expired = () => new OAuthError("invalid_grant", "This connection has ended. Connect again.");

export async function exchangeCode(input: {
  code: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
}): Promise<TokenResponse> {
  const [row] = await db.select().from(connections).where(eq(connections.codeHash, hash(input.code)));
  if (!row || row.revokedAt) throw expired();
  const challenge = createHash("sha256").update(input.codeVerifier).digest("base64url");
  if (
    // A code that comes back after its use has been seen by someone else.
    row.accessHash ||
    challenge !== row.codeChallenge ||
    input.clientId !== row.clientId ||
    input.redirectUri !== row.redirectUri
  ) {
    await revoke(row.id);
    throw expired();
  }
  const { columns, response } = mint();
  const [claimed] = await db
    .update(connections)
    .set(columns)
    .where(
      and(
        eq(connections.id, row.id),
        isNull(connections.accessHash),
        isNull(connections.revokedAt),
        gt(connections.codeExpiresAt, new Date()),
      ),
    )
    .returning({ id: connections.id });
  if (!claimed) throw expired();
  return response;
}

export async function refreshTokens(refreshToken: string, clientId: string): Promise<TokenResponse> {
  const presented = hash(refreshToken);
  const [row] = await db
    .select()
    .from(connections)
    .where(or(eq(connections.refreshHash, presented), eq(connections.previousRefreshHash, presented)));
  if (!row || row.revokedAt || row.clientId !== clientId) throw expired();
  const isCurrent = row.refreshHash === presented;
  if (!isCurrent && Date.now() - row.refreshedAt!.getTime() > REFRESH_RETRY_MS) {
    await revoke(row.id);
    throw expired();
  }
  const { columns, response } = mint();
  const [rotated] = await db
    .update(connections)
    // On a retry the older token stays the previous one, so its window does not move.
    .set({ ...columns, ...(isCurrent ? { previousRefreshHash: presented } : { refreshedAt: row.refreshedAt }) })
    .where(
      and(
        eq(connections.id, row.id),
        eq(connections.refreshHash, row.refreshHash!),
        isNull(connections.revokedAt),
        gt(connections.refreshExpiresAt, new Date()),
      ),
    )
    .returning({ id: connections.id });
  if (!rotated) throw expired();
  return response;
}

const LAST_USED_REFRESH_MS = 5 * 60_000;

/**
 * Who a token acts for. Role and treasury are read fresh on every call, so an
 * operator who loses access takes their assistants with them.
 */
export async function operatorForToken(
  token: string,
): Promise<{ operator: AuthContext; clientId: string } | null> {
  const [row] = await db
    .select({
      id: connections.id,
      clientId: connections.clientId,
      lastUsedAt: connections.lastUsedAt,
      wallet: connections.wallet,
      role: operatorsTable.role,
      treasuryId: operatorsTable.treasuryId,
    })
    .from(connections)
    .innerJoin(operatorsTable, eq(operatorsTable.wallet, connections.wallet))
    .where(
      and(
        eq(connections.accessHash, hash(token)),
        isNull(connections.revokedAt),
        gt(connections.accessExpiresAt, new Date()),
      ),
    );
  if (!row || !isOperatorRole(row.role)) return null;
  if (Date.now() - (row.lastUsedAt?.getTime() ?? 0) > LAST_USED_REFRESH_MS) {
    await db.update(connections).set({ lastUsedAt: new Date() }).where(eq(connections.id, row.id));
  }
  return {
    clientId: row.clientId,
    operator: {
      wallet: row.wallet,
      role: row.role,
      treasuryId: row.treasuryId,
      sessionId: row.id,
      // Never recent: anything that asks for a fresh signature stays in the app.
      sessionCreatedAt: new Date(0),
    },
  };
}

export async function listConnections(wallet: string) {
  const rows = await db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.wallet, wallet),
        isNotNull(connections.accessHash),
        isNull(connections.revokedAt),
        gt(connections.refreshExpiresAt, new Date()),
      ),
    )
    .orderBy(desc(connections.createdAt))
    .limit(50);
  return rows.map((row) => ({
    id: row.id,
    app: appName(row.clientId),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  }));
}

export async function disconnect(wallet: string, id: string): Promise<string | null> {
  const [row] = await db
    .update(connections)
    .set({ revokedAt: new Date() })
    .where(and(eq(connections.id, id), eq(connections.wallet, wallet), isNull(connections.revokedAt)))
    .returning({ clientId: connections.clientId });
  return row ? appName(row.clientId) : null;
}
