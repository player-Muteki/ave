import { randomUUID } from "node:crypto";
import {
  ConversationSchema, MessageSchema, TurnSchema, editorFailure, terminal,
  type ChatMessage, type Prompt, type Turn,
} from "@ave/contracts/native";
import type { Store } from "../store.js";

type Row = { doc: string };

/** Durable native-candidate conversations; no legacy project/job lookup. */
export class Conversations {
  constructor(private readonly store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS native_turns(
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES native_projects(id),
        branch TEXT NOT NULL, status TEXT NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS native_turns_branch ON native_turns(project, branch);
      CREATE TABLE IF NOT EXISTS native_messages(
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES native_projects(id),
        branch TEXT NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS native_messages_branch ON native_messages(project, branch);
      CREATE INDEX IF NOT EXISTS native_messages_by_turn ON native_messages(json_extract(doc,'$.turn'));
    `);
    // A prompt with non-idempotent tool calls is never replayed after a crash.
    for (const row of store.db.prepare(
      "SELECT doc FROM native_turns WHERE status IN ('running','waiting','queued')",
    ).all() as Row[]) {
      this.set({ ...JSON.parse(row.doc), status: "failed", error: "会话因服务重启中断，请检查当前工程再继续" });
    }
  }

  begin(project: string, branch: string, input: Prompt) {
    return this.store.transaction(() => {
      const turn = this.set({ project, branch, id: randomUUID(), mode: input.mode, createdAt: Date.now(), status: "running" });
      this.message(turn, { kind: "user", text: input.text });
      return turn;
    });
  }

  find(id: string) {
    const row = this.store.db.prepare("SELECT doc FROM native_turns WHERE id=?").get(id) as Row | undefined;
    return row ? TurnSchema.parse(JSON.parse(row.doc)) : undefined;
  }

  get(id: string) {
    const turn = this.find(id);
    if (!turn) editorFailure("NOT_FOUND", "没有这轮会话");
    return turn;
  }

  set(value: Turn): Turn {
    const turn = TurnSchema.parse(value);
    const { project, branch, status, id } = turn;
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO native_turns VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, doc=excluded.doc`)
        .run(id, project, branch, status, JSON.stringify(turn));
      if (terminal(status)) {
        this.store.db.prepare(`UPDATE native_messages SET doc=json_set(doc,'$.status',?)
          WHERE json_extract(doc,'$.turn')=? AND json_extract(doc,'$.status') IN ('running','waiting','queued')`)
          .run(status === "cancelled" ? "cancelled" : "failed", id);
      }
      this.store.record({
        kind: "conversation", project, branch, ref: id, status,
        summary: turn.error ?? (status === "succeeded" ? "本轮剪辑已结束" : undefined),
        notify: false,
      });
    });
    return turn;
  }

  message(turn: Turn, entry: Omit<ChatMessage, "turn" | "id" | "at"> & { id?: string; at?: number }) {
    const message = MessageSchema.parse({ at: Date.now(), id: randomUUID(), ...entry, turn: turn.id });
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO native_messages VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc`)
        .run(message.id, turn.project, turn.branch, JSON.stringify(message));
      this.store.record({ kind: "conversation", project: turn.project, branch: turn.branch, ref: message.id });
    });
    return message;
  }

  page(project: string, branch: string, before?: string): ReturnType<typeof ConversationSchema.parse> {
    const latest = this.store.db.prepare(
      "SELECT doc FROM native_turns WHERE project=? AND branch=? ORDER BY rowid DESC LIMIT 1",
    ).get(project, branch) as Row | undefined;
    const rows = this.store.db.prepare(`SELECT doc FROM native_messages WHERE project=? AND branch=?
      AND (? IS NULL OR rowid < (SELECT rowid FROM native_messages WHERE id=? AND project=? AND branch=?))
      ORDER BY rowid DESC LIMIT 61`).all(project, branch, before ?? null, before ?? null, project, branch) as Row[];
    return ConversationSchema.parse({
      turn: latest ? JSON.parse(latest.doc) : null,
      messages: rows.slice(0, 60).reverse().map(row => JSON.parse(row.doc)),
      more: rows.length > 60,
    });
  }
}
