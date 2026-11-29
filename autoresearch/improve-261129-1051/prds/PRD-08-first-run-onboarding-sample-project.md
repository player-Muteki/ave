# PRD-08 · 首次启动引导与内置 R0 黄金样本一键体验项目

> 候选 ID：CAN-10 · 对应 ICP 痛点：C10 · ICE：80 (I=4, C=5, E=4) · 优先级：P1

## 问题

新创作者首次启动 AVE Studio（干净 `AVE_HOME`）面临显著的冷启动摩擦：

1. `apps/web/src/components/ProjectRail.tsx:119-125` 与 `apps/web/src/App.tsx:279-287` 在 `projects.length === 0` 时仅显示一行「暂无项目，点击新建项目开始」，右侧源监视器、成片监视器与底部时间线全为空黑态，新手必须先自己找本地视频、理解不可变 CAS 导入、提交 `EditPlan`、审批再执行渲染，缺乏最短路径体验 AVE 独特闭环的机会。
2. `apps/web/src/components/AgentDock.tsx:413-425` 虽有欢迎提示卡片，但未将「导入 → 场景切点/波形分析 → 提交裁剪方案 → 审批执行 → 校验导出」五步核心闭环（`demo/01-product.md:11-18`）转化为可一步步勾选的交互引导清单。
3. 仓库已拥有确定性、免版权纠纷、由本机 FFmpeg 合成的 R0 黄金测试样本配方（`conformance/r0-baseline/generate_golden_media.py:31-60`，3 秒 25fps `smptebars + testsrc2` 明确切点 + 440Hz 立体声 AAC，且不须把 `.mp4` 提交进仓库），完全可用于按需现场生成「一键示例项目」，让创作者在零隐私顾虑、零外部下载的前提下 30 秒体验完整闭环。

## 目标用户/角色

- **桌面项目所有者（首次使用 AVE 的创作者）**：打开应用即可一键创建自带确定性示例短片的体验项目，跟着 5 步检查清单亲手完成一次审批与导出校验，而不必冒着误操作正式客户素材的心理负担。
- **远程 viewer / 远程 operator**：不触发本地示例素材生成（该操作需 `owner` 权限或通过标准上传链路进行）。

## 目标 / 非目标

### 目标
1. 在空项目态（`projects.length === 0`）下，于中央监视器空态区域与左侧 `ProjectRail` 提供清晰的「欢迎使用 AVE Studio」引导卡：提供「导入我的本地视频」与「一键体验示例项目（本地 FFmpeg 合成 3 秒含切点样片）」两个并列入口。
2. 通过原生客户端或桌面主进程在本地临时目录按 `cfr_25fps_av.mp4` 确定性配方现场合成 3 秒小样片（使用 `ffmpeg` 参数数组 + `shell:false`，绝不把媒体二进制提交进仓库），经由标准 `video.v1.create_project` + 分块上传（`create_upload`/`write_upload_chunk`/`commit_upload`）或 `import_asset` 链路写入 CAS，完整验证真实导入、SHA-256 与不可变资产保护。
3. 在体验项目中内置可关闭的「5 步上手进度条」（1. 播放源片并设置入出点 → 2. 运行切点/波形分析 → 3. 提交裁剪或 `/trim` 方案 → 4. 在审批队列确认并执行渲染 → 5. 加载成片并验证导出清单），每一步依据真实 `ProjectSnapshot` 状态自动点亮（绝不用假状态或打字动画冒充）。

### 非目标
- **不向**代码仓库提交任何 `.mp4` / `.mov` 示例媒体文件（严格遵守 `AGENTS.md` 禁止提交媒体产物规定）。
- **不跳过**人工审批门禁：示例项目中的剪辑方案仍必须由用户点击「批准并执行」，以此直观传达 AVE 的人机协作治理理念。
- **不自动**下载云端样本视频或外发任何遥测数据（严格本地优先）。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **桌面端本地示例合成器（`apps/desktop` 或 CLI 脚本）**：
   - 在 Electron 桌面主进程新增白名单受控 IPC（受 `apps/desktop/src/security.ts` 的 `isAllowedIpcChannel` 约束，例如 `ave:generate-sample-clip`），仅在受控临时目录用 `execFile(ffmpeg, [...], { shell: false, timeout: 15000 })` 生成与 `conformance/r0-baseline/generate_golden_media.py:42-55` 一致的 3 秒 25fps `cfr_25fps_av.mp4`（明确含 1.5s 处场景切点与 440Hz 音频），返回临时文件字节供渲染进程经标准 `@ave/client-sdk` `SourceImport` 分块上传进入 daemon CAS，完成后立即清理临时文件。
   - 纯浏览器开发模式下，若 `window.aveDesktop` 不可用，前端不伪造合成，而是降级提示「请拖拽任意本地 MP4，或在命令行运行 `python3 conformance/r0-baseline/generate_golden_media.py` 生成测试样片」。
