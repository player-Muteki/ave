# PRD-07 · 默认拒绝模型注册表（12 项许可/SHA-256 门禁）与许可合规审阅面板

> 候选 ID：CAN-09 · 对应 ICP 痛点：C9 · ICE：80 (I=4, C=5, E=4) · 优先级：P1

## 问题

`demo/09-risks-research.md:61` 明确规定 AVE 发布必须采用**默认拒绝的模型注册表**，强制要求全部 12 项审计字段（`id/version/sourceUrl/codeLicense/weightsLicense/commercialUse/redistribution/outputRestrictions/attribution/sha256/modelCard/reviewer`），任何关键字段为 `unknown` 即阻止自动下载与发布。商业视频创作者也高度关注生成模型的商用授权、再分发限制与开源合规风险。但当前代码与设计基线存在明显落差：

1. `packages/domain/src/model-gateway.ts:8-90` 的 `ModelProfile` 仅有 8 个字段（`id/stage/engine/license/weights/maxFrames/priority/available`），**缺失** `version`、`sourceUrl`、`codeLicense`、`weightsLicense`、`commercialUse`、`redistribution`、`outputRestrictions`、`attribution`、`sha256`、`modelCard`、`reviewer` 等 11 项强制合规字段；更把代码许可与权重许可混为一谈，且将 `sam2.1-tiny` / `sam2.1-small` 错误标为 `weights: "builtin"`（实际并无内置权重）。
2. `packages/domain/src/model-gateway.ts:103-133` 的 `eligibleModels` / `routeModel` 仅校验 `ALLOWED_MODEL_LICENSES.includes(model.license)`，从未校验 `weightsLicense`、`commercialUse`、`sha256` 或 `reviewer`，也没有拒绝 `unknown` 字段的默认拒绝门禁。
3. `services/daemon/src/rpc-registry.ts:199-207` 和 `apps/web/src/components/AgentDock.tsx:592-696`（「模型」标签页）只展示规划策略开关，完全不向商业创作者展示本机/注册模型的许可类型、商用权限、归属署名要求及实际加载权重 SHA-256 校验状态。

## 目标用户/角色

- **桌面项目所有者**：在启用本地视觉/生成模型（YOLOX、SAM2、VACE）或导出商业成片前，清楚查看模型代码与权重双许可、商用限制、署名要求及权重哈希校验状态。
- **远程 viewer / 远程 operator**：只读查阅项目与 Worker 所用模型的合规摘要。
- **Worker / 发布审计者**：CI 与 `services/daemon` 启动/路由阶段自动拦截含 `unknown` 合规字段或哈希不匹配的非授权模型。

## 目标 / 非目标

### 目标
1. 升级 `packages/domain/src/model-gateway.ts` 为严格 12 字段默认拒绝注册表：
   - 必填审计字段：`id`、`version`、`sourceUrl`、`codeLicense`、`weightsLicense`、`commercialUse`（`"allowed" | "restricted" | "prohibited" | "unknown"`）、`redistribution`、`outputRestrictions`、`attribution`、`sha256`（64 位十六进制或 `"builtin-deterministic"`）、`modelCard`、`reviewer`；
   - 修正 `sam2.1-tiny` / `sam2.1-small` 为 `weights: "caller-supplied"`，真实反映外部权重现状；
   - 实现 `validateRegistryEntry(entry)` 与 `isAdmittedForRelease(entry)`：任一关键字段为 `"unknown"` 或空值时默认拒绝自动下载、拒绝 release 准入、拒绝商业默认路由。
2. 在 `services/daemon` 加载本地 SAM2/VACE 权重或路由模型前，比对配置权重的 SHA-256 与注册表声明（或用户显式签收的本机自定义权重标记为 `unverified_custom`），不匹配时返回 `ARTIFACT_HASH_MISMATCH` 或 `CAPABILITY_UNAVAILABLE`。
3. 在 `apps/web` 的「模型」面板新增只读「模型合规与许可清单（SBOM 视图）」，展示每个模型的双许可、商用状态、归属声明、模型卡链接与本机权重 SHA-256 状态，同时把合规门禁接入 `scripts/check_project.py` 或独立静态门禁测试。

### 非目标
- **不引入**模型自动下载器或内置分发非商业/受限权重（ProPainter、LTX RAIL-M、I2VEdit 等仍严格排除，遵守 `demo/09-risks-research.md:54-57`）。
- **不承诺**全部模型免费/离线/可商用（遵守 `demo/01-product.md:63`）。
- **不替代**律师对 FFmpeg `libx264`（GPL）或商业分发合同的正式法务审阅。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **契约层（`packages/contracts/src/v1.ts:415-425`）**：
   - 在 `WorkerProfileSchema` 中以**向后兼容 optional 字段**补充 `compliance?: { codeLicense, weightsLicense, commercialUse, redistribution, outputRestrictions, attribution, version, reviewer, admitted }`，沿用 `video.v1.get_capabilities` 传递至客户端，无需新增 RPC。
