import React, { useCallback, useMemo, useRef, useState } from "react";
import type {
  AssetMetadata,
  ProjectSnapshot,
  SourceAsset,
} from "@ave/contracts";
import { Icon } from "./Icon.js";
import {
  deriveProjectHealth,
  describeAssetMeta,
  formatBytes,
  type ProjectHealthBucket,
} from "../workbench-state.js";

interface ProjectItem {
  projectId: string;
  title: string;
  revision: string;
}

interface ProjectRailProps {
  inspector?: React.ReactNode;
  mode?: "ai" | "manual";
  onOpenSettings?: () => void;
  onOpenPanel?: (tab: "approvals" | "jobs" | "models") => void;
  conversationId?: string;
  onSelectConversation?: (id: string) => void;
  onCreateConversation?: () => void;
  creatingProject?: boolean;
  creatingConversation?: boolean;
  onOpenWorkspace?: () => void;
  canOpenWorkspace?: boolean;
  width: number | undefined;
  focused: boolean;
  onFocus: () => void;
  connected: boolean;
  status: string;
  projects: ProjectItem[];
  snapshot: ProjectSnapshot | null;
  newTitle: string;
  onNewTitleChange: (value: string) => void;
  onCreateProject: () => void;
  onSelectProject: (projectId: string) => void;
  selectedAssetId: string;
  onSelectAsset: (assetId: string) => void;
  thumbnails?: Record<string, string>;
  assetMetadataMap: Record<string, AssetMetadata>;
  uploading: boolean;
  uploadProgress: string;
  onUploadFile: (file: File | undefined) => void;
  onAnalyzeCuts: () => void;
  onAnalyzeWaveform: () => void;
  analyzingMedia: boolean;
}

// Asset cards mounted per page in the bin; 载入更多 appends another page.
const RAIL_PAGE = 200;

const HEALTH_LABEL: Record<ProjectHealthBucket, string> = {
  needs_input: "待审批确认",
  failed: "存在失败任务",
  running: "后台处理中",
  attention: "有待审片成片",
  done: "空闲就绪",
};

// Memoised so that an unrelated studio update (a streamed event, a snapshot poll
// whose asset list is unchanged) reconciles only the cards that really changed.
// `onSelect` must stay identity-stable; the parent routes it through a ref.
const AssetCard = React.memo(function AssetCard({
  asset,
  metadata,
  thumbnail,
  selected,
  onSelect,
}: {
  asset: SourceAsset;
  metadata: AssetMetadata | undefined;
  thumbnail?: string;
  selected: boolean;
  onSelect: (assetId: string) => void;
}) {
  const info = describeAssetMeta(asset, metadata);
  const tags: string[] = [];
  if (info.width && info.height) tags.push(`${info.width}×${info.height}`);
  if (info.fps) tags.push(`${info.fps}fps`);
  if (info.durationSec !== null) tags.push(`${info.durationSec.toFixed(2)}s`);
  if (info.videoCodec) tags.push(info.videoCodec);
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={`ave-asset-card ${selected ? "selected" : ""}`}
      onClick={() => onSelect(asset.assetId)}
    >
      <span className="ave-asset-poster">
        {thumbnail ? (
          <img src={thumbnail} alt="" loading="lazy" />
        ) : (
          <Icon name="film" />
        )}
      </span>
      <span className="ave-asset-info">
        <span className="ave-asset-card-name">{asset.displayName}</span>
        <div className="ave-asset-card-meta">
          <span>{formatBytes(asset.original.bytes)}</span>
          {tags.map((t) => (
            <span key={t}>· {t}</span>
          ))}
        </div>
      </span>
    </button>
  );
});

