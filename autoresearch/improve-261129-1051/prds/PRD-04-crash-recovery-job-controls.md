# PRD-04 · 崩溃恢复可见性、中断任务对账横幅与暂停/恢复/重试控制闭环

> 候选 ID：CAN-04 · 对应 ICP 痛点：C8 · ICE：100 (I=5, C=5, E=4) · 优先级：P0

## 问题

`demo/01-product.md:44,73`（F-07 持久任务与可靠性）要求 daemon/UI 崩溃重启后显式进入 `interrupted` / `NEEDS_RECONCILIATION` 恢复态，并允许创作者在确认状态后安全重试、暂停、恢复或取消，而不静默丢失任务或重复扣费。目前后端恢复引擎已实现，但前端工作台完全不可见且缺少控制入口：

1. `storage/sqlite/src/store.ts:37` 在打开数据库时自动执行 `this.jobs.recoverJobs()`（`storage/sqlite/src/repositories/job-outbox-repository.ts:943-974`），将崩溃中断的活动任务迁移为 `state: "failed"`、`phaseDetail: "interrupted by daemon restart"`、`error: { code: "NEEDS_RECONCILIATION", retryable: true }`；`services/daemon/src/daemon.ts:130` 也会调用 `reconcileInterruptedPlanningRuns()` 记录 `run.interrupted` 事件。
2. `services/daemon/src/job-supervisor.ts:48-65` 已完整支持 `video.v1.control_job` 的全部四种动作（`cancel`、`pause`、`resume`、`retry`），并结合 `requestId` 做幂等控制。
3. `apps/web/src/components/AgentDock.tsx:305-357` 的 `renderJobCard` 仅渲染了「取消任务」一个控制按钮，**完全没有**「暂停」「恢复」「安全重试」入口，也**未渲染** `j.error.code` / `j.error.sanitizedDetail`，更没有任何顶层恢复横幅告知创作者哪些渲染任务或规划会话因上次异常退出需要人工对账。

## 目标用户/角色

- **桌面项目所有者**：在电脑休眠、FFmpeg 异常退出或桌面应用重启后，一眼看到被中断的渲染/分析/规划任务清单，阅读错误与对账说明后显式决定「重试」「继续」或「放弃」。
- **远程 operator**：可在 Android 端或桌面端查看 `NEEDS_RECONCILIATION` 状态与可重试标志，发起幂等 `retry` / `pause` / `resume` / `cancel` 控制。
- **远程 viewer**：以只读方式看到任务中断与错误原因说明，不展示任何任务控制按钮。

## 目标 / 非目标

### 目标
1. 在 `apps/web` 的工作区顶部（或 `AgentDock` 顶部）新增「中断任务与规划对账横幅」：当当前项目存在 `error?.code === "NEEDS_RECONCILIATION"` 的任务或最新规划运行为 `interrupted` 时，以非纯颜色（图标+文本+计数）提示用户，支持一键跳转定位对应卡片。
2. 补全 `AgentDock.tsx:305-357` 的任务卡片生命周期控制：
   - 渲染 `j.error?.code`、`j.error?.sanitizedDetail` 与 `retryable` 标签；
   - 运行中任务（`analyzing`/`rendering_preview`/`rendering_final`/`validating`）：显示「暂停」与「取消」；
   - 暂停态（`paused`）：显示「恢复」与「取消」；
   - 可重试失败态（`state === "failed" && j.error?.retryable === true`）：显示「确认并重试」（若为含生成请求的任务，弹窗提示“不会自动重放未确认的外部扣费，确认重新调度该任务？”）；
   - 不可重试失败态：明确标注「需调整方案后重新提交」，不提供无效重试按钮。
3. 前端每次控制调用均生成并保留同一 `requestId` 直到服务端确认（防止网络抖动双点导致重复调度），在断线重连后利用 `video.v1.get_mutation_result` 对账。

### 非目标
- **不自动**在 daemon 启动时盲目重放中断的规划运行或付费生成任务（严格维持 `job-outbox-repository.ts:986`「planning runs are never blindly replayed」安全不变量）。
- **不承诺** VACE 扩散过程从半程中间步（mid-diffusion）断点续算（遵守 `demo/09-risks-research.md:94`）。
- **不越权**让前端直接修改 SQLite 任务表或操作后台进程。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **纯状态派生函数（`apps/web/src/workbench-state.ts`）**：
   - 新增 `deriveJobActions(job: JobSnapshot)`：返回 `{ canPause, canResume, canRetry, canCancel, needsReconciliation }`，集中封装状态机按钮规则，供单测验证。
   - 新增 `extractRecoverySummary(snapshot: ProjectSnapshot, activeRunState: string)`：汇总需对账任务数、暂停任务数与中断规划状态。
