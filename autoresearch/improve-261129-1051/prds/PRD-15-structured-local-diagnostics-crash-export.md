# PRD-15 · 结构化本地诊断日志（JSONL 轮转）、Electron 崩溃捕获与脱敏诊断包导出

> 候选 ID：CAN-15 · 对应 ICP 痛点：C10 · ICE：60 (I=4, C=5, E=3) · 优先级：P2

## 问题

`demo/08-delivery.md:112-120` 与 `demo/09-risks-research.md:89` 明确规定了 AVE 的可观测性与隐私安全红线：
- 统一上下文（`traceId/projectId/jobId/requestId/sessionId`）贯穿 App → Daemon → Worker；
- 默认本地结构化 JSONL 日志，带大小/时间轮转、磁盘配额与 `dropped` 计数器；
- **白名单脱敏**：严禁记录 prompt 原文、token、`Authorization`、源像素/音频或用户绝对路径；
- Electron 启用 `crashReporter.start({ uploadToServer: false })` 本地 minidump，并监听 renderer/daemon/worker 退出与恢复；诊断导出分享前先展示文件清单并二次脱敏。

但当前代码在诊断与崩溃可观测性上几乎为空白：
1. `apps/desktop/src/main.ts:47-124` 未调用 `electron.crashReporter.start({ uploadToServer: false })`，未监听 `render-process-gone` / `child-process-gone` / daemon 异常退出事件，也未提供任何受控诊断导出 IPC（`apps/desktop/src/security.ts:1-13` 的 `ALLOWED_IPC_CHANNELS` 仅有 9 个通道，无诊断通道）。
2. `apps/desktop/src/daemon-launcher.ts:62-66` 将子进程 `stderr` 无限追加到内存数组 `stderrLines: string[]`，长时间运行既可能导致内存缓慢增长，也未做轮转落盘或敏感字段脱敏。
3. `services/daemon/src/cli.ts:1-70` 与 `services/daemon/src/daemon.ts` 仅向 stdout 输出启动 JSON，没有统一的本地轮转 JSONL 诊断记录器，创作者在遇到 FFmpeg 失败、Python Worker 崩溃或断线重连异常时，无法导出安全脱敏的诊断包用于排障。

## 目标用户/角色

- **桌面项目所有者**：应用异常退出、渲染失败或导入报错时，可通过「导出脱敏诊断包」先预览包含的文件清单与脱敏摘要，确认不含个人绝对路径、prompt 原文、素材画面和密钥后，再导出本地 `.json` / `.zip` 诊断包发给技术支持。
- **远程 operator / 远程 viewer**：绝不允许通过远程 RPC 拉取宿主机诊断日志或 minidump（防止宿主机环境信息泄露）。
- **排障工程师**：凭脱敏 JSONL 中的 `traceId`、`requestId`、`jobId`、`errorCode`、FFmpeg 版本与能力探测摘要快速复现并定位问题。

## 目标 / 非目标

### 目标
1. **本地结构化轮转 JSONL 日志器（`services/daemon`）**：
   - 日志写入 `$AVE_HOME/logs/daemon.jsonl`（权限 `0o600`），严格遵循**白名单字段**（`ts`、`level`、`component`、`event`、`traceId`、`projectId`、`jobId`、`requestId`、`sessionId`、`errorCode`、`durationMs`、`exitCode`）；
   - 单文件上限 5MB、保留最近 5 份轮转文件（总配额 ≤ 25MB），队列背压溢出时丢弃非关键 info 日志并递增 `droppedCount`；
   - 强制双层脱敏：默认不接受 prompt/token/header 字段，并对残留字符串执行正则脱敏（抹除 `Bearer ...`、`sk-...`、`AVE_OWNER_TOKEN` 及用户家目录绝对路径替换为 `<AVE_HOME>` / `<USER_HOME>`）。
2. **Electron 本地崩溃捕获与进程退出记录（`apps/desktop/src/main.ts` + `daemon-launcher.ts`）**：
   - 在 `app.whenReady()` 前启动 `electron.crashReporter.start({ uploadToServer: false })` 将 minidump 仅留存本地；
   - 监听 `win.webContents.on("render-process-gone", ...)`、`app.on("child-process-gone", ...)` 与 daemon 意外退出事件，写入本地脱敏 JSONL，并把 `daemon-launcher.ts:62-66` 的 `stderrLines` 改为有界环形缓冲区（上限 200 行 / 64KB）。
3. **预览清单 + 二次脱敏诊断包导出（`apps/desktop` + `apps/web`）**：
   - 新增受 `isAllowedIpcChannel` 约束的桌面主进程白名单 IPC：`ave:preview-diagnostics`（返回即将导出的文件清单、字节大小、脱敏规则与样本片段）与 `ave:export-diagnostics`（用户确认后经系统保存对话框写入单份脱敏 JSON 诊断包，包含系统 OS/arch、AVE 版本、脱敏 daemon JSONL 尾部、崩溃摘要、脱敏能力矩阵与 `droppedCount`，**绝不包含** SQLite 原库、CAS 媒体、prompt 原文、token 或绝对路径）。

