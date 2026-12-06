import React, { useEffect, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import { Modal } from "./Modal.js";

interface ProjectItem {
  projectId: string;
  title: string;
}

interface CreatedInvitation {
  invitationId: string;
  token: string;
  expiresAt: string;
  role: "viewer" | "operator";
  projectIds: string[];
  pairingUri: string;
}

export function buildPairingUri(wsUrl: string, invitationId: string, token: string): string {
  return `ave-pair://v1?ws=${encodeURIComponent(wsUrl)}&inv=${encodeURIComponent(invitationId)}&tok=${encodeURIComponent(token)}`;
}

export function RemoteDevicesDialog({
  open,
  onClose,
  client,
  wsUrl,
  projects,
  activeProjectId,
}: {
  open: boolean;
  onClose: () => void;
  client: AveClient | null;
  wsUrl: string;
  projects: readonly ProjectItem[];
  activeProjectId: string | null;
}) {
  const [role, setRole] = useState<"viewer" | "operator">("operator");
  const [ttlSeconds, setTtlSeconds] = useState<number>(300);
  const [selectedProjects, setSelectedProjects] = useState<string[]>(() =>
    activeProjectId ? [activeProjectId] : [],
  );
  const [invitation, setInvitation] = useState<CreatedInvitation | null>(null);
  const [revokeDeviceId, setRevokeDeviceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    const validIds = new Set(projects.map((p) => p.projectId));
    setSelectedProjects((prev) => {
      const kept = prev.filter((id) => validIds.has(id));
      if (kept.length > 0) return kept;
      return activeProjectId && validIds.has(activeProjectId) ? [activeProjectId] : [];
    });
    setNowMs(Date.now());
    setError(null);
    setMessage(null);
  }, [open, activeProjectId, projects]);

  useEffect(() => {
    if (!open || !invitation) return;
    const expiresMs = Date.parse(invitation.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      setNowMs(Date.now());
      return;
    }
    const timer = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= expiresMs) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [open, invitation]);

  const toggleProject = (projectId: string) => {
    setSelectedProjects((prev) =>
      prev.includes(projectId)
        ? prev.filter((id) => id !== projectId)
        : [...prev, projectId],
    );
  };

  const handleCreateInvitation = async () => {
    if (!client) {
      setError("桌面 daemon 尚未连接");
      return;
    }
    if (selectedProjects.length === 0) {
      setError("请至少选择一个授权项目");
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const created = await client.call<{
        invitationId: string;
        token: string;
        expiresAt: string;
      }>("video.v1.create_invitation", {
        role,
        projectIds: selectedProjects,
        ttlSeconds,
      });
      setInvitation({
        invitationId: created.invitationId,
        token: created.token,
        expiresAt: created.expiresAt,
        role,
        projectIds: [...selectedProjects],
        pairingUri: buildPairingUri(wsUrl, created.invitationId, created.token),
      });
      setNowMs(Date.now());
      setMessage("已生成一次性配对邀请（不含 ownerToken）");
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成邀请失败");
    } finally {
      setBusy(false);
    }
  };

  const handleCopyUri = async () => {
    if (!invitation) return;
    try {
      await navigator.clipboard.writeText(invitation.pairingUri);
      setMessage("配对链接已复制到剪贴板");
    } catch {
      setError("无法自动复制，请手动选择上方链接");
    }
  };

  const handleRevokeDevice = async () => {
    const trimmed = revokeDeviceId.trim();
    if (!client || !trimmed) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await client.call("video.v1.revoke_device", { deviceId: trimmed });
      setRevokeDeviceId("");
      setMessage(`已撤销设备 ${trimmed} 并断开其活跃会话`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "撤销设备失败");
    } finally {
      setBusy(false);
    }
  };

  const expiresMs = invitation ? Date.parse(invitation.expiresAt) : Number.NaN;
  const remainingSec =
    invitation && Number.isFinite(expiresMs)
      ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000))
      : 0;

  return (
    <Modal open={open} title="远程监督设备" onClose={onClose}>
      <div className="ave-remote-devices" style={{ display: "grid", gap: 14 }}>
        <p className="ave-muted" style={{ margin: 0, fontSize: 12 }}>
          使用一次性配对邀请连接移动端，无需暴露桌面 ownerToken。仅限受信局域网直连，邀请使用一次或到期后立即失效。
        </p>

        <section style={{ display: "grid", gap: 8 }}>
          <strong>生成一次性配对邀请</strong>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
            <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <span>角色</span>
              <select
                value={role}
                onChange={(e) => setRole(e.target.value as "viewer" | "operator")}
                disabled={busy}
              >
                <option value="operator">operator（审片 / 审批 / 取消任务）</option>
                <option value="viewer">viewer（仅只读查看与校验下载）</option>
              </select>
            </label>
            <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <span>有效期</span>
              <select
                value={ttlSeconds}
                onChange={(e) => setTtlSeconds(Number(e.target.value))}
                disabled={busy}
              >
                <option value={60}>60 秒</option>
                <option value={300}>5 分钟</option>
                <option value={900}>15 分钟</option>
              </select>
            </label>
          </div>

          <div style={{ display: "grid", gap: 4 }}>
            <span style={{ fontSize: 12 }}>授权项目范围（最小权限）</span>
            {projects.length === 0 ? (
              <span className="ave-muted" style={{ fontSize: 12 }}>暂无可授权项目</span>
            ) : (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {projects.map((p) => (
                  <label key={p.projectId} style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={selectedProjects.includes(p.projectId)}
                      onChange={() => toggleProject(p.projectId)}
                      disabled={busy}
                    />
                    <span>{p.title}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <div>
            <button
              type="button"
              onClick={() => void handleCreateInvitation()}
              disabled={busy || !client || selectedProjects.length === 0}
            >
              生成一次性配对码
            </button>
          </div>

          {invitation && (
            <div style={{ display: "grid", gap: 6, padding: 10, border: "1px solid var(--border-subtle, #333)", borderRadius: 6 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                <span>角色：{invitation.role} · 授权 {invitation.projectIds.length} 个项目</span>
                <span>{remainingSec > 0 ? `剩余 ${remainingSec} 秒` : "已过期"}</span>
              </div>
              <textarea
                readOnly
                rows={3}
                value={invitation.pairingUri}
                style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 11, width: "100%" }}
              />
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="ghost"
                  disabled={remainingSec <= 0}
                  onClick={() => void handleCopyUri()}
                >
                  复制配对链接
                </button>
                <button type="button" className="ghost" onClick={() => setInvitation(null)}>
                  清除显示
                </button>
              </div>
            </div>
          )}
        </section>

        <section style={{ display: "grid", gap: 8 }}>
          <strong>立即撤销已配对设备</strong>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="text"
              value={revokeDeviceId}
              onChange={(e) => setRevokeDeviceId(e.target.value)}
              placeholder="输入要撤销的 Device ID"
              style={{ flex: 1 }}
              disabled={busy}
            />
            <button
              type="button"
              className="ghost"
              onClick={() => void handleRevokeDevice()}
              disabled={busy || !client || !revokeDeviceId.trim()}
            >
              立即撤销
            </button>
          </div>
        </section>

        {message && <p style={{ margin: 0, fontSize: 12 }}>{message}</p>}
        {error && <p style={{ margin: 0, fontSize: 12, color: "var(--danger, #e5484d)" }}>{error}</p>}
      </div>
    </Modal>
  );
}