export function ProjectRail({
  inspector,
  conversationId,
  onSelectConversation,
  onCreateConversation,
  creatingProject = false,
  creatingConversation = false,
  onOpenWorkspace,
  canOpenWorkspace = false,
  mode = "manual",
  onOpenSettings,
  onOpenPanel,
  width,
  focused,
  onFocus,
  connected,
  status,
  projects,
  snapshot,
  newTitle,
  onNewTitleChange,
  onCreateProject,
  onSelectProject,
  selectedAssetId,
  onSelectAsset,
  thumbnails,
  assetMetadataMap,
  uploading,
  uploadProgress,
  onUploadFile,
  onAnalyzeCuts,
  onAnalyzeWaveform,
  analyzingMedia,
}: ProjectRailProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [railTab, setRailTab] = useState<"assets" | "properties">("assets");
  const [dragging, setDragging] = useState(false);
  const [binQuery, setBinQuery] = useState("");
  const [chatQuery, setChatQuery] = useState("");
  const [chatPage, setChatPage] = useState(50);
  const chats = useMemo(
    () =>
      [...(snapshot?.conversations ?? [])]
        .reverse()
        .filter((chat) =>
          chat.title.toLowerCase().includes(chatQuery.trim().toLowerCase()),
        ),
    [snapshot?.conversations, chatQuery],
  );
  const [binView, setBinView] = useState<"list" | "grid">("list");
  // A project can hold hundreds of assets; mounting every card on first paint is
  // the rail's whole cost. Page the bin and let the reader (or the search box)
  // bring the rest in.
  const [assetPage, setAssetPage] = useState(RAIL_PAGE);

  const activeHealth = useMemo(() => deriveProjectHealth(snapshot), [snapshot]);

  const filteredAssets = useMemo(() => {
    const assets = snapshot?.assets ?? [];
    const q = binQuery.trim().toLowerCase();
    if (!q) return assets;
    return assets.filter((a) => a.displayName.toLowerCase().includes(q));
  }, [snapshot?.assets, binQuery]);
  const visibleAssets =
    filteredAssets.length > assetPage
      ? filteredAssets.slice(0, assetPage)
      : filteredAssets;
  const hiddenAssets = filteredAssets.length - visibleAssets.length;

  // Keep the card callback identity-stable so memoised cards keep bailing out
  // even though callers pass inline handlers on every studio render.
  const onSelectAssetRef = useRef(onSelectAsset);
  onSelectAssetRef.current = onSelectAsset;
  const selectAsset = useCallback(
    (assetId: string) => onSelectAssetRef.current(assetId),
    [],
  );

  return (
    <aside
      className={`ave-panel-frame ave-rail ${focused ? "focused" : ""}`}
      style={{ width }}
      aria-label="项目与素材栏"
      onPointerDown={onFocus}
    >
      {mode === "manual" && inspector && (
        <div className="ave-pane-header">
          <div
            className="ave-pane-tabs"
            role="tablist"
            aria-label="素材面板标签"
          >
            <button
              type="button"
              role="tab"
              aria-selected={railTab === "assets"}
              className={`ave-pane-tab ${railTab === "assets" ? "active" : ""}`}
              onClick={() => setRailTab("assets")}
            >
              素材
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={railTab === "properties"}
              className={`ave-pane-tab ${railTab === "properties" ? "active" : ""}`}
              onClick={() => setRailTab("properties")}
            >
              属性
            </button>
          </div>
        </div>
      )}
      {mode === "manual" && (
        <div className="ave-inspector" hidden={railTab !== "properties"}>
          {inspector}
        </div>
      )}
      {mode === "ai" && (
        <nav className="ave-rail-nav" aria-label="项目导航">
          <button
            type="button"
            className="ghost"
            onClick={() => fileInput.current?.click()}
            disabled={!snapshot}
          >
            <Icon name="plus" />
            导入素材
          </button>
          <button
            type="button"
            className="ghost"
            disabled={!snapshot || creatingConversation}
            onClick={onCreateConversation}
          >
            <Icon name="plus" />{" "}
            {creatingConversation ? "正在创建聊天…" : "新聊天"}
          </button>
        </nav>
      )}
      <details
        className="ave-rail-section ave-project-manager"
        open={mode === "ai" || !snapshot}
      >
        <summary className="ave-section-head">
          <span>
            <Icon name="folder" /> 项目
          </span>
          <span>{projects.length}</span>
        </summary>
        <details className="ave-project-create" open={!snapshot}>
          <summary>
            <Icon name="plus" /> 新建项目
          </summary>
          <div className="ave-project-create-fields">
            <input
              aria-label="项目名称"
              value={newTitle}
              onChange={(e) => onNewTitleChange(e.target.value)}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.key === "Enter")
                  onCreateProject();
              }}
              placeholder="项目名称…"
            />
            {mode === "ai" && (
              <p className="ave-status-msg">
                {canOpenWorkspace
                  ? "选择工作文件夹，剪辑结果会自动保存到这里。"
                  : "剪辑结果自动保存在本地项目文件夹。"}
              </p>
            )}
            <button
              type="button"
              disabled={creatingProject}
              onClick={onCreateProject}
            >
              {creatingProject ? "正在创建…" : "新建项目"}
            </button>
          </div>
        </details>
        <div className="ave-project-list">
          {projects.length === 0 ? (
            <p className="ave-status-msg" style={{ padding: "6px 4px" }}>
              暂无项目，点击「新建项目」开始。
            </p>
          ) : (
            projects.map((p) => {
              const active = snapshot?.projectId === p.projectId;
              const health: ProjectHealthBucket = active
                ? activeHealth
                : "done";
              return (
                <div className="ave-project-group" key={p.projectId}>
                  <button
                    type="button"
                    className={`ave-project-item ${active ? "active" : ""}`}
                    onClick={() => onSelectProject(p.projectId)}
                    title={`${p.title} · ${HEALTH_LABEL[health]}`}
                  >
                    <span
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      <span
                        className={`ave-status-dot ${health}`}
                        aria-hidden="true"
                      />
                      <span className="title">{p.title}</span>
                    </span>
                    {mode === "manual" && (
                      <span className="ave-badge">rev {p.revision}</span>
                    )}
                  </button>
                  {mode === "ai" && active && (
                    <div
                      className="ave-project-chats"
                      aria-label={`${p.title}的聊天`}
                    >
                      {snapshot?.workspace?.directory && (
                        <button
                          type="button"
                          className="ghost ave-workspace-path"
                          disabled={!canOpenWorkspace}
                          title={snapshot.workspace.directory}
                          onClick={onOpenWorkspace}
                        >
                          <Icon name="folder" />{" "}
                          <span>{snapshot.workspace.directory}</span>
                        </button>
                      )}
                      {snapshot?.workspace?.error && (
                        <p className="ave-error-msg" role="status">
                          {snapshot.workspace.error}
                        </p>
                      )}
                      {(snapshot?.conversations?.length ?? 0) > 8 && (
                        <input
                          aria-label="搜索项目聊天"
                          placeholder="搜索聊天…"
                          value={chatQuery}
                          onChange={(e) => {
                            setChatQuery(e.target.value);
                            setChatPage(50);
                          }}
                        />
                      )}
                      {snapshot?.planningRuns?.some(
                        (run) => !run.conversationId,
                      ) &&
                        !chatQuery && (
                          <button
                            type="button"
                            className={`ghost ave-chat-item ${conversationId === "legacy" ? "active" : ""}`}
                            aria-current={
                              conversationId === "legacy" ? "page" : undefined
                            }
                            onClick={() => onSelectConversation?.("legacy")}
                          >
                            以前的对话
                          </button>
                        )}
                      {chats.slice(0, chatPage).map((chat) => (
                        <button
                          type="button"
                          key={chat.conversationId}
                          className={`ghost ave-chat-item ${conversationId === chat.conversationId ? "active" : ""}`}
                          aria-current={
                            conversationId === chat.conversationId
                              ? "page"
                              : undefined
                          }
                          title={chat.title}
                          onClick={() =>
                            onSelectConversation?.(chat.conversationId)
                          }
                        >
                          {chat.title}
                        </button>
                      ))}
                      {chats.length > chatPage && (
                        <button
                          type="button"
                          className="ghost sm"
                          onClick={() => setChatPage((count) => count + 50)}
                        >
                          载入更多聊天（{chats.length - chatPage}）
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </details>

      <div
        className="ave-rail-section grow"
        hidden={mode === "manual" && railTab !== "assets"}
      >
        <div className="ave-section-head">
          <span>素材库</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <span className="ave-badge">{snapshot?.assets.length ?? 0}</span>
            <div className="ave-segmented" aria-label="素材箱视图">
              <button
                type="button"
                className={binView === "list" ? "active" : ""}
                onClick={() => setBinView("list")}
                title="列表视图"
              >
                列表
              </button>
              <button
                type="button"
                className={binView === "grid" ? "active" : ""}
                onClick={() => setBinView("grid")}
                title="缩略图视图"
              >
                缩略图
              </button>
            </div>
          </div>
        </div>

        {(snapshot?.assets.length ?? 0) > 0 && (
          <div className="ave-bin-toolbar">
            <input
              aria-label="筛选素材"
              value={binQuery}
              onChange={(e) => setBinQuery(e.target.value)}
              placeholder="搜索素材文件名…"
            />
          </div>
        )}

        <div className="ave-bin-body">
          <div
            className={`ave-dropzone ${dragging ? "dragging" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const file = e.dataTransfer.files?.[0];
              if (file) onUploadFile(file);
            }}
          >
            <button
              type="button"
              disabled={!snapshot || uploading}
              onClick={() => fileInput.current?.click()}
            >
              {uploading ? "正在导入…" : "导入视频"}
            </button>
            <span className="ave-dropzone-hint">
              {snapshot
                ? "或拖拽 MP4 / MOV / MKV / WebM 到此处"
                : "先新建或选择一个项目"}
            </span>
            <input
              ref={fileInput}
              hidden
              type="file"
              accept="video/*"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                onUploadFile(file);
              }}
            />
          </div>

          {uploadProgress && (
            <p role="status" className="ave-status-msg">
              {uploadProgress}
            </p>
          )}

          {snapshot && filteredAssets.length > 0 && (
            <>
              <div
                className={binView === "grid" ? "ave-asset-grid" : undefined}
                style={
                  binView === "list"
                    ? { display: "flex", flexDirection: "column", gap: 5 }
                    : undefined
                }
              >
                {visibleAssets.map((asset) => (
                  <AssetCard
                    key={asset.assetId}
                    asset={asset}
                    thumbnail={thumbnails?.[asset.assetId]}
                    metadata={assetMetadataMap[asset.assetId]}
                    selected={asset.assetId === selectedAssetId}
                    onSelect={selectAsset}
                  />
                ))}
              </div>

              {hiddenAssets > 0 && (
                <div className="ave-conn-line" style={{ marginTop: 2, gap: 6 }}>
                  <span className="ave-status-msg">
                    已显示 {visibleAssets.length} / {filteredAssets.length}{" "}
                    个素材
                  </span>
                  <button
                    type="button"
                    className="ghost sm"
                    onClick={() => setAssetPage((count) => count + RAIL_PAGE)}
                  >
                    载入更多
                  </button>
                </div>
              )}

              <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                <button
                  type="button"
                  className="secondary sm"
                  style={{ flex: 1 }}
                  disabled={!selectedAssetId || analyzingMedia}
                  onClick={onAnalyzeCuts}
                >
                  分析切点
                </button>
                <button
                  type="button"
                  className="secondary sm"
                  style={{ flex: 1 }}
                  disabled={!selectedAssetId || analyzingMedia}
                  onClick={onAnalyzeWaveform}
                >
                  分析波形
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="ave-rail-footer">
        {mode === "ai" && (
          <div className="ave-rail-bottom">
            <button
              type="button"
              className="ghost"
              onClick={() => onOpenPanel?.("models")}
            >
              <Icon name="sparkle" />
              模型与授权
            </button>
            <button
              type="button"
              className="ghost icon-button"
              aria-label="侧栏应用设置"
              onClick={onOpenSettings}
            >
              <Icon name="settings" />
            </button>
          </div>
        )}
        <div
          className="ave-conn-line"
          title={status}
          aria-label={
            mode === "ai"
              ? connected
                ? "后台已连接"
                : "后台未连接"
              : undefined
          }
        >
          <span
            className={`ave-status-dot ${connected ? "attention" : "needs_input"}`}
          />
          <span>{connected ? "在线" : "离线"}</span>
          <span>·</span>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
            {status}
          </span>
        </div>
      </div>
    </aside>
  );
}
