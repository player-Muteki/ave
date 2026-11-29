# PRD-09 · 真实 Planner Provider 引导配置、加密凭据与 E02 Strict Schema 探针（R3 闭环）

> 候选 ID：CAN-06 · 对应 ICP 痛点：C1 · ICE：75 (I=5, C=5, E=3) · 优先级：P1

## 问题

`ROADMAP.md:19` 记录 R3（原生 `services/planner-worker`）的实机验证仍为「未通过 · 真实模型 provider 未接入验收」，同时 `demo/09-risks-research.md:28`（E02 必做实验）明确要求「不支持 strict JSON Schema 工具调用的模型不进入自动规划；无 accepted Plan 不执行」。当前除桌面专享 ChatGPT OAuth 外，创作者接入自带 OpenAI 兼容 API 或本地推理服务（如 Ollama / vLLM / LM Studio）存在三重障碍：

1. `services/daemon/src/planner-controller.ts:87-108` 的 `resolveProviderConfig` 仅从启动参数或进程环境变量 `AVE_PLANNER_BASE_URL` / `AVE_PLANNER_API_KEY` / `AVE_PLANNER_MODEL` 读取配置，**没有**在工作台 UI 中配置 Endpoint、测试连通性或通过系统安全凭据库（`electron.safeStorage`）持久化 API Key 的入口。
2. `apps/web/src/components/AgentDock.tsx:604-660` 的「项目模型策略」仅登记 `provider` / `modelId` / `location` 路由白名单，未与实际 Provider Endpoint 绑定，用户填完 `openai-compatible / gpt-4.1-mini` 后点击发送仍会因未设环境变量而直接撞上 `CAPABILITY_UNAVAILABLE`。
3. `services/planner-worker/src/provider.ts:123-159` 直接向 `/chat/completions` 发送包含 17 个工具的 strict schema（`services/planner-worker/src/tool-schemas.ts:9-27`），但缺少上线前的 **E02 Strict Schema 兼容自检探针**，无法区分「端点连通」「确实严格遵守 `submit_edit_plan` schema」与「弱模型返回残缺 JSON / 幻觉工具名」。

## 目标用户/角色

- **桌面项目所有者**：在「模型」设置面板中以引导方式接入本机本地模型（如 `http://127.0.0.1:11434/v1`）或自有云端 OpenAI 兼容 API，自动通过 E02 Strict Schema 兼容性探针后方才允许该模型进入自动规划。
- **远程 operator / 远程 viewer**：仅能查看当前已核验可用的模型 ID 与本地/云端标签，**绝不能**读取、修改凭据或更改 Provider Endpoint（遵守 `demo/01-product.md:25-26,87`）。
- **Agent（`planner-worker`）**：仅在独立子进程中接收单次运行所需的 Provider 配置，仍严格封闭于 17 个只读/提议工具 + `submit_edit_plan`，无法读取凭据文件或扩展工具集。

## 目标 / 非目标

### 目标
1. 建立桌面端安全的 Provider Endpoint 配置与系统凭据存储（Electron 走 `safeStorage`，参照 `apps/desktop/src/chatgpt-account.ts` 模式；无 `safeStorage` 时明确提示仅内存会话级生效、绝不明文落盘或写入日志/SQLite）。
2. 在 `services/planner-worker` 与 `services/daemon` 建立 **E02 Strict Schema 兼容探针**：向目标 Endpoint 发起一次极小 token 的合成工具调用探测（验证 `strict: true` 接受度、合法 JSON 参数解析、受控工具名约束、无未声明字段），返回结构化探测报告（`passed | schema_unsupported | auth_failed | unreachable` + 实测延迟）。
3. 强制门禁：未通过 E02 探针的模型仅可标为「未通过 E02 兼容验证」，不可设为默认自动规划模型；已通过的模型在 `AgentDock` 模型标签与 Composer 徽标中显示 `已验 Strict Schema`（并标明 `本地` 或 `云端`）。
4. 对云端自定义 Endpoint 强制复用项目级 `allowCloudModels` 开关与审批卡外发提示，防止非本机 URL 伪装为 `local` 绕过隐私边界（通过 URL 主机校验强制判定 `localhost`/`127.0.0.1`/`[::1]` 以外的地址为 `cloud`）。

### 非目标
- **不引入** Pi SDK、MCP Server 或通用插件加载器（严格遵守 ADR 012 与 `check_native_boundaries.py`）。
- **不增加** `services/planner-worker` 的工具数量（严格锁定 17 个受控工具 + `submit_edit_plan`，绝不开放 shell 或文件 I/O）。
- **不将** API Key 放入 prompt、SQLite、`ExportManifest`、诊断日志或移动端（遵守 `demo/09-risks-research.md:87`）。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **桌面主进程安全凭据管理（`apps/desktop`）**：
   - 在 `apps/desktop` 新增 `planner-provider-store.ts`，使用 `electron.safeStorage` 加密存储自定义 Provider 的 `apiKey`（非 `safeStorage` 环境退回内存态并标明 `persistent: false`），并通过受 `isAllowedIpcChannel` 约束的桌面主进程 IPC 供本地桌面窗口配置，经主进程与 daemon 的私有 IPC 通道在运行前按需注入（复用 `apps/desktop/src/daemon-launcher.ts:131-169` 的 `need-credential` 零落盘模式，不把 API Key 暴露在 WebSocket 广播或前端状态中）。
