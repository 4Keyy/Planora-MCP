import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Failure, type Json } from "./gateway.js";

export function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

export type Receipt = { id?: string; revision?: number; replayed?: boolean; count?: number };
type RecordRow = { fingerprint: string; receipt: string | null };

export class Journal {
  private db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS operations (" +
        "key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, receipt TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP)",
    );
  }

  lookup(scope: string, key: string, input?: Json): Receipt | undefined {
    const row = this.db
      .prepare("SELECT fingerprint, receipt FROM operations WHERE key=?")
      .get(digest([scope, key])) as RecordRow | undefined;
    if (!row) return;
    if (input && row.fingerprint !== digest(input)) throw new Failure("KEY_REUSED_WITH_DIFFERENT_INPUT");
    if (row.receipt === null)
      throw new Failure("IN_FLIGHT_OR_UNKNOWN", { key, inspectBeforeRetry: true }, true);
    return JSON.parse(row.receipt) as Receipt;
  }

  async run(scope: string, key: string, input: Json, execute: () => Promise<Receipt>) {
    const hash = digest([scope, key]);
    const inserted = this.db
      .prepare("INSERT OR IGNORE INTO operations(key,fingerprint) VALUES(?,?)")
      .run(hash, digest(input));
    if (!inserted.changes) {
      const existing = this.lookup(scope, key, input);
      if (!existing) throw new Failure("RETRY_LOOKUP");
      return { ...existing, replayed: true };
    }
    try {
      const receipt = await execute();
      this.db.prepare("UPDATE operations SET receipt=? WHERE key=?").run(JSON.stringify(receipt), hash);
      return receipt;
    } catch (error) {
      // Releasing the key is safe only when no mutation could have committed.
      if (error instanceof Failure && !error.uncertain)
        this.db.prepare("DELETE FROM operations WHERE key=?").run(hash);
      if (!(error instanceof Failure)) throw new Failure("UNKNOWN_WRITE_OUTCOME", { key }, true);
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}
