-- Auto Invest. Only adds: two tables and one nullable column. The previous
-- release ignores all three, so it can be rolled back to without touching data.

ALTER TABLE "treasury_proposals" ADD COLUMN IF NOT EXISTS "trade_order" jsonb;

CREATE TABLE IF NOT EXISTS "auto_invest_strategies" (
  "id" text PRIMARY KEY NOT NULL,
  "treasury_id" text NOT NULL,
  "status" text NOT NULL,
  "name" text NOT NULL,
  "summary" text NOT NULL,
  "source_command" text NOT NULL,
  "rules" jsonb NOT NULL,
  "adjustments" jsonb NOT NULL,
  "state" jsonb,
  "revision" integer DEFAULT 0 NOT NULL,
  "stop_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "activated_at" timestamp with time zone,
  "stopped_at" timestamp with time zone
);

CREATE INDEX IF NOT EXISTS "auto_invest_treasury_idx"
  ON "auto_invest_strategies" USING btree ("treasury_id", "created_at");

CREATE UNIQUE INDEX IF NOT EXISTS "auto_invest_one_live_idx"
  ON "auto_invest_strategies" USING btree ("treasury_id")
  WHERE "status" in ('active', 'stopping');

CREATE TABLE IF NOT EXISTS "price_samples" (
  "symbol" text NOT NULL,
  "time" timestamp with time zone NOT NULL,
  "usd" double precision NOT NULL,
  CONSTRAINT "price_samples_symbol_time_pk" PRIMARY KEY ("symbol", "time")
);
