# PRD-05 · E06 媒体体检与 VFR / 非零 PTS / 多流 / 色彩保真预检报告 UI

> 候选 ID：CAN-05 · 对应 ICP 痛点：C5 · ICE：100 (I=5, C=5, E=4) · 优先级：P0

## 问题

手机录屏、OBS 录屏与本地 AI 生成片段普遍包含可变帧率（VFR）、非零首帧 PTS、旋转矩阵、非 1:1 像素宽高比（SAR）、缺失/HDR 色彩标记或多音轨/字幕流，这是桌面剪辑师遭遇音画漂移、静默丢流和导出偏色的头号根源（`demo/09-risks-research.md:32,72`，E06 必做实验）。当前 AVE 虽在底层做了精确探针与索引，但完全没有把体检结果呈现给用户：

1. `services/daemon/src/backends/ffmpeg-backend.ts:157-175` 在导入素材 `probeAndIndex` 时已经严格按有理数逐帧检测每条视频流是否为真 CFR（`constantRateStreamUids`），并写入 SQLite，但仅在 `services/daemon/src/job-supervisor.ts:249-250` 内部静默使用。
2. `packages/contracts/src/v1.ts:43-64` 的 `StreamDescriptorSchema` 已经携带 `kind`（`video/audio/subtitle/attachment/data`）、`timeBase`、`color`、`sampleAspectRatio`、`rotation`、`channels`、`sampleRate`，而 `AssetMetadataSchema`（`packages/contracts/src/v1.ts:1411-1420`）尚未汇总结构化的 E06 媒体保真体检项（例如 VFR 判定、非零首 PTS 偏移、HDR 警告、不支持流组合提醒）。
3. `apps/web/src/components/ProjectRail.tsx:83-91` 仅展示 `宽×高 · fps · 时长 · codec` 四个基础标签，创作者导入 VFR 或多音轨/HDR 视频时得不到任何前置风险提示，直到渲染失败或导出结果偏色才发现问题。

## 目标用户/角色

- **桌面项目所有者**：在素材导入入库（CAS）后立即看到每个素材的「E06 媒体保真体检报告」（CFR/VFR、首 PTS、旋转/SAR、色彩空间、多音轨/字幕/附件数量与明确不支持项提示），在剪辑前就能做决策。
- **远程 viewer / 远程 operator**：通过只读 `video.v1.get_asset_metadata` 查看同一份媒体体检摘要。
- **Agent（`planner-worker`）**：通过既有的 17 个受控只读工具（`get_asset_metadata`）直接读取体检风险项，从而在生成 `EditPlan` 时避开静默丢流或显式向用户发起澄清提问。

## 目标 / 非目标

### 目标
1. 在 `AssetMetadataSchema` 中以**向后兼容 optional 字段**新增 `fidelityReport`：涵盖 `isVfr`（由 SQLite 已有 `hasConstantRate` 判定）、`nonZeroStartPts`、`rotationDegrees`、`nonSquareSar`、`colorSummary`（含 HDR10/HLG 或缺失色彩标签预警）、`audioStreamCount`、`subtitleStreamCount`、`attachmentCount` 及分级告警数组 `findings: Array<{ code, severity: "info" | "warn" | "unsupported", message }>`。
2. 在 `ProjectRail` 素材卡片与 `MonitorDeck` 源监视器顶栏展示简洁的非颜色状态徽标（如 `CFR` / `⚠ VFR` / `⚠ HDR(未承诺)` / `多音轨×2` / `含字幕`），点击可展开完整「E06 媒体保真体检抽屉」，列出全部流明细与源素材只读 SHA-256。
3. 明确区分「原生确定性支持」「需用户注意（如 VFR 将按 presentation index 精确映射，VACE 生成不保留 VFR/HDR/原音轨/字幕）」与「首版显式不支持（如 HDR 专项调色、无损附件透传）」，杜绝静默修正或静默丢流（落实 `demo/09-risks-research.md:32`）。

### 非目标
- **不承诺** HDR 确定性调色专项支持（属 `demo/01-product.md:55` P1）。
- **不承诺** VACE 生成输出保留源 VFR、HDR、音频、字幕或附件（遵守 `demo/01-product.md:64`）。
- **不在**导入阶段私自转码覆盖用户原始素材（必须维持 `sourceNeverWritable: true` 与源 SHA-256 不可变）。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **契约层（`packages/contracts/src/v1.ts:1411-1420`）**：
   - 向 `AssetMetadataSchema` 新增 optional 字段 `fidelityReport?: MediaFidelityReportSchema`（纯 additive v1 扩展，不破坏既有 196 条 R0 fixtures）。
