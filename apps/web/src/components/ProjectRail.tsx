import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { AveClient } from "@ave/client-sdk";
import type {
  AssetMetadata,
  ProjectSnapshot,
  SourceAsset,
} from "@ave/contracts";
import { Icon } from "./Icon.js";
import { Modal } from "./Modal.js";
import { Popover } from "./Popover.js";
import {
  CHAT_ACTIVITY,
  summarizeSidebarActivity,
} from "../sidebar-activity.js";
import {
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
  client?: AveClient | null;
  onRenameProject?: (project: ProjectItem, title: string) => Promise<void>;
  inspector?: React.ReactNode;
  mode?: "ai" | "manual";
  conversationId?: string;
  onSelectConversation?: (id: string, projectId?: string) => void;
  onCreateConversation?: (projectId?: string) => void;
  creatingProject?: boolean;
  creatingConversation?: boolean;
  creatingConversationProject?: string;
  onOpenWorkspace?: (projectId?: string) => void;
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
  onAddPersonAsset?: () => void;
  onAnalyzeCuts: () => void;
  onAnalyzeWaveform: () => void;
  analyzingMedia: boolean;
}

// Asset cards mounted per page in the bin; 载入更多 appends another page.
const RAIL_PAGE = 200;

const ProjectFile = React.memo(function ProjectFile({
  asset,
  selected,
  onSelect,
}: {
  asset: SourceAsset;
  selected: boolean;
  onSelect: (assetId: string) => void;
}) {
  return (
    <button
      type="button"
      className={`ghost ave-project-file ${selected ? "active" : ""}`}
      aria-pressed={selected}
      title={asset.displayName}
      onClick={() => onSelect(asset.assetId)}
    >
      <Icon name="film" />
      <span>{asset.displayName}</span>
    </button>
  );
});

