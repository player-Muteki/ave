# PRD-02 · 审批前成本上限、外发目的地与 EditPlan 结构化 Diff 审查卡

> 候选 ID：CAN-02 · 对应 ICP 痛点：C3 · ICE：100 (I=5, C=5, E=4) · 优先级：P0

## 问题

AVE 的核心产品价值在于「先看清成本、隐私外发范围与具体修改，再由人批准执行」（`demo/01-product.md:40,71`）。但当前桌面端与移动端在审批环节存在严重信息黑盒：

1. `packages/contracts/src/v1.ts:223-256` 中 `ApprovalRequestSchema` 已完整定义 `generationCostCapMicros`、`externalDestinations`、`requiredInputs`、`baseTimelineRevision`、`expiresAt` 与 `diffSummary`，且 `EditPlanDraftV1Schema`（`packages/contracts/src/v1.ts:171-190`）包含完整的确定性与生成操作数组及 `maxCostMicros`。
2. `apps/web/src/components/AgentDock.tsx:259-303` 的 `renderApprovalCard` 仅展示 `a.purpose · a.status · a.diffSummary.summary` 一行文本，**完全未渲染**成本上限、外部数据目的地、依赖输入哈希、过期倒计时或具体操作清单；用户点击「批准并执行」时盲目放行。
3. `services/daemon/src/rpc-registry.ts:442` 已注册 `video.v1.get_plan`，但前端审批卡片从未按需拉取对应 `AcceptedEditPlan` 来展示裁剪起止、静音/增益、掩码生成帧数、采样率与随机种子等结构化 diff。
4. 外部创作者调研显示，创作者最抗拒 Runway 式不透明积分消耗和 CapCut 式静默素材外发；若不把「本地仅本机处理」还是「将发送至外部端点」在审批卡上显式标出，AVE 的本地优先信任优势无法传达。

## 目标用户/角色

- **桌面项目所有者**：在审批确定性剪辑、局部 VACE 生成或最终导出前，核对操作明细、费用上限、外发目的地列表与有效期。
- **远程 operator**：在手机监督端同样能查看成本上限、外发警告与 `baseTimelineRevision` 过期状态，避免误批过期或超预算任务。
- **远程 viewer**：以只读方式审查计划差异与成本记录，不展示写操作按钮。

## 目标 / 非目标

### 目标
1. 重构 `AgentDock` 审批卡片与可展开「计划详情抽屉」：默认显示成本上限（微美元格式化展示，`0` 时标注 `本地零外费`）、外发目的地徽标（空数组显式标注 `纯本地 · 无外部上传`；非空时红色警示并列出全部 `externalDestinations`）、受影响操作数与 `expiresAt` 剩余有效期。
2. 支持点击展开调用现有 `video.v1.get_plan` 获取 `AcceptedEditPlan`：分类展示 `trimOperations`、`audioOperations`、`transformOperations`、`subtitleOperations`、`generationRequests`（含 `frameCount`、`sampleFps`、`seed`、`maskRevisionId`、`maxCostMicros`）及 `qaRequirements`。
3. 在高风险审批（`externalDestinations.length > 0` 或 `generationCostCapMicros > 0`）上增加二次确认勾选（「已核对上述外发目的地与费用上限」），且严格校验 `approval.baseTimelineRevision === snapshot.revision`，版本过期时禁用批准并提示刷新。

### 非目标
- **不引入**云端计费账单系统、在线支付或跨供应商实时汇率结算。
- **不改变** `services/daemon` 作为审批与 Grant 唯一事实源的权限模型；前端二次确认仅作防误触保护，服务端仍执行 `expectedRevision` 与 `planHash` 强校验。
- **不给** Agent 增加审批或修改已提交计划的权限。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **纯视图辅助函数（`apps/web/src/workbench-state.ts`）**：
   - 新增纯函数 `formatCostMicros(micros: string): string`、`classifyApprovalRisk(approval: ApprovalRequest, currentRevision: string)`（识别 `local_only` / `cloud_egress` / `paid_generation` / `stale_revision` / `expired`）及 `summarizePlanOperations(plan: AcceptedEditPlan)`，确保 100% 单元测试覆盖。
