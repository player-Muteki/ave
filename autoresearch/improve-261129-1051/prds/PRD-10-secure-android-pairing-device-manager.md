# PRD-10 · Android 远程配对安全改造（免 `ownerToken` 一次性二维码配对 + 桌面设备管理/撤销 UI）

> 候选 ID：CAN-07 · 对应 ICP 痛点：C7 · ICE：75 (I=5, C=5, E=3) · 优先级：P0

## 问题

`demo/01-product.md:47,74`（F-10 Android 远程）与 `demo/09-risks-research.md:74,88` 明确要求配对邀请必须「短时一次性、最小权限、设备可即时撤销、不向移动端泄露高权限密钥」。但代码审查发现当前配对闭环存在严重安全架构缺陷与可用性断点：

1. **高权限 `ownerToken` 泄露缺陷**：`apps/mobile/src/supervisor-model.ts:74-88` 在移动端兑换邀请码时，必须使用 `auth: { kind: "localOwner", token: options.ownerToken }` 连接 daemon 才能调用 `video.v1.redeem_invitation`（因为 `packages/domain/src/authorization.ts:38-46` 将 `redeem_invitation` 放在 `MANAGE_METHODS` 仅允许 `owner` 调用，且 `services/daemon/src/ws-server.ts:225-235` 的 `hello` 握手不支持邀请码直兑）。将桌面 `ownerToken` 传给待配对手机直接破坏了最小权限隔离原则。
2. **桌面端零设备配对与撤销 UI**：`services/daemon/src/rpc-registry.ts:606-620` 虽已实现 `video.v1.create_invitation` 与 `video.v1.revoke_device`，但 `apps/web` 中没有任何入口让桌面所有者选择角色（`viewer`/`operator`）、限定项目范围（`projectIds`）、设置短时有效期（如 5 分钟）、生成配对二维码或一键撤销已配对手机。
3. **移动端配对交互停留在原始调试表单**：`apps/mobile/src/App.tsx:88-94` 要求用户手动输入 `wsUrl`、`deviceId` 和 `credential` 三个长字符串，没有扫码/粘贴一次性配对码的流程，且连接后缺少已配对设备的本地安全凭据持久化提示与一键解绑。

## 目标用户/角色

- **桌面项目所有者**：在桌面工作台「远程设备」面板中为某一台手机生成限定项目范围、限定角色（`viewer` 或 `operator`）、默认 300 秒过期的一次性配对二维码/短码，并可随时查看与即时踢断已配对设备。
- **远程 operator / 远程 viewer（Android）**：扫描二维码或粘贴一次性配对码即可完成无 `ownerToken` 暴露的安全配对，自动获得受限设备凭据并建立会话；被撤销后 WebSocket 立即断开（复用 `services/daemon/test/daemon.e2e.test.ts` 已验证的即时断连机制）。

## 目标 / 非目标

### 目标
1. **彻底消除移动端接触 `ownerToken`**：在 `packages/protocol` 与 `services/daemon/src/ws-server.ts` 新增受限率控的一次性配对握手帧（`kind: "pair_redeem"`, `{ invitationId, token, deviceLabel }`），由 daemon 直接验证一次性邀请、签发 `{ deviceId, credential, principal }` 后立即作废该邀请，全程无需 `ownerToken` 且绝不授予 `owner` 角色。
2. **在桌面端工作台新增「远程监督设备」管理抽屉**：
   - 创建邀请：选择角色（`viewer` 只读 / `operator` 可审批与取消）、勾选授权项目（严格遵循 `projectIds` 最小范围）、选择 TTL（60s / 300s / 900s），调用 `video.v1.create_invitation` 后本地渲染纯前端 SVG 二维码（无外部在线二维码 API 请求）及可复制一次性配对 URI（`ave-pair://v1?ws=...&inv=...&tok=...`）与剩余倒计时；
   - 设备撤销：列出当前已配对设备与历史撤销状态，点击「立即撤销」调用 `video.v1.revoke_device` 并实时踢断该设备所有活跃 WebSocket 连接。
3. **升级 `apps/mobile` 配对入口与角色态展示**：
   - `MobileSupervisorSession.pairAndConnect` 支持仅凭 `{ url, invitation: { invitationId, token } }` 经 `pair_redeem` 完成配对（弃用并移除移动端传入 `ownerToken` 兑换路径）；
   - `apps/mobile/src/App.tsx` 支持扫码/粘贴 `ave-pair://` 配对码、展示当前连接角色（`viewer` 隐藏审批/取消按钮）、连接状态与过期 revision 警示。

### 非目标
- **不实现**公网零知识 E2EE Relay（`services/relay` 按 ADR 012 延后至 v1 之后，本 PRD 聚焦局域网/VPN 直连认证配对）。
- **不承诺**多用户协作或向不可信公网暴露明文 WS（遵守 `demo/01-product.md:30` 与 `demo/08-delivery.md:97`）。
- **不在**移动端引入桌面时间线编辑或掩码点选能力。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **协议与认证握手（`packages/protocol/src/messages.ts` + `services/daemon/src/ws-server.ts`）**：
   - 在 `packages/protocol` 定义 `PairRedeemFrameSchema`（`{ kind: "pair_redeem", invitationId, token, deviceLabel? }`）与 `PairRedeemAckSchema`（`{ kind: "pair_redeem_ack", deviceId, credential, principal }`）。
   - `AveWsServer` 在未认证连接上仅允许处理 `hello` 与 `pair_redeem` 两类帧；对 `pair_redeem` 施加严格内存速率限制（例如每 IP 每分钟最多 5 次失败尝试，防暴力猜解 token），成功后消费 SQLite 中的一次性邀请并关闭临时配对会话或直接升级为 `device` 认证会话。
   - 保留 `video.v1.redeem_invitation` RPC 以维持 R0 63 RPC 契约向后兼容，但将其限定为向后兼容路径并禁止移动端 UI 使用 `ownerToken`。