2. **工作台恢复横幅与任务卡片（`apps/web/src/App.tsx` + `apps/web/src/components/AgentDock.tsx`）**：
   - 仅通过 `@ave/client-sdk` 的 `client.controlJob({ projectId, jobId, action, requestId })` 发起 `pause` / `resume` / `retry` / `cancel`。
   - 对同一 `(jobId, action)` 在请求飞行期间加锁（disabled）并复用稳定 `requestId`，若断线重连则调用 `video.v1.get_mutation_result` 核对结果。
   - 在 `AgentDock` 顶部挂载 `RecoveryBanner`：列出「N 项任务因上次进程中断待对账」与「规划会话已安全中断（未自动重放）」，提供快捷跳转至 `jobs` 标签或一键定位。
   - 在 `renderJobCard` 展示 `j.progress`（`completedUnits / totalUnits`）、`j.error` 详情与条件渲染控制按钮。
3. **Daemon 与 Worker 边界不变**：`services/daemon` 独占 `store.jobs.controlJob`、`recoverJobs` 与 `reconcileInterruptedPlanningRuns`；`services/planner-worker` 与 `services/media-worker` 无越权变更。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（全部复用冻结的 63 RPC 中的 `video.v1.control_job`、`video.v1.get_job`、`video.v1.get_project`、`video.v1.get_mutation_result`、`video.v1.get_planning_run`）。
- **Schema 变更**：**0 个变更**（`JobControlRequestSchema` 已支持 `cancel | pause | resume | retry`，`JobSnapshotSchema` 已包含 `error.code` / `error.retryable` / `error.sanitizedDetail`）。

## 验收标准

1. **正常路径（暂停与恢复）**：运行中的确定性渲染/分析任务点击「暂停」进入 `pausing → paused`，按钮自动切换为「恢复」；点击「恢复」后重新入队并完成任务。
2. **恢复路径（崩溃重启对账与重试）**：模拟活动任务持久化在 SQLite 后重启 `AveDaemon`，前端重连加载项目后自动显示 `NEEDS_RECONCILIATION` 恢复横幅与对应错误原因；点击「确认并重试」调用 `control_job(action: "retry")` 后任务重新执行并成功抵达 `awaiting_review` / `completed`，恢复横幅自动消失。
3. **失败路径（不可重试错误与版本冲突）**：当任务因 `ARTIFACT_HASH_MISMATCH` 或 `retryable: false` 失败时，UI 展示脱敏错误码与说明且不展示重试按钮；若强行发送非法状态转换，daemon 返回明确错误并由状态栏提示，不损坏 `JobSnapshot`。
4. **取消与幂等路径**：连续快速点击两次「重试」或「取消」，仅发送一次或复用同一 `requestId` 命中 daemon 幂等表，不产生重复渲染或双任务并发。
5. **规划中断路径**：daemon 重启后中断的规划运行明确展示「已中断 · 未自动重放」，用户可选择手动重新输入或基于历史上下文续问。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run apps/web/test/web-workbench.test.ts services/daemon/test/daemon.e2e.test.ts storage/sqlite/test/sqlite-store.test.ts`（在 `web-workbench.test.ts` 新增 `deriveJobActions` 与 `extractRecoverySummary` 单元矩阵测试）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **用户误把非幂等重试用于外部生成**：若任务涉及外部生成，盲目重试可能增加费用。缓解：对含 `generationRequests` 关联计划的任务重试前强制二次确认提示。
- **短时任务暂停竞态**：极快的 FFmpeg 裁剪在点击「暂停」瞬间已完成。缓解：`AveJobSupervisor.control` 与 `execute`（`job-supervisor.ts:128-143`）已处理竞态，UI 以最新 `ProjectSnapshot` 为准，绝不乐观写死终态。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实 GPU 权重（SAM2/VACE）长耗时推理被 `SIGKILL` 中断后的恢复与显存释放；
- Electron 实机窗口下的桌面休眠/唤醒重连体验；
- Android `.apk` 真机后台切回后的任务状态对账以及 Windows / macOS 安装包进程重启行为。

## 工作量估计

- **S（约 2 人日）**：状态派生函数与单测 0.5d + 恢复横幅与任务卡片控制 UI 1d + 重启恢复集成测试 0.5d。

## 优先级

**P0**（打通 F-07 持久任务与崩溃恢复的最后一公里，直接复用已存在的 daemon 控制能力）。
