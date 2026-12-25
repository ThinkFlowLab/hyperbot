/** Minimal surface used by the shutdown checkpoint; satisfied by node:sqlite DatabaseSync. */
export interface CheckpointTarget {
  prepare(sql: string): { get(...values: never[]): unknown };
}

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

/**
 * Fold the write-ahead log back into the database file and truncate it, so a stopped or paused
 * container leaves one durable file. Returns undefined when the checkpoint cannot run (for example
 * while another connection holds a read lock); the caller still closes the connection afterwards.
 */
export function checkpointWalTruncate(db: CheckpointTarget): WalCheckpointResult | undefined {
  try {
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
      { busy: number; log: number; checkpointed: number } | undefined;
    return row ? { busy: Number(row.busy), log: Number(row.log), checkpointed: Number(row.checkpointed) } : undefined;
  } catch {
    return undefined;
  }
}