### 非目标
- **不自动**向任何远程服务器上传日志、崩溃 minidump 或遥测指标（严格本地默认，`uploadToServer: false`，遵守 `demo/08-delivery.md:116,118`）。
- **不将**诊断导出暴露给 `services/daemon` 的网络 RPC 或移动端（仅限本机 Electron 桌面主进程，避免远程面扩大）。
- **不改变** 63 个冻结 RPC 表面与 `planner-worker` / `media-worker` 隔离边界。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **脱敏与轮转核心（`services/daemon/src/diagnostics.ts`）**：
   - 实现 `sanitizeDiagnosticRecord(record, homeDirs)` 白名单过滤与路径/凭据正则脱敏纯函数；
   - 实现 `RotatingJsonlLogger`（写入 `$AVE_HOME/logs/daemon.jsonl`，按 5MB × 5 轮转，超过配额自动清理最旧分片并统计 `dropped`）；
   - 在 `AveDaemon`、`AveRpcRegistry`、`AveJobSupervisor`、`AvePlannerController` 关键生命周期点记录结构化脱敏事件（仅记录 ID/状态/错误码/耗时，**严禁**记录 `input.prompt`、`apiKey`、`ownerToken` 或源文件路径）。
2. **桌面崩溃监听与受控导出（`apps/desktop/src/main.ts` + `security.ts` + `daemon-launcher.ts`）**：
   - 在 `security.ts:1-13` 将 `ave:preview-diagnostics`、`ave:export-diagnostics` 加入 `ALLOWED_IPC_CHANNELS` 并同步更新 `apps/desktop/test/desktop-security.test.ts`；
   - `main.ts` 启动 `crashReporter.start({ uploadToServer: false })` 并注册 `render-process-gone` / `child-process-gone` 监听；
   - `daemon-launcher.ts:62-66` 用有界环形缓冲替代无限增长的 `stderrLines`，并在写入诊断包前再执行一次二次脱敏扫描（若意外命中敏感模式则替换为 `[REDACTED]` 并计数）。
3. **工作台导出弹窗（`apps/web`）**：
   - 在命令面板（`Ctrl/Cmd+K`）与左下角状态栏提供「诊断与故障报告」入口（仅在检测到 `window.aveDesktop` 时启用）：第一步展示待导出文件清单、体积与脱敏说明，用户核对并点击「导出脱敏诊断包」后调用桌面保存对话框保存。
4. **边界保持**：`apps/web` 仍不直接接触文件系统；`services/planner-worker` 仍严格 17 工具 + `submit_edit_plan`；`services/media-worker` 无变更。

## 契约变更

- **Daemon RPC 数量**：**0 个新增 RPC**（维持 63 个冻结 RPC 表面不变；诊断能力收敛在本地 Electron 安全 IPC，不暴露至远程 WebSocket RPC 面）。
- **桌面 IPC 变更**：向 `apps/desktop/src/security.ts` 的 `ALLOWED_IPC_CHANNELS` 新增 `ave:preview-diagnostics` 与 `ave:export-diagnostics` 两个受 `mainFrame` 来源校验保护的本地通道。

## 验收标准

1. **正常路径（JSONL 轮转与白名单）**：运行 daemon 处理导入/规划/渲染事件后，`$AVE_HOME/logs/daemon.jsonl` 生成合法 JSONL 记录，含 `ts/level/event/projectId/jobId/errorCode`；写入超过轮转阈值（测试设 4KB）后自动轮转并维持总文件数 ≤ 上限，不无限膨胀。
2. **安全脱敏路径（零敏感信息泄露）**：向日志器与导出器注入包含 `Bearer secret-token`、`sk-test-123456`、`ownerToken`、用户 `prompt` 原文及 `/home/alice/private/raw.mp4` 的测试载荷，断言落盘 JSONL 与导出诊断包中**零命中**任何上述明文，路径均被脱敏且 `redactedCount > 0`。
3. **失败与背压路径**：当日志目录只读或磁盘受限时，日志器优雅降级并递增 `droppedCount`，**绝不**抛出未捕获异常影响主业务渲染或 SQLite 事务。
4. **取消路径**：用户在「预览诊断清单」弹窗点击取消，或在系统保存对话框点取消，不写出任何文件且无残留临时文件。
5. **恢复与进程崩溃路径**：在 `apps/desktop/test/desktop-security.test.ts` 验证新增 IPC 严格校验 `senderFrame === mainFrame` 且 `crashReporter` 配置为 `uploadToServer: false`；模拟 daemon 异常退出时有界缓冲区记录最后 200 行脱敏 stderr 且不发生内存泄漏。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run apps/desktop/test/desktop-security.test.ts services/daemon/test/daemon.e2e.test.ts apps/web/test/web-workbench.test.ts`（新增轮转、白名单脱敏、二次脱敏断言与桌面 IPC 安全测试）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **第三方库异常堆栈可能夹带绝对路径或非预期凭据**：缓解：实施「白名单字段 + 二次全量导出正则脱敏」双保险，任何未知字段默认丢弃不落盘。
- **频繁同步写盘拖慢高吞吐分块上传**：缓解：采用异步缓冲写入与批量 flush，并对高频 `write_upload_chunk` 仅记录聚合起止/错误事件，不逐块刷日志。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- Electron 实机窗口下的 `crashReporter` minidump 生成（Windows/macOS/Linux 原生崩溃注入）；
- Android `.apk` 真机 fatal/ANR 与脱敏 `logcat` 摘要导出；
- Windows / macOS 安装包中的文件保存对话框权限与真实 GPU 权重（SAM2/VACE）崩溃堆栈捕获。

## 工作量估计

- **S–M（约 2.5–3 人日）**：`RotatingJsonlLogger` 与白名单脱敏 1d + Electron `crashReporter` / 诊断 IPC 与有界 stderr 缓冲 1d + Web 预览清单弹窗与测试 0.5–1d。

## 优先级

**P2**（补齐 `demo/08-delivery.md:112-120` 生产可观测性与隐私安全诊断闭环，大幅降低三平台实机排障成本）。
