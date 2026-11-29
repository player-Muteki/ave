# PRD-12 · Revision-Pinned CAS 垃圾回收、磁盘配额与渲染准入保护

> 候选 ID：CAN-12 · 对应 ICP 痛点：C10 · ICE：60 (I=4, C=5, E=3) · 优先级：P1

## 问题

`demo/01-product.md:72,76` 在数据安全与资源非功能需求中明确规定：「**Revision pin 防止 GC 误删**」「**磁盘/内存准入，队列背压**」。视频创作者单次导入 4K 素材、生成代理、反复渲染预览与导出成片会迅速消耗数十 GB 磁盘空间，但当前存储与调度层完全缺乏空间治理：

1. `storage/cas/src/cas.ts:21-242` 仅提供只增不减的对象写入（`objects/<2>/<62>.blob`）和临时文件目录（`temporary/`），没有任何基于 SQLite Revision/Artifact 引用的垃圾回收（mark-and-sweep GC），也没有启动时孤儿 `.part` / 过期 `.upload` 清理逻辑。
2. `services/daemon/src/upload-manager.ts:36-65` 在接收分块上传与提交入库前从未检查目标卷剩余磁盘空间（`fs.statfs`），在磁盘接近满载时仍继续写入直至中途抛出原始 `ENOSPC` 导致半成品临时文件堆积。
3. `services/daemon/src/job-supervisor.ts:79-127` 在派发 FFmpeg 预览/成片/导出渲染任务前未执行最小剩余空间准入检查，也未向工作台展示当前 `AVE_HOME/cas` 占用容量与可回收空间。

## 目标用户/角色

- **桌面项目所有者**：在本地长时间剪辑多个项目时，清晰看到 CAS 磁盘占用与剩余空间，能安全清理未被引用的临时文件与已放弃的中间预览产物，同时 100% 保证所有受保护的源素材与 Revision 关联产物绝不被误删。
- **Worker / Daemon**：在上传、转码和导出前执行确定性磁盘准入检查，空间不足时提前优雅拒绝（`RESOURCE_EXHAUSTED` / `DISK_FULL`）而非在中途写坏磁盘。

## 目标 / 非目标

### 目标
1. **严格 Revision-Pinned Mark-and-Sweep GC（`storage/sqlite` + `storage/cas`）**：
   - 在 `AveStore` 新增只读可达哈希收集器 `collectPinnedBlobHashes()`：在单 SQLite 事务快照内遍历全部 `projects`、`assets`（`original`/`proxy`/`probe`/`presentationIndex`）、`jobs`（全部产物 `artifacts`）、`contact_sheets`、`preview_sheets`、`object_edits`、`mask_revisions` 与未过期上传的引用哈希，形成不可删除的 Pin 集合；
   - 在 `ContentAddressedStore` 新增 `sweepUnreferenced({ pinnedHashes, gracePeriodMs, dryRun })`：
     - 仅删除**同时满足**「不在 Pin 集合中」且「文件 `mtime` 早于宽限期（默认 10 分钟，防止与并发新写入竞争）」的 `.blob` 与超过宽限期的孤儿 `.part` 文件；
     - 严格禁止删除任何 `assets.original` 或任何活跃 Revision 引用的对象；支持 `dryRun: true` 先返回精确可回收文件数与字节数。
2. **磁盘准入控制（`services/daemon/src/upload-manager.ts` + `job-supervisor.ts`）**：
   - 在 `create_upload` / `commit_upload` 与 `renderPlan` / `deliverExport` 执行前调用 `statfs(casRoot)` 检查可用空间（保留可配置安全水位线，默认 `max(512MB, expectedBytes * 2)`）；不足时立即拒绝任务并返回清晰可恢复的 `INSUFFICIENT_STORAGE` / 空间不足错误提示，不污染 CAS。
3. **启动孤儿临时文件清扫与状态可见性**：
   - `AveDaemon.start()` 在恢复任务后自动清扫无对应活跃 SQLite 上传记录且超宽限期的 `.part`/`.upload` 残留文件；
   - 在工作台设置/存储卡片展示当前 CAS 已用容量、卷剩余空间及「安全预览可回收空间 / 执行清理」操作（仅 `owner` 可触发）。

### 非目标
- **不删除**用户原始源视频文件或任何仍存在项目的源资产/已批准 Revision 产物（遵守不可变源资产与 Revision pin 红线）。
- **不引入**云端冷存储归档或自动跨盘迁移。
- **不将** GC 逻辑暴露给 `apps/*` 直接操作文件系统，所有扫描与清理必须由 `services/daemon` 独占执行。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **存储与 CAS 层（`storage/sqlite` + `storage/cas`）**：
   - `AveStore` 新增 `collectPinnedBlobHashes(): Set<string>`，通过单库读事务一次性收集全部表内引用的 64 位 SHA-256 哈希，确保与写事务序列化隔离。
   - `ContentAddressedStore` 新增 `storageStats()`（`statfs` 卷可用字节 + `objects/` 与 `temporary/` 占用统计）和 `sweepUnreferenced({ pinnedHashes, gracePeriodMs, dryRun })`（删除前二次 `stat` 校验 `mtime`，记录跳过计数与回收字节数）。
