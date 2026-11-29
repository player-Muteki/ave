# PRD-01 · 真实能力探测与 GPU/SAM2/VACE「未验证/不可用」诚实状态 UI

> 候选 ID：CAN-01 · 对应 ICP 痛点：C2 · ICE：125 (I=5, C=5, E=5) · 优先级：P0

## 问题

当前 AVE 在无 GPU 或未配置本地 SAM2/VACE 权重的机器上会向用户展示虚假的 **`GPU Ready`** 徽标，严重违背「实事求是、未验证能力绝不宣称就绪」的产品底线（`demo/01-product.md:62-63`、`ROADMAP.md:20`）：

1. `services/daemon/src/rpc-registry.ts:199-207` 在 `video.v1.get_capabilities` 响应中将静态 `MODEL_REGISTRY`（`packages/domain/src/model-gateway.ts:19-90`）全部无条件映射进 `workerProfiles`，即使 `mediaWorker.hasMaskTracking()` 和 `mediaWorker.hasVace()` 均为 `false`。
2. `apps/web/src/components/TopBar.tsx:42-46,93-97` 仅通过正则 `/gpu|cuda|vace|sam2/i.test(w.engine)` 判断 `gpuReady`，导致只要静态注册表里有 `sam2` 或 `vace`，纯 CPU 无权重环境也会显示紫色 `GPU Ready`。
3. `services/daemon/src/media-worker-bridge.ts:106-125,150-156` 仅检查环境变量路径是否存在，未探测 Python 运行时依赖（`torch`/`sam2`/`diffusers`）、CUDA 可用性、显存容量及权重 SHA-256 完整性，创作者直到执行对象追踪或 VACE 预览才突然收到 `CAPABILITY_UNAVAILABLE`。
4. `packages/contracts/src/v1.ts:415-425` 的 `WorkerProfileSchema` 缺少可选的实时可用性与未验证原因字段，无法区分「静态支持定义」「已配置待实机验证」与「已实机探测可用」。

## 目标用户/角色

- **桌面项目所有者**：启动工作台即准确获知本机仅支持 FFmpeg 确定性剪辑还是已具备真实 SAM2/VACE 生成能力，并在进入对象编辑前得到明确环境引导。
- **远程 viewer / 远程 operator**：通过 `video.v1.get_capabilities` 获取与桌面一致的真实能力状态，避免在手机端发起注定失败的局部生成任务。
- **Worker / Agent**：Agent 通过既有能力声明获知当前项目允许的真实执行能力，避免规划无法落地的生成操作。

## 目标 / 非目标

### 目标
1. 消除 `TopBar` 虚假 `GPU Ready` 误报：仅当 daemon 真实探测到可用运行时与有效权重时才显示对应能力就绪，否则明确标注 `CPU Only · 生成能力未配置/未验证`。
2. 在 `services/daemon` 与 `services/media-worker` 中建立一次性可缓存、可手动刷新的只读环境探针（`argv` + `shell:false`），返回 Python/CUDA/显存/权重路径与缺失项原因。
3. 在 `apps/web` 的 `TopBar` 能力弹出抽屉与 `ObjectEditPanel` 中，按真实探测状态分级展示「FFmpeg 确定性」「人像检测」「SAM2 掩码」「VACE 生成」状态，未就绪项显式置灰并给出缺失环境变量/运行时诊断，绝不伪造成功。

### 非目标
- **不承诺**无兼容 GPU 也可运行 VACE/SAM2 局部生成（遵守 `demo/01-product.md:63`）。
- **不自动**下载模型权重、绕过许可门禁或修改宿主 Python 环境（须遵守 `demo/09-risks-research.md:61` 默认拒绝策略）。
- **不引入**任何 Paseo、Pi 或 FilmCraft 依赖。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **契约层（`packages/contracts`）**：
   - 在 `WorkerProfileSchema`（`packages/contracts/src/v1.ts:415-425`）以**向后兼容 optional 字段**扩展：
     - `status?: "available" | "unconfigured" | "unverified" | "unavailable"`
     - `reason?: string`（脱敏诊断说明，不含绝对路径泄露给未授权方）
     - `runtime?: { accelerator?: "cpu" | "cuda" | "mps"; vramMb?: number; probeAt?: string }`
2. **媒体探测内核（`services/media-worker`）**：
   - 在 `services/media-worker/daemon_cli.py` 新增只读子命令 `probe-capabilities`，由 `AveMediaWorkerBridge` 通过参数数组 + `shell:false` + 10s 超时调用；探测 `torch.cuda.is_available()`、`sam2`/`diffusers`/`cv2`/`onnxruntime` 导入状态与 `AVE_SAM2_*` / `AVE_VACE_*` 权重文件可读性，输出纯 JSON（不接触 SQLite、不修改任何文件）。
3. **Daemon 事实源（`services/daemon`）**：
   - `AveMediaWorkerBridge`（`services/daemon/src/media-worker-bridge.ts:150-156`）汇总真实探测结果并缓存（TTL 60s，且支持 `video.v1.configure_worker` 后失效重探）。
   - `AveRpcRegistry`（`services/daemon/src/rpc-registry.ts:170-209`）的 `video.v1.get_capabilities` 仅在 `hasMaskTracking()` / `hasVace()` 且探针通过时将对应 `workerProfiles` 标记为 `status: "available"`；否则显式标记 `status: "unconfigured"` 或 `status: "unverified"` 并附带 `reason`，且不再在 `features` 中误报能力。
