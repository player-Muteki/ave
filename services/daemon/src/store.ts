import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  EventSchema, editorFailure,
  type EventListener, type StudioEvent,
} from "@ave/contracts/native";
import { Staging } from "./staging.js";

type Row = { doc: string };

/** Native workstation journal, preferences and the process-wide writer lease. */
export class Store {
  readonly db: DatabaseSync;
  readonly staging: Staging;
  private readonly lease: DatabaseSync;
  private readonly listeners = new Set<EventListener>();
  private pending?: StudioEvent[];
  private publishing?: StudioEvent[];

  constructor(root: string) {
    this.lease = new DatabaseSync(join(root, "writer.sqlite"));
    try {
      this.lease.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    } catch {
      this.lease.close();
      editorFailure("WORKER_BUSY", "已有 AVE Daemon 在管理这个工作目录");
    }
    try {
      this.db = new DatabaseSync(join(root, "ave.sqlite"));
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS workstation (
          id INTEGER PRIMARY KEY CHECK(id=1), preferred_model TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL
        ) STRICT;
      `);
      this.staging = new Staging(root, this.db);
    } catch (error) {
      this.lease.close();
      throw error;
    }
  }

  close() {
    this.db.close();
    this.lease.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.pending) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    const events: StudioEvent[] = [];
    this.pending = events;
    let result: T;
    try {
      result = fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.pending = undefined;
    }
    if (this.publishing) {
      for (const event of events) this.publishing.push(event);
      return result;
    }
    this.publishing = events;
    try {
      for (const event of events) {
        for (const listener of [...this.listeners]) {
          if (!this.listeners.has(listener)) continue;
          try { listener(event); } catch { this.listeners.delete(listener); }
        }
      }
    } finally {
      this.publishing = undefined;
    }
    return result;
  }

  record(input: Omit<StudioEvent, "seq" | "at">) {
    this.transaction(() => {
      const envelope = { ...input, at: Date.now() };
      const seq = Number(this.db.prepare("INSERT INTO events(doc) VALUES(?)").run(JSON.stringify(envelope)).lastInsertRowid);
      this.pending!.push(EventSchema.parse({ ...envelope, seq }));
    });
  }

  subscribe(listener: EventListener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  events(afterSeq: number, limit = 256) {
    const rows = this.db.prepare("SELECT seq,doc FROM events WHERE seq>? ORDER BY seq LIMIT ?")
      .all(afterSeq, Math.min(512, Math.max(1, limit))) as (Row & { seq: number })[];
    return rows.map(row => EventSchema.parse({ ...JSON.parse(row.doc), seq: row.seq }));
  }

  latest() {
    return Number(this.db.prepare("SELECT IFNULL(MAX(seq),0) AS seq FROM events").get()!.seq);
  }

  get preferredModel() {
    const value = this.db.prepare("SELECT preferred_model FROM workstation WHERE id=1").get()?.preferred_model;
    return typeof value === "string" ? value : null;
  }

  set preferredModel(value: string | null) {
    this.db.prepare("INSERT INTO workstation(id, preferred_model) VALUES(1,?) " +
      "ON CONFLICT(id) DO UPDATE SET preferred_model=excluded.preferred_model").run(value);
  }

  nativeProjectName(id: string): string | undefined {
    const row = this.db.prepare("SELECT doc FROM native_projects WHERE id=?").get(id) as Row | undefined;
    if (!row) return undefined;
    const project = JSON.parse(row.doc) as { name?: unknown };
    return typeof project.name === "string" ? project.name : undefined;
  }
}