2. **Daemon 准入与清扫协调（`services/daemon`）**：
   - 新增 `DiskAdmissionGuard`：由 `UploadManager`（`upload-manager.ts:36-65`）与 `AveJobSupervisor`（`job-supervisor.ts:90-127`）在写入前调用；不足时使用 `@ave/contracts` 既有错误码（如 `RESOURCE_EXHAUSTED` 或 `WORKER_FAILED` 且 `retryable: true`）返回清晰剩余/所需空间提示。
   - 并发保护：GC 运行期间获取 daemon 级互斥锁并与活跃上传/渲染任务协同，确保宽限期机制避免误删尚未写入 SQLite 的刚落盘 blob。
3. **契约与 UI 接线（`packages/contracts` + `apps/web`）**：
   - **零新增 RPC 首期路径**：通过 `video.v1.get_capabilities` 可选扩展字段返回只读存储摘要（`storage?: { freeBytes, casBytes, lowDiskWarning }`）并在 `TopBar` 发出低磁盘警告；
   - **完整手动 GC 触发路径（计划内 R0 升级）**：新增 `owner` 专用管理 RPC `video.v1.gc_storage`（输入 `{ requestId, dryRun: boolean }`，归入 `MANAGE_METHODS`），实施时须同步更新 `packages/contracts`、`packages/domain/src/authorization.ts`、`scripts/check_native_rpc_surface.py` 与 `conformance/r0-baseline/`。
4. **Planner 与 Media-Worker 边界不变**：两者均无权触发 GC 或访问 CAS 底层目录。

## 契约变更

- **RPC 数量**：
  - 磁盘准入保护 + 启动孤儿临时文件清理 + 低空间告警：**0 个新增 RPC**（维持 63 个冻结 RPC 不变，仅可选扩展 `CapabilitySetSchema`）。
  - 手动触发预览/执行 GC UI：计划新增 **1 个 RPC** `video.v1.gc_storage`（`MANAGE_METHODS`，仅 `owner` 可调用），须随计划内 R0 基线更新（63 → 64）一并评审落地。
- **Schema 变更**：仅向 `CapabilitySetSchema` 新增 optional `storage` 摘要对象（向后兼容）。

## 验收标准

1. **正常路径（Pin 保护绝对不误删）**：创建项目、导入素材、完成裁剪预览与导出后执行 `sweepUnreferenced({ dryRun: false, gracePeriodMs: 0 })`，断言全部源素材、代理、索引、QA、成片与 `ExportManifest` blob 100% 保留，`verifyBlob` 全通过；仅手工注入的无引用孤儿 `.blob` 与过期 `.part` 被清除并返回精确回收字节数。
2. **并发安全路径（宽限期防误删）**：刚刚写入 CAS 但尚未提交至 SQLite 的新 `.blob`（`mtime` 在宽限期内）在并发 GC 中必须被跳过保留，绝不导致后续提交出现 `ASSET_NOT_FOUND`。
3. **失败路径（磁盘不足准入拦截）**：通过注入模拟低剩余空间探针（低于阈值），调用 `create_upload` 或派发 `preview`/`export` 任务时立即被准入器拒绝并返回可读的空间不足错误，CAS 无残缺文件写入。
4. **权限与取消路径**：远程 `viewer` 与 `operator` 尝试调用 `gc_storage` 被服务端 `authorizeVideoMethod` 拒绝（`PERMISSION_DENIED`）；GC 执行过程中收到 `AbortSignal` 立即停止后续删除并如实汇报已回收统计。
5. **恢复路径**：模拟上传中途崩溃残留 `.upload`/`.part` 后重启 daemon，自动清扫超期孤儿临时文件，已提交项目和 Revision 数据完好无损。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run storage/cas/test/cas.test.ts storage/sqlite/test/sqlite-store.test.ts services/daemon/test/daemon.e2e.test.ts`（新增 Revision-pinned GC、宽限期并发保护、孤儿清理与低磁盘准入单测）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **漏统计某张 SQLite 表的引用导致误删（P0 数据丢失风险）**：缓解：采用保守扫描策略——除显式字段收集外，对数据库内所有 JSON 文档列额外提取匹配 `/[0-9a-f]{64}/g` 的哈希并全部加入保守 Pin 集合（宁可少删一个临时对象，绝不误删任何一个被引用对象！），并强制执行先 `dryRun` 后删除与自动化回归测试。
- **跨文件系统 `statfs` 权限差异**：缓解：若 `statfs` 在特殊挂载卷报错，记录诊断告警而不阻断正常小文件读取，写入准入退回可配置保守提示。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- Windows NTFS / macOS APFS / Linux ext4 实机大素材（>10GB）卷满注入与克隆写时复制（`COPYFILE_FICLONE`）空间核算；
- 真实 GPU 权重（SAM2/VACE）产生的大规模中间帧/掩码产物 GC 压力测试；
- Electron 实机窗口下的存储面板与 Android `.apk` 真机低空间提示。

## 工作量估计

- **M（约 3 人日）**：SQLite 保守 Pin 收集与 CAS 安全 GC 1.5d + 磁盘准入拦截与启动清扫 1d + 测试与 UI 低空间告警 0.5d。

## 优先级

**P1**（直接落实 `demo/01-product.md:72,76` 数据安全与磁盘稳定性底线，防止创作者本机磁盘被不可控撑爆）。
