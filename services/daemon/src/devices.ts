import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { editorFailure, DeviceSchema, type Auth, type Role, type Device, type Invitation } from "@ave/contracts";
import type { Store } from "./store.js";

export type Actor = { device: string; role: Role };
const LOCAL = "00000000-0000-0000-0000-000000000000";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const denied = () => editorFailure("UNAUTHENTICATED", "授权无效或配对码已失效");

export async function identityKey(root: string) {
  const file = join(root, "noise.key");
  const secret = await readFile(file).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    const secret = randomBytes(32);
    await writeFile(file, secret, { flag: "wx", mode: 0o600 });
    return secret;
  });
  if (secret.length !== 32) editorFailure("NEEDS_RECONCILIATION", "设备密钥无效");
  return secret;
}

export class Devices {
  private readonly pending = new Map<string, Pick<Invitation, "role" | "expiresAt">>();

  constructor(private readonly store: Store, private readonly onRevoke: (device: string) => void = () => {}) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('viewer','operator')), pairedAt INTEGER NOT NULL, lastSeen INTEGER NOT NULL
    ) STRICT;`);
  }

  invite(role: Device["role"]) {
    const ticket = randomBytes(32).toString("hex");
    const expiresAt = Date.now() + 120_000;
    this.pending.clear();
    this.pending.set(digest(ticket), { role, expiresAt });
    return { role, ticket, expiresAt };
  }

  authenticate(auth: Auth, localToken?: string): Actor {
    const { pair, token } = auth;
    if (localToken && !pair && timingSafeEqual(Buffer.from(token), Buffer.from(localToken))) {
      return { role: "owner", device: LOCAL };
    }
    const now = Date.now();
    const hash = digest(token);
    if (pair) {
      const invitation = this.pending.get(digest(pair.ticket));
      if (!invitation || invitation.expiresAt <= now) return denied();
      this.pending.delete(digest(pair.ticket));
      const device = randomUUID();
      const role = invitation.role;
      return this.store.transaction(() => {
        const result = this.store.db.prepare("INSERT OR IGNORE INTO devices VALUES(?,?,?,?,?,?)")
          .run(device, hash, pair.name, role, now, now);
        if (result.changes !== 1) return denied();
        this.changed();
        return { role, device };
      });
    }
    const device = this.store.db.prepare("UPDATE devices SET lastSeen=? WHERE digest=? RETURNING id,role")
      .get(now, hash) as Pick<Device, "id" | "role"> | undefined;
    if (!device) return denied();
    return { device: device.id, role: device.role };
  }

  private changed() {
    // Avoid putting device identity or its privileges into the shared project stream.
    this.store.record({ kind: "devices", project: LOCAL, ref: LOCAL });
  }

  isCurrent(actor: Actor): boolean {
    if (actor.device === LOCAL) return actor.role === "owner";
    return !!this.store.db.prepare("SELECT 1 FROM devices WHERE id=? AND role=?").get(actor.device, actor.role);
  }

  list() {
    return this.store.db.prepare("SELECT id,name,role,pairedAt,lastSeen FROM devices ORDER BY pairedAt DESC")
      .all().map(r => DeviceSchema.parse(r));
  }

  revoke(id: string) {
    this.store.transaction(() => {
      if (this.store.db.prepare("DELETE FROM devices WHERE id=?").run(id).changes !== 1)
        editorFailure("NOT_FOUND", "设备不存在");
      this.changed();
    });
    this.onRevoke(id);
  }
}
