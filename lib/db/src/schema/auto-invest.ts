import {
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export type AutoInvestEntry =
  /** Buy on a fixed schedule. */
  | { kind: "schedule"; everyHours: number }
  /** Buy after a fall of `pct` from the highest price in the window. */
  | { kind: "dip"; pct: number; windowHours: number }
  /** Buy after a rise of `pct` from the lowest price in the window. */
  | { kind: "breakout"; pct: number; windowHours: number };

export interface AutoInvestAssetRule {
  symbol: string;
  entry: AutoInvestEntry;
  buyUsd: number;
  maxPositionUsd: number;
  takeProfitPct: number | null;
  /** Always set: no position is ever opened without a way out. */
  stopLossPct: number;
  trailingStopPct: number | null;
}

/** Compiled ONCE from the operator's words; the engine only ever reads this. */
export interface AutoInvestRules {
  budgetUsd: number;
  maxTotalLossPct: number;
  maxDailyLossPct: number;
  maxTradePct: number;
  maxBuysPerDay: number;
  assets: AutoInvestAssetRule[];
}

export interface AutoInvestPosition {
  /** Base units bought by this strategy and still held. */
  raw: string;
  costUsd: number;
  highUsd: number;
  lastBuyPriceUsd: number;
}

export interface AutoInvestState {
  cashUsd: number;
  positions: Record<string, AutoInvestPosition>;
  day: string;
  dayStartUsd: number;
  buysToday: number;
  lastBuyAt: Record<string, number>;
  /** No buying (or, after a refused sale, no retry) before this time. */
  buyAfter: Record<string, number>;
  sellAfter: Record<string, number>;
  /** When a held token first became impossible to price; null while all are priced. */
  blindSince: number | null;
  valueUsd: number;
  note: string;
}

/** One strategy per treasury may be live; the partial index enforces it. */
export const autoInvestStrategiesTable = pgTable(
  "auto_invest_strategies",
  {
    id: text("id").primaryKey(),
    treasuryId: text("treasury_id").notNull(),
    /** draft | active | stopping | stopped | discarded */
    status: text("status").notNull(),
    name: text("name").notNull(),
    summary: text("summary").notNull(),
    sourceCommand: text("source_command").notNull(),
    rules: jsonb("rules").$type<AutoInvestRules>().notNull(),
    /** What the server changed to keep the request inside its limits. */
    adjustments: jsonb("adjustments").$type<string[]>().notNull(),
    state: jsonb("state").$type<AutoInvestState | null>(),
    /** Bumped on every write, so a worker acting on an old read loses. */
    revision: integer("revision").notNull().default(0),
    stopReason: text("stop_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
  },
  (table) => [
    index("auto_invest_treasury_idx").on(table.treasuryId, table.createdAt),
    uniqueIndex("auto_invest_one_live_idx")
      .on(table.treasuryId)
      .where(sql`${table.status} in ('active', 'stopping')`),
  ],
);

export type AutoInvestStrategy = typeof autoInvestStrategiesTable.$inferSelect;

/** Observed reference prices, one per token per 5 minutes, kept for 8 days. */
export const priceSamplesTable = pgTable(
  "price_samples",
  {
    symbol: text("symbol").notNull(),
    time: timestamp("time", { withTimezone: true }).notNull(),
    usd: doublePrecision("usd").notNull(),
  },
  (table) => [primaryKey({ columns: [table.symbol, table.time] })],
);