2. **E02 Strict Schema 探针（`services/planner-worker` + `services/daemon`）**：
   - 在 `services/planner-worker/src/provider.ts` 新增纯探测函数 `probeStrictToolSchema(provider, signal)`：发送一条最小合成请求验证该模型能否按 strict JSON Schema 正确触发受控工具调用并拒绝非法参数，返回 `{ ok, latencyMs, reasonCode, detail }`。
   - 在 `services/daemon/src/planner-controller.ts` 封装 `testProviderConfig(...)`，并对 `baseUrl` 执行 SSRF/隐私分类检查：仅 `127.0.0.1` / `localhost` / `::1` 允许标记为 `location: "local"`，其余远程主机强制归类 `location: "cloud"` 且必须遵守项目 `allowCloudModels` 策略。
3. **契约与 RPC 规划**：
   - 方案优先复用既有 `video.v1.configure_worker`（`MANAGE_METHODS`，仅 `owner` 可调用）传递脱敏 Provider 元数据（不含明文 key）及触发探针；若需独立只读探针回执 RPC（如 `video.v1.probe_planner_provider`），必须作为**计划内 R0 基线升级**同步更新 `packages/contracts`、`packages/domain/src/authorization.ts`、`scripts/check_native_rpc_surface.py` 与 `conformance/r0-baseline/`。
4. **工作台向导 UI（`apps/web/src/components/AgentDock.tsx`）**：
   - 在「模型」标签页新增「连接 OpenAI 兼容 / 本地模型」折叠表单（预设模板：本机 Ollama / 本机 vLLM / 自定义兼容网关），包含「测试 Strict Schema 兼容性」按钮、实时耗时/结论展示与隐私范围提醒（「仅发送最近 8 轮对话与媒体元数据，源视频永不离开本机」）。

## 契约变更

- **RPC 数量**：
  - **路径 A（零新增 RPC，推荐首期）**：复用冻结的 63 RPC 中的 `video.v1.configure_worker`（`owner` 专用）+ `video.v1.set_model_policy` + Electron 安全主进程 IPC 注入凭据，**保持 63 个 RPC 表面不变**。
  - **路径 B（如扩展为纯 Web/非 Electron 桌面管理）**：新增 `video.v1.probe_planner_provider`（归入 `MANAGE_METHODS`），则需同步更新 `scripts/check_native_rpc_surface.py`、`conformance/r0-baseline/verify_r0_baseline.py` 与 R0 契约基线（63 → 64）。
- **Schema 变更**：若选路径 A，仅向 `configure_worker` 可选配置载荷或 `ModelPolicy` 补充 optional `e02VerifiedAt` 字段（v1 向后兼容）。

## 验收标准

1. **正常路径（本地 mock / 真实兼容服务通过 E02 探针）**：输入合法 `baseUrl` + `model` 点击「测试 Strict Schema 兼容性」，探针在超时内返回 `ok: true` 与延迟，成功登记策略后在 Agent Composer 输入自然语言指令能生成真实 `EditPlan` 并进入审批队列。
2. **失败路径（弱模型不支持 Strict Schema / 401 鉴权失败 / 不可达）**：当 mock 端点返回无效 JSON、编造不存在的 `bash` 工具、HTTP 401 或超时时，探针明确返回 `schema_unsupported` / `auth_failed` / `unreachable` 并阻止设为默认自动规划模型，错误信息已脱敏不含 API Key。
3. **隐私边界校验**：将非本机 URL（如 `https://api.example.com/v1`）尝试登记为 `location: "local"` 时，服务端强制拒绝或要求开启 `allowCloudModels`，阻止绕过本地隐私策略。
4. **取消路径**：探针进行中点击「取消」或关闭窗口，`AbortSignal` 立即中止 HTTP 请求，不留悬挂状态。
5. **恢复与安全路径**：重启桌面应用后，经 `safeStorage` 加密保存的凭据可正常恢复并触发规划；远程 `operator`/`viewer` 尝试调用 `configure_worker` 或读取凭据均被 `PERMISSION_DENIED` 拦截；全仓日志/SQLite/ExportManifest 检索不到明文 API Key。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run services/planner-worker/test/planner-worker.test.ts services/daemon/test/planner.e2e.test.ts apps/desktop/test/desktop-security.test.ts`（新增 E02 探针通过/拒绝矩阵与本地主机分类测试）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **部分兼容服务商对 `strict: true` 行为不一致**：有些网关名义兼容 OpenAI 但会忽略 `additionalProperties: false`。缓解：E02 探针不仅检查 HTTP 200，还在本地用 `VideoToolCallSchema` 严格校验返回载荷，不合规直接拒载。
- **Linux 无密钥环环境 `safeStorage` 不可用**：缓解：参照 `apps/desktop/src/chatgpt-account.ts` 既有机理，诚实提示「当前系统无加密密钥环，凭据仅保留至本次退出」，绝不降级明文落盘。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实线上商业 LLM（OpenAI / 兼容云端模型）与本地 GPU 推理引擎（Ollama/vLLM）实网 E02 探针矩阵；
- 真实 GPU 权重（SAM2/VACE）联动规划；
- Electron 实机窗口下的 `safeStorage` 系统密钥环弹窗（macOS Keychain / Windows DPAPI / Linux Secret Service）；
- Android `.apk` 真机与 Windows / macOS 安装包验证。

## 工作量估计

- **M（约 3–4 人日）**：E02 探针与主机隐私分类 1d + Electron 加密凭据桥接 1d + Web 引导表单与单测/E2E 1.5d。

## 优先级

**P1**（打通 R3「真实模型 provider 接入验收」实机闭环的关键前置能力）。