const HEALTH_LABEL: Record<ProjectHealthBucket, string> = {
  needs_input: "待处理",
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
  client,
  onRenameProject,
  inspector,
  conversationId,
  onSelectConversation,
  onCreateConversation,
  creatingProject = false,
  creatingConversation = false,
  creatingConversationProject = "",
  onOpenWorkspace,
  canOpenWorkspace = false,
  mode = "manual",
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
  onAddPersonAsset,
  onAnalyzeCuts,
  onAnalyzeWaveform,
  analyzingMedia,
}: ProjectRailProps) {
  const projectDetails = useRef(new Map<string, ProjectSnapshot>());
  const [, updateProjectDetails] = useState(0);
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [editingProject, setEditingProject] = useState<ProjectItem | null>(
    null,
  );
  const [editedTitle, setEditedTitle] = useState("");
  const [savingProject, setSavingProject] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(
    new Set(),
  );
  const [editError, setEditError] = useState("");
  const [pinned, setPinned] = useState<string[]>(() => {
    try {
      const value: unknown = JSON.parse(
        localStorage.getItem("ave.pinned-projects") ?? "[]",
      );
      return Array.isArray(value)
        ? value.filter((id): id is string => typeof id === "string")
        : [];
    } catch {
      return [];
    }
  });
  const orderedProjects = useMemo(
    () =>
      mode === "ai"
        ? [...projects].sort(
            (a, b) =>
              Number(pinned.includes(b.projectId)) -
              Number(pinned.includes(a.projectId)),
          )
        : projects,
    [projects, pinned, mode],
  );
  useEffect(() => {
    if (snapshot) {
      const cache = projectDetails.current;
      cache.delete(snapshot.projectId);
      cache.set(snapshot.projectId, snapshot);
      while (cache.size > 6) cache.delete(cache.keys().next().value!);
    }
  }, [snapshot]);
  const loadProjectDetails = async (projectId: string) => {
    if (!client || snapshot?.projectId === projectId) return;
    try {
      const details = await client.getProject(projectId);
      projectDetails.current.set(projectId, details);
      updateProjectDetails((version) => version + 1);
      setDetailErrors((previous) => ({ ...previous, [projectId]: "" }));
    } catch {
      setDetailErrors((previous) => ({
        ...previous,
        [projectId]: "项目信息暂时无法读取",
      }));
    }
  };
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

  const activityCache = useRef(
    new WeakMap<ProjectSnapshot, ReturnType<typeof summarizeSidebarActivity>>(),
  );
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
            disabled={!snapshot || uploading}
          >
            <Icon name="plus" />
            {uploading ? "正在导入…" : "导入素材"}
          </button>
          {snapshot && onAddPersonAsset && (
            <button type="button" className="ghost" onClick={onAddPersonAsset}>
              <Icon name="account" /> 添加人物素材
            </button>
          )}
        </nav>
      )}
      <input
        ref={fileInput}
        hidden
        type="file"
        accept="video/*,image/png,image/jpeg,.png,.jpg,.jpeg"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          onUploadFile(file);
        }}
      />
      <details
        className="ave-rail-section ave-project-manager"
        open={mode === "ai" || !snapshot}
      >
        <summary className="ave-section-head">
          <span>{mode === "manual" && <Icon name="folder" />} 项目</span>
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
            orderedProjects.map((p) => {
              const active = snapshot?.projectId === p.projectId;
              const details = active
                ? snapshot
                : projectDetails.current.get(p.projectId);
              const projectChats = active
                ? chats
                : [...(details?.conversations ?? [])]
                    .reverse()
                    .filter((chat) =>
                      chat.title
                        .toLowerCase()
                        .includes(chatQuery.trim().toLowerCase()),
                    );
              let activity = details && activityCache.current.get(details);
              if (details && !activity) {
                activity = summarizeSidebarActivity(details);
                activityCache.current.set(details, activity);
              }
              const live = active && connected;
              const health = activity?.health ?? "unknown";
              const healthLabel =
                health === "unknown"
                  ? "状态未同步"
                  : live
                    ? HEALTH_LABEL[health]
                    : `上次同步：${HEALTH_LABEL[health]}`;
              const renderChat = (id: string, title: string) => {
                const selected = active && conversationId === id;
                const state = activity?.byChat.get(id);
                const label =
                  state &&
                  (live
                    ? CHAT_ACTIVITY[state]
                    : `上次：${CHAT_ACTIVITY[state]}`);
                return (
                  <button
                    type="button"
                    key={id}
                    className={`ghost ave-chat-item ${selected ? "active" : ""}`}
                    aria-current={selected ? "page" : undefined}
                    aria-label={title}
                    aria-description={label}
                    title={label ? `${title} · ${label}` : title}
                    onClick={() => onSelectConversation?.(id, p.projectId)}
                  >
                    <span className="ave-chat-name">{title}</span>
                    {label && (
                      <span className={`ave-chat-activity ${state}`}>
                        {label}
                      </span>
                    )}
                  </button>
                );
              };
              return (
                <div className="ave-project-group" key={p.projectId}>
                  <div className="ave-project-heading">
                    <button
                      type="button"
                      className={`ave-project-item ${active ? "active" : ""}`}
                      aria-expanded={
                        mode === "ai"
                          ? !collapsedProjects.has(p.projectId)
                          : undefined
                      }
                      onClick={() => {
                        if (mode === "ai")
                          setCollapsedProjects((previous) => {
                            const next = new Set(previous);
                            if (active && !next.has(p.projectId))
                              next.add(p.projectId);
                            else next.delete(p.projectId);
                            return next;
                          });
                        if (!active || mode === "manual")
                          onSelectProject(p.projectId);
                      }}
                      title={`${p.title} · ${healthLabel}`}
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
                        {mode === "ai" ? (
                          <Icon name="folder" />
                        ) : (
                          <span
                            className={`ave-status-dot ${health}`}
                            aria-hidden="true"
                          />
                        )}
                        <span className="title">{p.title}</span>
                        {mode === "ai" &&
                          (health === "needs_input" ||
                            health === "running" ||
                            health === "unknown") && (
                            <span
                              className={`ave-status-dot ${health}`}
                              role="img"
                              aria-label={healthLabel}
                            />
                          )}
                      </span>
                      {mode === "manual" && (
                        <span className="ave-badge">rev {p.revision}</span>
                      )}
                    </button>
                    {mode === "ai" && (
                      <div className="ave-project-actions">
                        <Popover
                          label={`${p.title}：项目选项`}
                          trigger={<Icon name="more" />}
                          triggerClassName="icon-button"
                          side="right"
                          className="ave-project-menu"
                          onOpen={() => void loadProjectDetails(p.projectId)}
                        >
                          {(close) => (
                            <>
                              <div className="ave-project-menu-title">
                                <Icon name="folder" />
                                <strong>{p.title}</strong>
                                <button
                                  type="button"
                                  className="ghost icon-button"
                                  aria-label={`${pinned.includes(p.projectId) ? "取消置顶" : "置顶项目"} ${p.title}`}
                                  aria-pressed={pinned.includes(p.projectId)}
                                  onClick={() => {
                                    const next = pinned.includes(p.projectId)
                                      ? pinned.filter(
                                          (id) => id !== p.projectId,
                                        )
                                      : [...pinned, p.projectId];
                                    setPinned(next);
                                    try {
                                      localStorage.setItem(
                                        "ave.pinned-projects",
                                        JSON.stringify(next),
                                      );
                                    } catch {}
                                  }}
                                >
                                  <Icon name="pin" />
                                </button>
                              </div>
                              <button
                                type="button"
                                className="ghost ave-project-menu-row"
                                onClick={() => {
                                  close();
                                  onSelectProject(p.projectId);
                                }}
                              >
                                <Icon name="chat" />
                                {details
                                  ? `${(details.conversations?.length ?? 0) + (details.planningRuns?.some((run) => !run.conversationId) ? 1 : 0)} 次聊天`
                                  : "正在读取聊天…"}
                              </button>
                              {details?.workspace?.directory && (
                                <button
                                  type="button"
                                  className="ghost ave-project-menu-row ave-project-directory"
                                  disabled={!canOpenWorkspace}
                                  title={details.workspace.directory}
                                  onClick={() => {
                                    close();
                                    onOpenWorkspace?.(p.projectId);
                                  }}
                                >
                                  <Icon name="folder" />
                                  <span>
                                    {details.workspace.directory.replace(
                                      /^\/Users\/[^/]+(?=\/)/,
                                      "~",
                                    )}
                                  </span>
                                </button>
                              )}
                              {detailErrors[p.projectId] && (
                                <p role="status" className="ave-popover-note">
                                  {detailErrors[p.projectId]}
                                </p>
                              )}
                              <button
                                type="button"
                                className="ghost ave-project-menu-row"
                                disabled={!onRenameProject || !details}
                                onClick={() => {
                                  close();
                                  setEditingProject({
                                    ...p,
                                    title: details!.title,
                                    revision: details!.revision,
                                  });
                                  setEditedTitle(details!.title);
                                  setEditError("");
                                }}
                              >
                                <Icon name="settings" />
                                编辑项目
                              </button>
                            </>
                          )}
                        </Popover>
                        <button
                          type="button"
                          className="ghost icon-button"
                          aria-label={`${p.title}：新建聊天`}
                          title="新建聊天"
                          disabled={creatingConversation}
                          aria-busy={
                            creatingConversation &&
                            creatingConversationProject === p.projectId
                          }
                          onClick={() => {
                            setCollapsedProjects((previous) => {
                              const next = new Set(previous);
                              next.delete(p.projectId);
                              return next;
                            });
                            onCreateConversation?.(p.projectId);
                          }}
                        >
                          <Icon
                            name={
                              creatingConversation &&
                              creatingConversationProject === p.projectId
                                ? "clock"
                                : "compose"
                            }
                          />
                        </button>
                      </div>
                    )}
                  </div>
                  {mode === "ai" &&
                    details &&
                    !collapsedProjects.has(p.projectId) && (
                      <div
                        className="ave-project-chats"
                        aria-label={`${p.title}的聊天`}
                      >
                        {details?.workspace?.error && (
                          <p className="ave-error-msg" role="status">
                            {details.workspace!.error}
                          </p>
                        )}
                        {(details?.conversations?.length ?? 0) > 8 && (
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
                        {details?.planningRuns?.some(
                          (run) => !run.conversationId,
                        ) &&
                          !chatQuery &&
                          renderChat("legacy", "以前的对话")}
                        {projectChats
                          .slice(0, chatPage)
                          .map((chat) =>
                            renderChat(chat.conversationId, chat.title),
                          )}
                        {projectChats.length > chatPage && (
                          <button
                            type="button"
                            className="ghost sm"
                            onClick={() => setChatPage((count) => count + 50)}
                          >
                            载入更多聊天（{projectChats.length - chatPage}）
                          </button>
                        )}
                        {active && (snapshot?.assets.length ?? 0) > 0 && (
                          <details className="ave-project-files" open>
                            <summary>
                              项目文件（{snapshot?.assets.length}）
                            </summary>
                            {(snapshot?.assets.length ?? 0) > 8 && (
                              <input
                                aria-label="搜索项目文件"
                                placeholder="搜索项目文件…"
                                value={binQuery}
                                onChange={(e) => {
                                  setBinQuery(e.target.value);
                                  setAssetPage(RAIL_PAGE);
                                }}
                              />
                            )}
                            {visibleAssets.map((asset) => (
                              <ProjectFile
                                key={asset.assetId}
                                asset={asset}
                                selected={asset.assetId === selectedAssetId}
                                onSelect={selectAsset}
                              />
                            ))}
                            {hiddenAssets > 0 && (
                              <button
                                type="button"
                                className="ghost sm"
                                onClick={() =>
                                  setAssetPage((count) => count + RAIL_PAGE)
                                }
                              >
                                载入更多文件（{hiddenAssets}）
                              </button>
                            )}
                            {filteredAssets.length === 0 && (
                              <p className="ave-status-msg">
                                没有匹配的项目文件
                              </p>
                            )}
                          </details>
                        )}
                      </div>
                    )}
                </div>
              );
            })
          )}
        </div>
      </details>

      {mode === "manual" && (
        <div className="ave-rail-section grow" hidden={railTab !== "assets"}>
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
                {uploading ? "正在导入…" : "导入素材"}
              </button>
              <span className="ave-dropzone-hint">
                {snapshot
                  ? "可拖入视频或 PNG、JPEG 图片"
                  : "先新建或选择一个项目"}
              </span>
              {mode === "manual" && snapshot && onAddPersonAsset && (
                <button type="button" className="ghost sm" onClick={onAddPersonAsset}>添加人物素材</button>
              )}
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
                  <div
                    className="ave-conn-line"
                    style={{ marginTop: 2, gap: 6 }}
                  >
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
      )}

      {(mode === "manual" || uploadProgress) && (
        <div className="ave-rail-footer">
          {mode === "ai" ? (
            <p role="status" className="ave-status-msg">
              {uploadProgress}
            </p>
          ) : (
            <div className="ave-conn-line" title={status}>
              <span
                className={`ave-status-dot ${connected ? "attention" : "needs_input"}`}
              />
              <span>{connected ? "在线" : "离线"}</span>
              <span>·</span>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                {status}
              </span>
            </div>
          )}
        </div>
      )}
      {mode === "ai" && (
        <Modal
          open={Boolean(editingProject)}
          title="编辑项目"
          onClose={() => {
            if (!savingProject) setEditingProject(null);
          }}
        >
          <form
            className="ave-project-edit"
            onSubmit={(event) => {
              event.preventDefault();
              if (
                !editingProject ||
                !onRenameProject ||
                savingProject ||
                !editedTitle.trim()
              )
                return;
              setSavingProject(true);
              setEditError("");
              void onRenameProject(editingProject, editedTitle.trim())
                .then(() => setEditingProject(null))
                .catch((error) =>
                  setEditError(
                    error instanceof Error ? error.message : String(error),
                  ),
                )
                .finally(() => setSavingProject(false));
            }}
          >
            <label>
              项目名称
              <input
                autoFocus
                aria-label="编辑项目名称"
                maxLength={256}
                value={editedTitle}
                onChange={(event) => setEditedTitle(event.target.value)}
              />
            </label>
            {editError && (
              <p role="alert" className="ave-error-msg">
                {editError}
              </p>
            )}
            <button
              type="submit"
              disabled={savingProject || !editedTitle.trim()}
            >
              {savingProject ? "正在保存…" : "保存"}
            </button>
          </form>
        </Modal>
      )}
    </aside>
  );
}
