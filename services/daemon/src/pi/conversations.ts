import { randomUUID } from "node:crypto";
import {
  ConversationSchema, JobSchema, isVideoDelivery, MessageSchema, TurnSchema, editorFailure, terminal,
  type ChatMessage, type Prompt, type Turn,
} from "@ave/contracts";
import type { Store } from "../store.js";

type Row = { doc: string };

export class Conversations {
  constructor(private readonly store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS turns(
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
        branch TEXT NOT NULL, status TEXT NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS branch_turns ON turns(project, branch);
      CREATE TABLE IF NOT EXISTS messages(
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
        branch TEXT NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS branch_messages ON messages(project, branch);
      CREATE INDEX IF NOT EXISTS messages_by_turn ON messages(json_extract(doc,'$.turn'));
    `);
    // A Pi prompt can have non-idempotent tool calls. Never replay it blindly.
    for (const row of store.db.prepare("SELECT doc FROM turns WHERE status IN ('running','waiting','queued')").all() as Row[]) {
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

  get(id: string) {
    const row = this.store.db.prepare("SELECT doc FROM turns WHERE id=?").get(id) as Row | undefined;
    if (!row) editorFailure("NOT_FOUND", "没有这轮会话");
    return TurnSchema.parse(JSON.parse(row.doc));
  }

  set(value: Turn): Turn {
    const turn = TurnSchema.parse(value);
    const { project, branch, status, id } = turn;
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO turns VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, doc=excluded.doc`)
        .run(id, project, branch, status, JSON.stringify(turn));
      if (terminal(status)) {
        // An interrupted SSE stream or tool may never deliver its final event.
        this.store.db.prepare(`UPDATE messages SET doc=json_set(doc,'$.status',?)
          WHERE json_extract(doc,'$.turn')=? AND json_extract(doc,'$.status') IN ('running','waiting','queued')`)
          .run(status === "cancelled" ? "cancelled" : "failed", id);
      }
      this.store.record({
        kind: "conversation", project, branch, ref: id, status,
        summary: turn.error ?? (status === "waiting" ? "等待审批" : status === "succeeded" ? "本轮剪辑已结束" : undefined),
        notify: (terminal(status) || status === "waiting") && this.store.workspace(project).notify,
      });
    });
    return turn;
  }

  message(turn: Turn, entry: Omit<ChatMessage, "turn" | "id" | "at"> & { id?: string; at?: number }) {
    const message = MessageSchema.parse({ at: Date.now(), id: randomUUID(), ...entry, turn: turn.id });
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO messages VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc`)
        .run(message.id, turn.project, turn.branch, JSON.stringify(message));
      this.store.record({ kind: "conversation", project: turn.project, branch: turn.branch, ref: message.id });
    });
    return message;
  }

  private withDelivery(project: string, branch: string, message: ChatMessage) {
    if (message.kind !== "assistant" || message.preview || message.status !== "succeeded") return message;
    // Legacy replies sometimes contained only the export job UUID. Never trust
    // model text alone to identify readable media.
    const ids = message.text.match(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi);
    if (!ids) return message;
    for (const id of ids.slice(-8).reverse()) {
      const row = this.store.db.prepare("SELECT doc FROM jobs WHERE project=? AND id=?")
        .get(project, id.toLowerCase()) as Row | undefined;
      if (!row) continue;
      const job = JobSchema.parse(JSON.parse(row.doc));
      if (job.branch === branch && isVideoDelivery(job))
        return { ...message, preview: { delivery:true, job:job.id, revision:job.revision, version:job.version } };
    }
    return message;
  }

  page(project: string, branch: string, before?: string): ReturnType<typeof ConversationSchema.parse> {
    const latest = this.store.db.prepare("SELECT doc FROM turns WHERE project=? AND branch=? ORDER BY rowid DESC LIMIT 1")
      .get(project, branch) as Row | undefined;
    const rows = this.store.db.prepare(`SELECT doc FROM messages WHERE project=? AND branch=?
      AND (? IS NULL OR rowid < (SELECT rowid FROM messages WHERE id=? AND project=? AND branch=?))
      ORDER BY rowid DESC LIMIT 61`).all(project, branch, before ?? null, before ?? null, project, branch) as Row[];
    return ConversationSchema.parse({
      turn: latest ? JSON.parse(latest.doc) : null,
      messages: rows.slice(0, 60).reverse().map(r => this.withDelivery(project, branch, JSON.parse(r.doc))), more: rows.length > 60,
    });
  }
}