2. **工作台引导视图与进度推导（`apps/web/src/workbench-state.ts` + `MonitorDeck.tsx` + `ProjectRail.tsx`）**：
   - 新增纯函数 `deriveOnboardingChecklist(snapshot: ProjectSnapshot | null, hasVerifiedExport: boolean)`，完全由真实 `snapshot.assets`、`snapshot.jobs`、`snapshot.approvals` 推导 5 个步骤的完成态，不依赖写死标记。
   - 在 `ProjectRail.tsx:119-125` 空项目区渲染「创建示例项目」按钮与可折叠的 5 步引导清单（支持永久关闭并记住于 `localStorage`）。
3. **Daemon / Planner / Media-Worker 边界不变**：示例项目 100% 复用既有 `create_project`、`create_upload`、`write_upload_chunk`、`commit_upload`、`analyze_asset`、`submit_plan`、`decide_approval`、`create_job` 链路，不新增任何特权后门或专用分支（遵守 `demo/08-delivery.md:22`）。

## 契约变更

- **RPC 数量**：**0 个新增 Daemon RPC**（维持 63 个冻结 RPC 表面不变；仅在 Electron 桌面主进程按 `isAllowedIpcChannel` 规范增加 1 个受控本地 IPC 通道 `ave:generate-sample-clip` 并补齐 `apps/desktop/test/desktop-security.test.ts`）。
- **Schema 变更**：**0 个变更**。

## 验收标准

1. **正常路径（一键创建示例项目）**：在干净 `AVE_HOME` 下点击「一键体验示例项目」，成功合成 3 秒 `cfr_25fps_av.mp4` 并通过真实上传链路入库 CAS，自动打开项目并在源监视器可播放；随后按 5 步清单完成切点分析、裁剪审批与渲染，进度条全部由真实 `ProjectSnapshot` 驱动自动点亮。
2. **失败路径（FFmpeg 不可用或磁盘空间不足）**：若本机 `ffmpeg` 缺失或合成退出非 0，返回清晰可读错误提示并清理临时文件，不残留空项目或损坏上传记录；浏览器无 `aveDesktop` 桥接时优雅隐藏一键合成按钮并给出手动拖拽/脚本指引。
3. **取消/重复点击路径**：点击创建后按钮进入加载态防止重复建项目；取消或关闭窗口时通过 `AbortSignal` 终止 FFmpeg 子进程并清理临时目录。
4. **恢复路径**：中途刷新页面或重启 daemon 后，再次打开该示例项目时，5 步引导进度条依据已持久化的资产、分析、审批与任务记录准确恢复已完成步数。
5. **安全门禁**：`apps/desktop/test/desktop-security.test.ts` 验证新增 IPC 严格校验 `senderFrame === mainFrame` 且无任意参数注入到 `ffmpeg`。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run apps/web/test/web-workbench.test.ts apps/desktop/test/desktop-security.test.ts`（覆盖 `deriveOnboardingChecklist` 与桌面 IPC 安全检查）
- `python3 conformance/r0-baseline/verify_r0_baseline.py`
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py`

## 风险

- **示例项目污染正式工作区**：老用户可能不需要示例项目。缓解：仅在 `projects.length === 0` 或命令面板手动触发时显示入口，且示例项目名称明确标注 `[示例] 快速上手`。
- **桌面打包环境内嵌 FFmpeg 路径解析差异**：缓解：复用 `apps/desktop/src/daemon-launcher.ts` 相同的打包 FFmpeg 路径解析策略，不硬编码系统 `PATH`。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实 GPU 权重（SAM2/VACE）在示例项目中的对象编辑演练；
- Electron 实机窗口下的首次启动引导排版与视频自动解码播放；
- Windows / macOS 安装包和 Android `.apk` 真机上的冷启动流程。

## 工作量估计

- **S（约 2 人日）**：纯状态检查清单函数与单测 0.5d + Electron 受控合成 IPC 0.5d + Web 空态引导与步骤条 UI 1d。

## 优先级

**P1**（显著降低创作者首次上手门槛，且 100% 复用真实导入/审批/渲染链路，无假演示分支）。