2. **领域层纯逻辑（`packages/domain`）**：
   - 新增纯函数 `buildMediaFidelityReport({ streams, isConstantRateByStreamUid, startTimeSeconds })`，统一根据 `StreamDescriptor[]` 与 CFR 判定结果输出确定性 `findings`：
     - `VFR_DETECTED` (`warn`)：视频流帧间隔不恒定，提示将依赖 `video.presentation-index/v2` 处理，且局部生成不保留 VFR；
     - `NON_ZERO_START_PTS` (`info`/`warn`)：首帧 PTS 非零，提示时间码已按源流基准对齐；
     - `HDR_TRANSFER_DETECTED` (`unsupported`)：检测到 `smpte2084` / `arib-std-b67`（HDR10/HLG），显式标注首版不承诺 HDR 保真；
     - `MISSING_COLOR_TAGS` (`warn`)：色彩矩阵/传输特性缺失，提醒导出默认按 `bt709` 标注可能与部分播放器观感有差异；
     - `ROTATION_OR_SAR_PRESENT` (`info`)：存在旋转元数据或非 `1:1` SAR；
     - `MULTI_AUDIO_OR_SUBTITLE_STREAMS` (`info`)：多音轨/字幕/附件清单，提醒导出策略。
3. **存储与 Daemon 层（`storage/sqlite` + `services/daemon`）**：
   - `store.projects.assetMetadata`（被 `services/daemon/src/rpc-registry.ts:458-464` 调用）读取已持久化的 `constantRateStreamUids` 与 `probe` 元数据，调用 `@ave/domain` 的 `buildMediaFidelityReport` 组装返回，无额外 FFmpeg 进程开销。
4. **前端工作台（`apps/web`）**：
   - 仅通过 `@ave/client-sdk` 调用现有 `video.v1.get_asset_metadata`；在 `ProjectRail.tsx:83-91` 渲染关键保真徽标（文本+符号，不只靠颜色），在 `MonitorDeck.tsx` 新增「媒体体检」折叠面板展示所有流详情与告警。
5. **Planner 与 Media-Worker 边界不变**：`services/planner-worker` 仍仅使用 17 个工具 + `submit_edit_plan`（其已有 `get_asset_metadata` 工具自动获得更丰富的结构化体检信息）；`services/media-worker` 无变更。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（复用现有 `video.v1.get_asset_metadata`，维持 63 个冻结 RPC 不变）。
- **Schema 变更**：仅向 `AssetMetadataSchema` 新增 optional 字段 `fidelityReport`，符合 v1 向后兼容规则。

## 验收标准

1. **正常路径（CFR 黄金样本）**：导入 R0 黄金样本 `cfr_25fps_av.mp4` 后，`get_asset_metadata` 返回 `fidelityReport.isVfr === false`、`findings` 无 `VFR_DETECTED` 警告，工作台展示 `CFR 25fps`。
2. **正常路径（VFR / 非零 PTS / 旋转样本）**：导入 R0 黄金样本（含 VFR 与非零 PTS/旋转/多流测试素材）后，`fidelityReport` 准确报告 `isVfr: true`、`nonZeroStartPts: true` 与对应告警，`ProjectRail` 与源监视器清晰展示 `⚠ VFR` 徽标与详细流列表。
3. **失败/不支持路径（HDR 或损坏 probe 元数据）**：导入含 `smpte2084` / `arib-std-b67` 色彩传输特性的样本时，显式返回 `severity: "unsupported"` 提示而不静默降级；若历史项目缺少 `constantRate` 记录，则诚实标注 `frameRateMode: "unknown"`（不假装为 CFR）。
4. **取消/并发路径**：快速在素材箱切换多个素材时，异步 `get_asset_metadata` 请求按当前选中 `assetId` 校验归属，避免旧素材体检覆盖新素材视图。
5. **恢复路径**：重启 daemon 后再次打开项目，无需重跑 FFmpeg 即可直接从 SQLite + CAS 读取并还原完整 `fidelityReport`，且原始素材 SHA-256 保持不变。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run packages/domain/test/domain.test.ts services/daemon/test/daemon.e2e.test.ts apps/web/test/web-workbench.test.ts`（覆盖 CFR、VFR、非零 PTS、旋转、多音轨与 HDR 告警矩阵）
- `python3 conformance/r0-baseline/verify_r0_baseline.py`
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py`

## 风险

- **告警噪音过高**：如果每个普通录屏都弹出红色阻断弹窗，会打断剪辑流畅度。缓解：分级展示（`info` 折叠、`warn` 温和徽标、`unsupported` 显式警示），绝不阻断合法的确定性裁剪流程。
- **大视频 probe 解析开销**：`assetMetadata` 每次重复读取大 `presentationIndex` JSON 可能偏慢。缓解：CFR 标记与首 PTS 摘要在导入时已写入 SQLite 轻量元数据，查询时无需全量扫描帧表。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实 GPU 权重（SAM2/VACE）在 VFR/非零 PTS 源视频上的局部生成与回贴保真；
- Electron 实机窗口下的长流表抽屉滚动与 DPI 适配；
- Android `.apk` 真机及 Windows / macOS 安装包对真实 iPhone/OBS 录屏的端到端导入体检。

## 工作量估计

- **S–M（约 2–2.5 人日）**：契约与领域体检规则 1d + SQLite/Daemon 接线 0.5d + Web 体检徽标与抽屉 UI + 测试 1d。

## 优先级

**P0**（直接落地 E06 媒体时间与流保真透明度，避免创作者踩中 VFR 漂移与静默丢流陷阱）。
