# PRD-03 · ExportManifest 查看器与一键全片交付校验

> 候选 ID：CAN-03 · 对应 ICP 痛点：C6 · ICE：100 (I=5, C=5, E=4) · 优先级：P0

## 问题

`demo/01-product.md:46,102` 明确规定最终导出必须产出可追溯的 `ExportManifest` 并经过完整性/解码核验，以证明成片未损坏且源素材哈希未被修改。但当前实现在前端交付闭环上存在明显断点：

1. 后端 `services/daemon/src/rpc-registry.ts:409-424` 已完整注册 `video.v1.get_export_summary`（只读）与 `video.v1.verify_export`（执行校验），`services/daemon/src/store-queries.ts:68-109` 也已返回完整的 `exportId`、`output`（含 SHA-256 与字节数）、`sourceManifestHash`、`planHash`、`ffmpegBuildHash`、`renderRecipeHash`、`approvalId`、各类操作计数及 `audioLoudness`。
2. `apps/web/src/components/MonitorDeck.tsx:622-704` 的「QA 与产物」面板仅展示 `qaSummary` 和 `artifactsResult`，从未调用 `video.v1.get_export_summary` 或 `video.v1.verify_export`，创作者在「审片与交付 Delivery」工作区既看不到 `ExportManifest` 溯源链，也无法一键触发服务端完整性校验或导出 JSON 交付清单副本。
3. 当项目同时存在多个 `preview` / `final` / `export` 任务时，`MonitorDeck` 仅绑定单一 `latestRenderJob`，创作者无法在交付清单中对比或选择任意历史 `export` 任务进行复核与重新校验。

## 目标用户/角色

- **桌面项目所有者**：在「审片与交付 Delivery」工作区查看每一次导出的 `ExportManifest` 溯源信息、触发 `verify_export` 校验并下载 JSON 交付凭据随成片一并归档给客户。
- **远程 operator**：在批准交付或校验下载成片前后查看 `ExportSummary` 并触发导出校验，确认交付物哈希与审批 ID 匹配。
- **远程 viewer**：以只读方式查阅 `video.v1.get_export_summary`（属于 `READ_METHODS`），不可触发写入或修改操作。

## 目标 / 非目标

### 目标
1. 在 `apps/web` 的「QA 与产物 / 交付」面板新增 `ExportManifest` 溯源卡片：列出所有 `kind === "export"` 任务供切换，自动调用 `video.v1.get_export_summary` 展示 `exportId`、`output.sha256`、`output.bytes`、`sourceManifestHash`、`planHash`、`renderRecipeHash`、`ffmpegBuildHash`、`approvalId`、段/转场/变换/字幕/音频计数及响度。
2. 接入「一键核验交付物」按钮（仅 `owner` / `operator` 可点击），调用 `video.v1.verify_export` 并明确展示 `verified: true/false`、`detail` 以及校验后的 `outputSha256` / `manifestSha256` 比对结果。
3. 提供「下载 ExportManifest 摘要 JSON」与「一键复制 SHA-256 校验值」功能，所有数据均经 `@ave/client-sdk` 与 `@ave/contracts`（`ExportSummarySchema` / `VerifyExportResultSchema`）校验后展示。

### 非目标
- **不实现** OTIO/EDL/XML 第三方非编交换格式导出（属 `demo/01-product.md:52` P1 范围）。
- **不承诺** HDR10/HLG 交付或跨硬件编码器位级一致（遵守 `demo/01-product.md:63`）。
- **不在**浏览器前端直接读取本地 CAS 路径，所有校验必须由 `services/daemon` 独占执行。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **客户端 SDK（`packages/client-sdk/src/client.ts`）**：
   - 新增类型化便捷封装方法 `getExportSummary(input: GetExportSummaryInput): Promise<GetExportSummaryResult>` 与 `verifyExport(input: VerifyExportInput): Promise<VerifyExportResult>`，内部使用 `@ave/contracts` 既有 `ExportSummarySchema` 与 `VerifyExportResultSchema`（`packages/contracts/src/v1.ts:1349-1409`）进行响应校验。
