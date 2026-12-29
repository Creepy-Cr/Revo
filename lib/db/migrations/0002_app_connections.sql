-- Claude and ChatGPT connections. Only adds one table, which the previous
-- release ignores, so it can be rolled back to without touching data.

CREATE TABLE IF NOT EXISTS "app_connections" (
  "id" text PRIMARY KEY NOT NULL,
  "wallet" text NOT NULL,
  "client_id" text NOT NULL,
  "redirect_uri" text NOT NULL,
  "code_hash" text NOT NULL,
  "code_challenge" text NOT NULL,
  "code_expires_at" timestamp with time zone NOT NULL,
  "access_hash" text,
  "access_expires_at" timestamp with time zone,
  "refresh_hash" text,
  "refresh_expires_at" timestamp with time zone,
  "previous_refresh_hash" text,
  "refreshed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_used_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "app_connections_code_hash_unique" UNIQUE("code_hash"),
  CONSTRAINT "app_connections_access_hash_unique" UNIQUE("access_hash"),
  CONSTRAINT "app_connections_refresh_hash_unique" UNIQUE("refresh_hash"),
  CONSTRAINT "app_connections_previous_refresh_hash_unique" UNIQUE("previous_refresh_hash")
);

CREATE INDEX IF NOT EXISTS "app_connections_wallet_idx"
  ON "app_connections" USING btree ("wallet");

-- Row security with no policy: only the API's own role can read this table.
ALTER TABLE "app_connections" ENABLE ROW LEVEL SECURITY;
