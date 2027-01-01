import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Failure, type Json } from "./gateway.js";

export function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

type StepReceipt = { key: string; kind: string; id: string };
export type Receipt = {
  id?: string;
  revision?: number;
  replayed?: boolean;
  count?: number;
  kind?: string;
  items?: StepReceipt[];
};
type RecordRow = { fingerprint: string; receipt: string | null };

export class Journal {
  private db: DatabaseSync;
  private importLock?: DatabaseSync;
  private importing = false;
  constructor(private readonly file: string) {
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

  // A separate SQLite writer lock serializes validation + execution across local
  // clients while the main journal still commits each receipt independently.
  // It carries no business data and is released by SQLite if the process exits.
  async withImportLock<T>(execute: () => Promise<T>): Promise<T> {
    if (this.importing) throw new Failure("IMPORT_IN_PROGRESS");
    const lock = (this.importLock ??= new DatabaseSync(
      this.file === ":memory:" ? this.file : this.file + ".imports.sqlite",
    ));
    try {
      lock.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if ((e as { errcode?: number }).errcode === 5) throw new Failure("IMPORT_IN_PROGRESS");
      throw e;
    }
    this.importing = true;
    try {
      return await execute();
    } finally {
      this.importing = false;
      lock.exec("ROLLBACK");
    }
  }

  weekStatus(scope: string, previewId: string) {
    const batch = "week:" + previewId;
    const find = this.db.prepare("SELECT fingerprint, receipt FROM operations WHERE key=?");
    const read = (key: string) => find.get(digest([scope, key])) as RecordRow | undefined;
    const root = read(batch);
    if (!root) return { status: "unknown_key" };
    if (root.receipt !== null) {
      const completed = JSON.parse(root.receipt) as Receipt;
      return { status: "applied", count: completed.count, committed: completed.items };
    }
    const committed: StepReceipt[] = [];
    // At most 100 creates + 100 updates + 25 categories. A failure stops the sequence.
    let pendingKey: string | undefined;
    for (let i = 0; i < 225; i++) {
      const key = batch + ":" + i;
      const row = read(key);
      if (!row) break;
      if (row.receipt === null) {
        pendingKey = key;
        break;
      }
      const receipt = JSON.parse(row.receipt) as Receipt;
      if (receipt.id) committed.push({ key, kind: receipt.kind ?? "unknown", id: receipt.id });
    }
    return { status: "in_flight_or_unknown", committed, pendingKey, inspectBeforeRetry: true };
  }

  close() {
    this.importLock?.close();
    this.db.close();
  }
}