2. **工作台状态与视图（`apps/web/src/App.tsx` + `apps/web/src/components/MonitorDeck.tsx`）**：
   - 在 `App.tsx` 中维护 `selectedExportJobId`、`exportSummary`、`verifyResult`、`verifyingExport` 状态；切换项目时全部清空，切换至 `delivery` 工作区或选中 `export` 任务时自动调用 `client.getExportSummary(...)`。
   - 在 `MonitorDeck.tsx:622-704` 新增「交付清单 ExportManifest」分区：
     - 导出任务选择器（过滤 `snapshot.jobs.filter(j => j.kind === "export")`）；
     - 溯源键值表：展示 `exportId`、成片 SHA-256（含复制按钮）、源素材清单哈希 `sourceManifestHash`、计划哈希 `planHash`、渲染配方哈希 `renderRecipeHash`、FFmpeg 构建指纹 `ffmpegBuildHash`、关联审批 `approvalId`、各轨道操作计数及响度；
     - 校验动作栏：「核验交付完整性」（调用 `client.verifyExport`）与「导出清单 JSON」（基于已校验的 `ExportSummary` 浏览器 Blob 下载）；
     - 状态徽标同时使用文字与图标区分 `已通过全量哈希与清单校验`、`校验失败（风险告警）`、`尚未校验`。
3. **Daemon 与 Worker 边界不变**：`services/daemon` 独占 `exportSummary` 与 `verifyExport` 权限及 CAS 读取；`services/planner-worker` 与 `services/media-worker` 无变更。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（全部复用现有冻结的 63 RPC 中的 `video.v1.get_export_summary` 与 `video.v1.verify_export`）。
- **Schema 变更**：**0 个变更**（`ExportSummarySchema` 与 `VerifyExportResultSchema` 已定义于 `packages/contracts/src/v1.ts:1353-1404`）。

## 验收标准

1. **正常路径**：完成一次真实 FFmpeg 导出（`kind === "export"`, `state === "completed"`）后，进入「审片与交付 Delivery」自动加载 `ExportSummary`，页面完整显示 `output.sha256`、`sourceManifestHash`、`planHash`、`ffmpegBuildHash` 与 `approvalId`；点击「核验交付完整性」返回 `verified: true` 并显示绿色已校验徽标。
2. **失败路径（产物篡改或缺失）**：当 CAS 中导出产物被篡改或缺失导致 `verify_export` 返回 `verified: false` 或 `ARTIFACT_HASH_MISMATCH` 时，UI 明确渲染红色告警与 `detail` 失败原因，并禁用「复制为已验交付哈希」按钮。
3. **权限与错误路径**：对非 `export` 类型任务或尚未产出 `manifest` 的导出任务，前端隐藏/禁用导出清单拉取并显示「尚无已完成导出」；远程 `viewer` 仅能读取 `get_export_summary`，若尝试调用 `verify_export` 将被服务端 `authorizeVideoMethod` 拒绝（`PERMISSION_DENIED`）。
4. **取消/切换路径**：在 `verify_export` 请求飞行中切换项目或关闭页面时，忽略过期的异步响应（防竞态覆盖新项目状态）。
5. **恢复路径**：刷新页面或重启 daemon 后，重新打开同一项目仍可完整回显所有历史 `export` 任务的 `ExportManifest` 并再次执行 `verify_export`。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run packages/client-sdk/test/client-sdk.test.ts apps/web/test/web-workbench.test.ts services/daemon/test/daemon.e2e.test.ts`
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **校验耗时感知**：超大导出 MP4 的全量 SHA-256 重算可能需要数秒。缓解：按钮进入加载态并显示「正在由本机 Daemon 重算 SHA-256 与清单校验…」，不阻塞时间线与源监视器播放。
- **前端误以为下载 JSON 即已核验**：缓解：导出的摘要 JSON 明确包含 `verifiedAt` 与 `verified` 字段，未点击核验前显式标为 `null`。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实 GPU 权重（SAM2/VACE）参与生成后的端到端导出清单溯源；
- Electron 实机窗口下的导出清单下载对话框与剪贴板复制；
- Android `.apk` 真机及 Windows / macOS 安装包中的大文件（>1GB）导出校验性能。

## 工作量估计

- **S（约 1.5–2 人日）**：Client SDK 封装与单测 0.5d + Web 交付面板集成 1d + E2E 断言补齐 0.5d。

## 优先级

**P0**（后端 RPC 100% 就绪，零协议成本即可打通 F-09 交付可追溯闭环）。