2. **Client SDK（`packages/client-sdk/src/client.ts`）**：
   - 新增 `AveClient.redeemPairingInvitation({ url, invitationId, token, deviceLabel, WebSocketImpl })` 静态方法，严格通过 `pair_redeem` 协议帧换取 `PairedDeviceCredential`，彻底移除对 `ownerToken` 的依赖。
3. **桌面设备管理 UI（`apps/web`）**：
   - 在 `TopBar` 新增「远程设备」按钮打开管理抽屉；仅通过 `@ave/client-sdk` 调用 `video.v1.create_invitation` 与 `video.v1.revoke_device`；
   - 若需展示历史已配对设备清单，需列出计划内新增只读 RPC `video.v1.list_devices`（归入 `MANAGE_METHODS`，仅 `owner` 可查），并在「契约变更」中明确走 R0 基线更新流程；在基线更新前，桌面端可先行展示本次会话及刚创建的设备撤销入口，不绕过 RPC 边界读取 SQLite。
4. **移动端监督模型与视图（`apps/mobile/src/supervisor-model.ts` + `App.tsx`）**：
   - 更新 `pairAndConnect` 使用 `AveClient.redeemPairingInvitation`；新增 `parsePairingUri(uri)` 纯函数并单元测试；在 `App.tsx` 按 `principal.role === "viewer"` 自动隐藏批准/驳回/取消按钮。
5. **Planner 与 Media-Worker 边界不变**：两者均不涉及设备配对与凭据。

## 契约变更

- **协议帧变更（`packages/protocol`）**：新增 WebSocket 控制帧 `pair_redeem` / `pair_redeem_ack`（不破坏现有 `hello` / `rpc` / `event` 帧）。
- **RPC 数量**：
  - 核心免 `ownerToken` 配对与撤销：**0 个新增 RPC**（复用冻结 63 RPC 中的 `video.v1.create_invitation`、`video.v1.revoke_device`）；
  - 持久化已配对设备列表（完整设备管理面板）：计划新增 **1 个 RPC** `video.v1.list_devices`（`MANAGE_METHODS`，仅 `owner` 权限），实施时必须同步更新 `packages/contracts/src/v1.ts`、`packages/domain/src/authorization.ts`、`scripts/check_native_rpc_surface.py` 与 `conformance/r0-baseline/`（63 → 64，7 → 8 manage methods）。

## 验收标准

1. **正常路径（免 `ownerToken` 配对与授权访问）**：桌面所有者为项目 P1 生成 `operator` 一次性邀请（TTL=300s），移动端仅使用 `{ url, invitationId, token }`（零 `ownerToken`）成功兑换得到受限 `deviceId + credential`，仅能访问 P1 并可批准/取消任务；尝试访问未授权项目 P2 被拒绝（`PERMISSION_DENIED`）。
2. **正常路径（即时撤销）**：桌面端点击「撤销设备」调用 `video.v1.revoke_device`，移动端活跃 WebSocket 在 1 秒内被 daemon 主动断开，后续重连使用旧凭据返回 `UNAUTHENTICATED`。
3. **失败路径（重放、过期与暴力破解）**：同一一次性邀请第二次调用 `pair_redeem` 被拒绝；超过 TTL 的邀请被拒绝；连续错误 token 超过限流阈值触发拒绝并返回脱敏错误。
4. **权限隔离路径**：`viewer` 设备在移动端 UI 不显示写操作按钮，且直接发送 `decide_approval` / `control_job` / `revoke_device` 均被服务端拦截。
5. **取消与恢复路径**：桌面端在二维码展示中关闭面板或取消邀请（或邀请过期）不会留下未授权设备；已配对手机重连时通过 `device` 凭据恢复会话并用 `snapshot + events(afterSeq)` 补拉事件。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run packages/protocol/test/protocol.test.ts packages/domain/test/authorization.test.ts apps/mobile/test/mobile-supervisor.test.ts services/daemon/test/mobile-supervisor.e2e.test.ts services/daemon/test/daemon.e2e.test.ts`（新增免 `ownerToken` `pair_redeem`、重放拒绝、过期拒绝、限流与即时踢断测试）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **局域网监听地址安全**：当前 daemon 默认绑定 `127.0.0.1`（`services/daemon/src/daemon.ts:117`），开启局域网手机连接前必须由桌面所有者显式开启局域网监听并校验 TLS/明文风险提示。缓解：在桌面「远程设备」面板明确提示局域网监听开关及「仅限受信局域网，公网需等待 E2EE Relay / TLS」。
- **配对二维码被旁人偷拍**：缓解：默认 TTL 仅 300 秒且严格单次消费，配对成功后桌面立即弹出「新设备已配对（角色/项目）」通知并提供一键撤销按钮。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- Expo Android `.apk` 真机构建、摄像头扫码（`expo-camera`）权限流与系统 Keystore 安全存储；
- Android 真机后台切回、Wi-Fi/蜂窝切换与弱网重连（E10）；
- Electron 实机窗口下的局域网防火墙弹窗与 Windows / macOS 安装包网络权限；
- 真实 GPU 权重（SAM2/VACE）任务在手机端实时进度监督。

## 工作量估计

- **M（约 3–4 人日）**：`pair_redeem` 协议与 daemon 限流握手 1d + Client SDK 与 Mobile 改造 1d + Web 桌面二维码/设备管理抽屉 1.5d + E2E 安全矩阵 0.5d。

## 优先级

**P0**（修复现存 `ownerToken` 暴露给移动端的重大安全设计缺口，并打通 R5 Android 配对体验）。
