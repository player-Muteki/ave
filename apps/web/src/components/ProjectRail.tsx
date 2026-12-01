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
  width: number;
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
  const [dragging, setDragging] = useState(false);
  const [binQuery, setBinQuery] = useState("");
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
      <details
        className="ave-rail-section ave-project-manager"
        open={!snapshot}
      >
        <summary className="ave-section-head">
          <span>
            <Icon name="folder" /> 项目
          </span>
          <span>{projects.length}</span>
        </summary>
        <div className="ave-project-create">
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
          <button type="button" onClick={onCreateProject}>
            新建项目
          </button>
        </div>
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
                <button
                  key={p.projectId}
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
                  <span className="ave-badge">rev {p.revision}</span>
                </button>
              );
            })
          )}
        </div>
      </details>

      <div className="ave-rail-section grow">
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
      </div>
    </aside>
  );
}