2. **领域层（`packages/domain/src/model-gateway.ts`）**：
   - 使用 Zod 或严格类型守卫定义 `ModelRegistryRecord`（完整 12 字段 + `stage/engine/weights/maxFrames/priority`）；
   - 将 `eligibleModels` 升级为先经过 `isModelAdmitted(record)` 过滤（拒绝 `unknown`、`prohibited` 或缺少 `reviewer`/`sha256` 的条目）；
   - 导出 `auditModelRegistry(registry)` 供单元与 CI 门禁校验全表合规性。
3. **Daemon 层（`services/daemon/src/media-worker-bridge.ts` + `rpc-registry.ts`）**：
   - 启动或探测权重时计算权重文件 SHA-256（大文件流式哈希并缓存 `mtime+size`），与注册表记录核对后填充 `WorkerProfileSchema.modelDigest` 与 `compliance` 字段。
   - 严格通过 `AveRpcRegistry` 暴露，前端不直接读取磁盘权重或 `model-gateway.ts` 内部实现。
4. **工作台 UI（`apps/web/src/components/AgentDock.tsx`）**：
   - 仅通过 `@ave/client-sdk` 获取 `CapabilitySet`，在「模型」标签页底部渲染「已登记模型许可与合规状态」折叠卡片，支持复制归属声明（Attribution / NOTICE 文本）用于片尾或交付归档。
5. **Planner 与 Media-Worker 边界不变**：`planner-worker` 保持 17 工具 + `submit_edit_plan`；`media-worker` 仅按受控参数运行，不具备自行下载权重权限。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（复用冻结的 63 RPC 中的 `video.v1.get_capabilities`）。
- **Schema 变更**：仅向 `WorkerProfileSchema` 新增 optional `compliance` 对象，保持 v1 向前/向后兼容，不破坏 196 条 R0 fixtures。

## 验收标准

1. **正常路径（合规条目通过）**：所有默认启用的内置/已审计条目（如 `masked-shot-qa`、`opencv-hog`、`yolox-tiny-onnx`）均具备非 `unknown` 的 12 项审计字段，`auditModelRegistry()` 通过且 `get_capabilities` 正确返回其 `compliance` 摘要，UI 完整渲染双许可与商用状态。
2. **失败路径（默认拒绝拦截）**：测试注入含 `weightsLicense: "unknown"`、`commercialUse: "unknown"`、`reviewer: ""` 或非商业许可（如 ProPainter / RAIL-M）的条目时，`eligibleModels` 与 `routeModel` 必须拒绝路由并抛出 `CAPABILITY_UNAVAILABLE`，且 CI 单测阻止该条目进入默认发行表。
3. **权重篡改/哈希不匹配路径**：当本机配置的 SAM2/VACE 权重文件 SHA-256 与声明的 `sha256` 不一致时，daemon 拒绝加载并返回 `ARTIFACT_HASH_MISMATCH`（不静默降级或执行未知权重）。
4. **取消/无权限路径**：远程 `viewer` 只能查看合规摘要，无权修改模型策略或 Worker 配置。
5. **恢复路径**：用户替换为与注册表 SHA-256 匹配的官方权重并重新配置后，校验通过并恢复可用状态。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run packages/domain/test/domain.test.ts services/daemon/test/rpc-registry.test.ts apps/web/test/web-workbench.test.ts`（在 `domain.test.ts` 新增 12 字段默认拒绝、非商业许可拒载与缺失审核人拦截测试）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **权重版本更新频繁导致哈希硬编码过时**：上游发布新 checkpoint 时需人工复核并更新注册表。缓解：明确将「更新模型权重哈希与许可审阅」作为独立 PR 与审计记录，宁可阻塞也不跳过审核（符合 `demo/09-risks-research.md:79`）。
- **大权重（数 GB）启动全量哈希耗时**：缓解：仅对显式配置的权重执行一次流式 SHA-256 并以 `(path, size, mtimeMs)` 缓存于内存，启动探测异步进行不阻塞 UI 打开。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实 GPU 权重文件（SAM2.1 Tiny、Wan2.1-VACE-1.3B 实盘多 GB checkpoint）的流式 SHA-256 计算耗时与实机校验；
- Electron 实机窗口下的合规表格与归属声明复制交互；
- Windows / macOS 安装包和 Android `.apk` 中的完整 THIRD_PARTY_NOTICES / SBOM 核验。

## 工作量估计

- **S–M（约 2–2.5 人日）**：12 字段注册表与默认拒绝逻辑 1d + Daemon 哈希核对与能力透传 0.5d + Web 合规卡片与测试 1d。

## 优先级

**P1**（直接补齐 `demo/09-risks-research.md:61` 法律与供应链发布门禁，消除商业创作者许可顾虑）。
