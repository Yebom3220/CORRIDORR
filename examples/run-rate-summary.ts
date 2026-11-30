// Compute the daily rate summary once (#595, RFC 0004 §3). The rate collector does
// this by itself every day; use this to backfill or to recompute one day.
//
//   DATABASE_URL=postgres://... pnpm rate:summary              # yesterday (UTC)
//   DATABASE_URL=postgres://... pnpm rate:summary 2026-11-29   # that day
//
//   STELLAR_NETWORK=testnet                  # which network the file publishes
//   RATE_SUMMARY_FILE=rate-summaries.json    # where it is written
//
// Running a day again replaces its rows. It reads and writes only the database.

import {
  PostgresRateHistoryStore,
  RATE_NETWORKS,
  migrate,
  summariseRateDay,
  utcDayString,
  writeRateSummaryFile,
  type RateNetwork,
} from "@corridor/engine";

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("✗ DATABASE_URL is required");
    process.exit(2);
  }
  const network = (process.env.STELLAR_NETWORK ?? "testnet") as RateNetwork;
  if (!RATE_NETWORKS.includes(network)) {
    console.error("✗ STELLAR_NETWORK must be testnet or public");
    process.exit(2);
  }
  const yesterday = utcDayString(Date.now() - 86_400_000);
  const day = process.argv[2] ?? yesterday;
  const path = process.env.RATE_SUMMARY_FILE?.trim() || "rate-summaries.json";

  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await migrate(pool);
    const store = new PostgresRateHistoryStore(pool);
    const { written, kept } = await summariseRateDay(store, day);
    console.log(
      `✓ ${day}: wrote ${written} summaries, kept ${kept} whose samples were pruned`,
    );
    // The file always ends at yesterday, so recomputing an old day does not rewind it.
    const published = await writeRateSummaryFile(store, { path, network, toDay: yesterday });
    console.log(`✓ ${path}: ${published} ${network} entries`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("✗", error instanceof Error ? error.message : error);
  process.exit(1);
});
