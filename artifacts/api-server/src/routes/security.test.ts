/**
 * Sign-in and tenant isolation, through the real app: real signatures, real
 * sessions, real database. Anyone may open a treasury, so every request here
 * is made by someone who has nothing to do with the treasury they aim at.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  alertsTable,
  authNoncesTable,
  db,
  operatorSessionsTable,
  operatorsTable,
  treasuriesTable,
} from "@workspace/db";
import app from "../app";
import { recordAudit } from "../lib/audit";
import { issueLoginNonce } from "../lib/auth";

let server: Server;
let base: string;
const wallets: string[] = [];
const treasuries: string[] = [];
const alerts: string[] = [];

function call(path: string, init: RequestInit & { cookie?: string } = {}) {
  const { cookie, ...rest } = init;
  return fetch(`${base}${path}`, {
    ...rest,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  });
}

async function signIn(account = privateKeyToAccount(generatePrivateKey()), before?: () => Promise<void>) {
  const address = account.address.toLowerCase();
  if (!wallets.includes(address)) wallets.push(address);
  const nonce = await call("/auth/nonce", { method: "POST", body: JSON.stringify({ address }) });
  const { message } = (await nonce.json()) as { message: string };
  await before?.();
  const signature = await account.signMessage({ message });
  const verified = await call("/auth/verify", { method: "POST", body: JSON.stringify({ address, signature }) });
  const body = (await verified.json()) as { treasuryId: string; role: string };
  if (verified.ok && !treasuries.includes(body.treasuryId)) treasuries.push(body.treasuryId);
  return { status: verified.status, cookie: verified.headers.get("set-cookie")?.split(";")[0] ?? "", address, signature, ...body };
}

beforeAll(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (alerts.length) await db.delete(alertsTable).where(inArray(alertsTable.id, alerts));
  await db.delete(operatorSessionsTable).where(inArray(operatorSessionsTable.wallet, wallets));
  await db.delete(authNoncesTable).where(inArray(authNoncesTable.wallet, wallets));
  await db.delete(operatorsTable).where(inArray(operatorsTable.wallet, wallets));
  if (treasuries.length) await db.delete(treasuriesTable).where(inArray(treasuriesTable.id, treasuries));
});

describe("sign-in", () => {
  it("gives every new wallet a treasury of its own", async () => {
    const [a, b] = [await signIn(), await signIn()];
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.role, b.role]).toEqual(["admin", "admin"]);
    expect(a.treasuryId).not.toBe(b.treasuryId);
  });

  it("opens the same treasury again for a returning wallet", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    expect((await signIn(account)).treasuryId).toBe((await signIn(account)).treasuryId);
  });

  it("refuses a signature by another wallet, and one already used", async () => {
    const first = await signIn();
    const replay = await call("/auth/verify", {
      method: "POST",
      body: JSON.stringify({ address: first.address, signature: first.signature }),
    });
    expect(replay.status).toBe(401);

    const victim = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    wallets.push(victim);
    const { message } = await issueLoginNonce(victim);
    const forged = await privateKeyToAccount(generatePrivateKey()).signMessage({ message });
    const res = await call("/auth/verify", {
      method: "POST",
      body: JSON.stringify({ address: victim, signature: forged }),
    });
    expect(res.status).toBe(401);
  });

  it("still signs in when a stranger keeps asking for challenges in that wallet's name", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const result = await signIn(account, async () => {
      for (let i = 0; i < 8; i += 1) await issueLoginNonce(account.address);
    });
    expect(result.status).toBe(200);
  });
});

describe("tenant isolation", () => {
  it("cannot claim a stranger's wallet, which would decide where they deposit", async () => {
    const attacker = await signIn();
    const victim = privateKeyToAccount(generatePrivateKey());
    const res = await call(`/treasury/operators/${victim.address}`, {
      method: "PUT",
      cookie: attacker.cookie,
      body: JSON.stringify({ role: "viewer" }),
    });
    expect(res.status).toBe(404);

    const signedIn = await signIn(victim);
    expect(signedIn.treasuryId).not.toBe(attacker.treasuryId);
    expect(signedIn.role).toBe("admin");
  });

  it("still changes the role of a member", async () => {
    const admin = await signIn();
    const member = await signIn();
    await db
      .update(operatorsTable)
      .set({ treasuryId: admin.treasuryId, role: "viewer" })
      .where(eq(operatorsTable.wallet, member.address));
    const res = await call(`/treasury/operators/${member.address}`, {
      method: "PUT",
      cookie: admin.cookie,
      body: JSON.stringify({ role: "approver" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ role: "approver" });
  });

  it("hides platform alerts and refused sign-ins from ordinary treasuries", async () => {
    const id = `alert-${randomUUID()}`;
    alerts.push(id);
    await db.insert(alertsTable).values({
      id, treasuryId: null, time: new Date(), severity: "critical", kind: "platform.test",
      title: "Platform alert", detail: "Internal detail",
    });
    const marker = `platform-${randomUUID()}`;
    await recordAudit({ action: "auth.login", result: "denied", reason: marker });

    const user = await signIn();
    const listed = await (await call("/treasury/security/alerts", { cookie: user.cookie })).text();
    expect(listed).not.toContain(id);

    const ack = await call(`/treasury/security/alerts/${id}/ack`, { method: "POST", cookie: user.cookie });
    expect(ack.status).toBe(404);
    const [row] = await db.select().from(alertsTable).where(eq(alertsTable.id, id));
    expect(row!.acknowledgedAt).toBeNull();

    const exported = (await (await call("/treasury/security/audit", { cookie: user.cookie })).json()) as {
      events: { action: string }[];
    };
    expect(JSON.stringify(exported)).not.toContain(marker);
    // Its own history is still there.
    expect(exported.events.map((event) => event.action)).toContain("auth.login");
  });

  it("serves nothing private without a session", async () => {
    for (const path of [
      "/treasury/dashboard", "/treasury/wallet", "/treasury/proposals", "/treasury/policies",
      "/treasury/security", "/treasury/security/audit", "/treasury/security/alerts",
      "/treasury/operators", "/treasury/auto-invest", "/treasury/agent/chat", "/treasury/crosschain",
      `/treasury/wallet/0x${"1".repeat(40)}/position`,
    ]) {
      expect((await call(path)).status, path).toBe(401);
    }
  });
});

describe("the request surface", () => {
  it("answers a malformed body as a client error and does not name its framework", async () => {
    const res = await call("/auth/nonce", { method: "POST", body: "{not json" });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-powered-by")).toBeNull();
  });

  it("refuses a signed-in write from another site", async () => {
    const user = await signIn();
    const res = await fetch(`${base}/treasury/security/pause`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: user.cookie, origin: "https://evil.example" },
      body: JSON.stringify({ active: true, reason: "forged request" }),
    });
    expect(res.status).toBe(403);
  });
});