4. **客户端与工作台（`packages/client-sdk` + `apps/web`）**：
   - `apps/web` 仅通过 `@ave/client-sdk` 调用现有 `video.v1.get_capabilities` 与类型定义 `@ave/contracts`。
   - 修复 `apps/web/src/components/TopBar.tsx:42-46,93-97`：`gpuReady` 必须要求 `workerProfiles.some(w => (w.engine === "sam2" || w.engine === "vace") && w.status === "available")`；新增可点击能力徽章浮层，以文本+图标清晰列出各引擎状态（`已就绪` / `未配置` / `未验证`）与配置指引。
   - 在 `apps/web/src/ObjectEditPanel.tsx` 顶部接入能力状态横幅：当 `mask-tracking` 或 `vace-preview` 未就绪时，提前禁用对应按钮并展示确切原因（而非点击后报错）。
5. **Planner 边界不变**：`services/planner-worker` 仍严格保持 17 个受控工具 + `submit_edit_plan`，无 shell 或文件 I/O。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（复用现有 `video.v1.get_capabilities` 与 `video.v1.configure_worker`，维持 `scripts/check_native_rpc_surface.py` 与 `conformance/r0-baseline/verify_r0_baseline.py` 冻结的 **63 个 RPC** 不变）。
- **Schema 变更**：仅向 `WorkerProfileSchema`（`packages/contracts/src/v1.ts:415-425`）新增 optional 字段（符合 `demo/08-delivery.md:108` v1 兼容规则，不破坏 196 条 R0 fixtures）。若未来需要独立的按需重探 RPC（如 `video.v1.refresh_capabilities`），须同步走 R0 基线变更评审并更新 `check_native_rpc_surface.py` 与 `conformance/r0-baseline/`。

## 验收标准

1. **正常路径（CPU-only / 无权重环境）**：启动原生 daemon 并调用 `video.v1.get_capabilities`，返回的 `sam2.1-tiny` 与 `vace-1.3b` 条目 `status` 必须为 `"unconfigured"`，且 `TopBar` 渲染文本显示 `CPU Mode`（或 `仅确定性剪辑`），**不得出现** `GPU Ready`。
2. **正常路径（测试适配器或已配置权重环境）**：注入 `testAdapter`（或有效配置）后，`get_capabilities` 将对应引擎标为 `"available"`，`features` 包含 `mask-tracking`/`vace-preview`，UI 状态徽章准确切换并允许操作。
3. **失败路径（探针崩溃或 Python 缺失）**：当配置的 Python 解释器退出非 0、缺依赖或路径无效时，探针降级返回 `status: "unavailable"` 与脱敏 `reason`，`get_capabilities` 仍正常返回 200（不阻断 FFmpeg 确定性剪辑）。
4. **取消/超时路径**：探针子进程超时（>10s）或 daemon 停止时，通过 `AbortSignal` / `SIGKILL` 立即终止子进程，无孤儿 Python 进程残留，返回 `status: "unverified"` 与超时说明。
5. **恢复路径**：用户通过 `video.v1.configure_worker` 修正路径后，缓存失效并重新探测，前端刷新即可观察到状态由 `unconfigured` 恢复为 `available`。
6. **边界门禁**：`check_native_boundaries.py`、`check_native_rpc_surface.py`、`verify_r0_baseline.py` 全部通过。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run services/daemon/test/rpc-registry.test.ts apps/web/test/web-workbench.test.ts services/daemon/test/object-edit.e2e.test.ts`
- `pytest services/media-worker/tests`（新增 `test_probe_capabilities.py` 覆盖 CPU/缺依赖/超时路径）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **探针冷启动耗时**：导入 `torch` 在部分机器上可能耗时 2–4 秒。缓解：探测在 daemon 启动后异步后台执行或首次查询触发并缓存 60s，绝不阻塞 `get_capabilities` 对 FFmpeg 能力的快速返回。
- **信息泄露风险**：`reason` 字段可能意外带出宿主机绝对路径或环境变量值。缓解：仅返回受控枚举原因码与缺失模块名，禁止拼接 `AVE_SAM2_*` 原始路径给远程 `viewer`。

## 未验证项

以下项在本 PRD 阶段与当前无 GPU / 无头 Linux 宿主环境下**未验证**，后续交付前必须实机补测：
- 真实 GPU 硬件与真实 SAM2.1 Tiny / Wan2.1-VACE-1.3B 权重端到端探测与推理；
- Electron 真实图形窗口下的 `TopBar` 能力浮层渲染与交互；
- Android `.apk` 真机及 Windows / macOS 安装包中的打包 Python 运行时探测行为。

## 工作量估计

- **S–M（约 2–3 人日）**：契约可选字段 0.5d + Python 探针与 Daemon 缓存 1d + Web UI 修复与单测 1d。

## 优先级

**P0**（直接修复产品现存「虚假 GPU Ready」诚实性缺陷，影响所有首次启动与无 GPU 创作者）。
