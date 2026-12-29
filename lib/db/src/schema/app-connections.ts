import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * An outside assistant (Claude or ChatGPT) an operator let into their treasury.
 *
 * One row lives through the whole connection: the approval code, the current
 * token pair and the disconnect. Only SHA-256 hashes of secrets are stored.
 */
export const appConnectionsTable = pgTable(
  "app_connections",
  {
    id: text("id").primaryKey(),
    wallet: text("wallet").notNull(),
    /** Key of the app in the server's fixed list. */
    clientId: text("client_id").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    codeHash: text("code_hash").notNull().unique(),
    codeChallenge: text("code_challenge").notNull(),
    codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }).notNull(),
    /** Null until the code has been exchanged. */
    accessHash: text("access_hash").unique(),
    accessExpiresAt: timestamp("access_expires_at", { withTimezone: true }),
    refreshHash: text("refresh_hash").unique(),
    refreshExpiresAt: timestamp("refresh_expires_at", { withTimezone: true }),
    /** The refresh token before this one. Its return means a token leaked. */
    previousRefreshHash: text("previous_refresh_hash").unique(),
    refreshedAt: timestamp("refreshed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [index("app_connections_wallet_idx").on(table.wallet)],
);

export type AppConnection = typeof appConnectionsTable.$inferSelect;