2. **工作台审批审查组件（`apps/web/src/components/AgentDock.tsx`）**：
   - 仅通过 `@ave/client-sdk` 调用现有 `video.v1.get_plan`（按 `approval.subjectId` / `planId` 懒加载并按 `planHash` 缓存），严禁直接读取 SQLite/CAS。
   - 在 `renderApprovalCard` 中渲染：
     - 隐私徽标：`纯本地（无素材外发）`（绿色）或 `外部传输（N 个目的地）`（警示色 + 明细列表）；
     - 成本徽标：`预计上限 $X.XXXX` 或 `本地确定性（$0）`；
     - 版本与有效期：`基于 rev X`（若与当前 `snapshot.revision` 不一致则标红「已过期，不可批准」）、`剩余 MM:SS`；
     - 可折叠 `操作 Diff`（入/出点有理数转秒数、音轨变更、生成帧数与 `maskRevisionId`、所需 QA 门禁 G0–G5）。
   - 若 `externalDestinations.length > 0` 或 `BigInt(generationCostCapMicros) > 0n`，要求勾选确认复选框后才启用「批准并执行」按钮。
3. **移动端同步摘要（`apps/mobile/src/App.tsx`）**：
   - 复用 `@ave/contracts` 中的 `ApprovalRequest` 字段，在移动审批列表同步显示成本上限、外发列表与过期状态（不新增桌面时间线逻辑）。
4. **Daemon 与 Worker 边界不变**：`services/daemon` 独占审批状态机与单次消费 Grant；`services/planner-worker` 保持 17 个工具 + `submit_edit_plan`；`services/media-worker` 无变更。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（全部复用现有 `video.v1.get_project`、`video.v1.list_approvals`、`video.v1.get_plan`、`video.v1.decide_approval`、`video.v1.revoke_approval`，维持 63 个冻结 RPC 表面不变）。
- **Schema 变更**：**0 个破坏性变更**；所需字段均已存在于 `packages/contracts/src/v1.ts:171-256`。

## 验收标准

1. **正常路径（纯本地确定性剪辑）**：提交裁剪方案后，审批卡清晰展示 `纯本地 · 无外部上传`、`费用上限 $0`、操作数量与有效期；点击「展开计划明细」调用 `video.v1.get_plan` 显示裁剪素材、起止时间与 QA 门禁，无需二次外发勾选即可批准。
2. **正常路径（含生成或外发计划）**：当 `generationCostCapMicros > 0` 或 `externalDestinations` 非空时，审批卡以文本+警示图标列出全部目的地与费用上限，未勾选确认前「批准并执行」保持禁用，勾选后正常批准并生成任务。
3. **失败路径（计划拉取失败或版本冲突）**：若 `video.v1.get_plan` 返回 `NOT_FOUND` 或网络错误，展开区显示可读错误与「重试加载」按钮，不崩溃工作台；若 `approval.baseTimelineRevision !== snapshot.revision` 或超过 `expiresAt`，前端禁用批准按钮并解释原因（即使绕过前端直接发 RPC，daemon 仍返回 `REVISION_CONFLICT` / `APPROVAL_EXPIRED`）。
4. **取消/拒绝路径**：点击「拒绝」或已批准后点击「撤销审批」，确认状态即时清空，审批卡转为 `rejected` / `revoked` 终态。
5. **恢复路径**：刷新页面或 daemon 重启重连后，仍待审的审批卡从最新 `ProjectSnapshot` 恢复完整风险/成本展示与真实剩余有效期，不会丢失或错误重放已消费 Grant。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run apps/web/test/web-workbench.test.ts services/daemon/test/rpc-registry.test.ts`（在 `web-workbench.test.ts` 新增 `formatCostMicros`、`classifyApprovalRisk` 与 `summarizePlanOperations` 单测）
- `AVE_TEST_CHROMIUM=/usr/bin/google-chrome npx vitest run services/daemon/test/workbench.e2e.test.ts`（在具备 Chromium 的宿主环境验证审批卡渲染与展开交互）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **展开明细过多导致卡片过长**：大型 `EditPlan` 可能含数十条操作。缓解：默认折叠，展开后按类别分组汇总并对超长列表分页/截断展示（附总数）。
- **本机时钟偏差导致倒计时不准**：前端基于 `Date.now()` 与 `expiresAt` 计算剩余时间可能受本机时钟偏移影响。缓解：明确将倒计时作为提示，最终过期裁决以 daemon 服务端时钟为准。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实 GPU 权重（SAM2/VACE）生成的真实多帧 `EditPlan` 审批与费用核算；
- Electron 实机窗口下的审批卡视觉排版与高分屏缩放；
- Android `.apk` 真机及 Windows / macOS 安装包中的审批确认交互。

## 工作量估计

- **S（约 2 人日）**：纯函数与单测 0.5d + Web 审批卡与详情抽屉 1d + Mobile 摘要同步 0.5d。

## 优先级

**P0**（契约字段已就绪、零协议风险，直接兑现 AVE 本地隐私与成本可控的核心产品承诺）。
