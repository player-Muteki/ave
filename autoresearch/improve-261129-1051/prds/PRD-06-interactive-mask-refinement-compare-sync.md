# PRD-06 · 对象编辑交互式正/负点选掩码精修与 50/50 对比监视器同步播放

> 候选 ID：CAN-08 · 对应 ICP 痛点：C4 · ICE：80 (I=5, C=4, E=4) · 优先级：P1

## 问题

`demo/01-product.md:42-43`（F-05 真实局部生成、F-06 交互审查）明确要求「点选/框选 → SAM2 mask → 人工修正 → 原/结果并排对比、帧步进」，且外部创作者调研表明，AI 视频去物最大的质量败因是掩码漏掉阴影/边缘与多帧纹理闪烁（texture boiling）。当前后端虽已实现点选掩码与分屏框架，但前端闭环存在两处关键缺口：

1. `services/daemon/src/rpc-registry.ts:678,689` 与 `services/daemon/src/media-worker-bridge.ts:278-418,457-506` 已完整实现 `video.v1.inspect_frame`（支持传入 `points: Array<{ x, y, foreground: boolean }>` 返回实时叠加预览 JPEG 与 `labelSha256`）和 `video.v1.create_mask_revision`（按审查哈希固化二值掩码并生成审批）。
2. 但 `apps/web/src/ObjectEditPanel.tsx:126-130` 在 `awaiting_mask_review` 阶段仅渲染了一张不可交互的静态 `<img>` 和「批准掩码 / 驳回并重新生成掩码」按钮，创作者**无法**直接在画面上点击添加前景点（含阴影/附属物）或背景排除点（保护邻近人物/背景）来精修掩码。
3. `apps/web/src/components/MonitorDeck.tsx:484-523` 的 50/50 对比 Split 视图中，叠加的源视频 `<video src={sourceMediaUrl} muted playsInline />` **没有绑定 `ref`、没有同步 `play/pause/seeking/currentTime`**，播放成片时左侧原片静止在第 0 帧，无法逐帧核对边缘光晕、纹理闪烁与掩码外保真度。

## 目标用户/角色

- **桌面项目所有者**：在对象编辑单帧审片时通过左键（前景+）/右键或模式切换（背景-）点选精修掩码，实时核对前景像素面积变化后再保存；并在成片生成后使用逐帧同步的 50/50 Split 视图对比原片与结果。
- **远程 viewer / 远程 operator**：手机端不承担精细掩码点选（严格遵守 `apps/mobile/src/supervisor-model.ts:20-27` 与 `demo/01-product.md:9`），仅审批已保存的掩码修订与审片视频。

## 目标 / 非目标

### 目标
1. 在 `ObjectEditPanel.tsx` 为 `awaiting_mask_review`（及独立锚帧检查入口）接入交互式点选掩码画布：
   - 左键/前景模式添加前景点（绿色 `+` 标记），右键/背景模式添加排除点（红色 `-` 标记），支持撤销上一点、清空重来与缩放查看；
   - 坐标严格按原视频光栅尺寸 `(width, height)` 归一化映射并做边界钳位（防止超出 `0..width-1` / `0..height-1` 触发 `INVALID_ARGUMENT`）；
   - 点选后节流调用现有 `video.v1.inspect_frame`，校验返回的 `InspectFrameHeaderSchema` 与 `previewSha256` 后刷新叠加预览图并展示 `foregroundPixels` 占比；
   - 确认满意后调用现有 `video.v1.create_mask_revision`（携带 `expectedLabelSha256` 与 `expectedPreviewSha256` 防篡改）保存新的掩码修订并进入审批。
2. 修复 `MonitorDeck.tsx:484-523` 的 50/50 Split 对比同步引擎：
   - 为源视频叠加层绑定独立 `compareSourceVideoRef`，按当前 `trimStartSec` 偏移量与 `programVideoRef` 双向同步 `play`、`pause`、`ratechange`、`seeking`、`seeked` 以及 `requestAnimationFrame` 漂移校正（阈值 > 1 帧间隔即对齐）；
   - 新增「单帧步进（-1f / +1f）」与「纯原片 / 50-50 / 纯成片」快速切换，便于人工肉眼检查掩码边缘光晕与纹理闪烁。

### 非目标
- **不承诺**单帧点选即可无人工修正地可靠传播到任意长镜头或严重遮挡镜头（遵守 `demo/01-product.md:62`）。
- **不将**精细掩码点选画布下放到 `apps/mobile`（手机仅作远程监督端）。
- **不新增**自动阴影/反射因果消除算法（属于模型能力范畴，超出本交互精修 PRD 范围）。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **坐标映射与漂移同步纯函数（`apps/web/src/workbench-state.ts`）**：
   - 新增 `mapCanvasClickToSourcePixel(clickX, clickY, rectWidth, rectHeight, sourceWidth, sourceHeight)`：处理等比缩放与边界钳位，返回整数像素坐标；
   - 新增 `computeCompareSourceTime(programTimeSec, trimStartSec, sourceDurationSec)`：计算 Split 视图中源视频对应的精确目标时间。
2. **交互式点选掩码组件（`apps/web/src/ObjectEditPanel.tsx`）**：
   - 仅通过 `@ave/client-sdk` 的 `client.callBinary("video.v1.inspect_frame", ...)` 与 `client.call("video.v1.create_mask_revision", ...)` 通信，绝不绕过 daemon 访问 CAS 或 Python 脚本。
   - 在点选请求飞行中（`inspecting === true`）排队最新一次点选状态，避免并行触发 `WORKER_BUSY`（`media-worker-bridge.ts:296-298`）；若收到 `CAPABILITY_UNAVAILABLE`（SAM2 未配置），直接给出明确提示而不进入死循环。
   - 保留完整的前景点/背景点列表及「撤销 / 重置 / 保存为新掩码修订」操作，并支持键盘快捷键（`+`/`-` 切换正负点、`Ctrl+Z` 撤销点、`Enter` 保存）。
3. **对比监视器同步播放（`apps/web/src/components/MonitorDeck.tsx`）**：
   - 接入 `compareSourceVideoRef` 与 `trimStartOffsetSec` prop，监听 `programVideoRef` 的 `play`、`pause`、`seeked`、`timeupdate` 事件同步驱动源视频；在分屏模式下启用逐帧步进按钮并标注当前偏移时间码。
4. **Daemon 与 Worker 边界不变**：`services/daemon` 独占 `inspect_frame` / `create_mask_revision` 校验与 `label.raw` 二值完整性检查；`services/media-worker` 继续以参数数组 + `shell:false` 调用 `inspect_mask.py`；`services/planner-worker` 无变更。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（全部复用现有冻结的 63 RPC 中的 `video.v1.inspect_frame`、`video.v1.create_mask_revision`、`video.v1.get_mask_revision`、`video.v1.review_object_mask`）。
- **Schema 变更**：**0 个变更**。

## 验收标准

1. **正常路径（点选精修与保存）**：在支持掩码探针（或 `testAdapter.inspectMask`）的环境中，点击预览画布添加前景点与背景排除点，准确映射至源视频光栅像素并调用 `video.v1.inspect_frame`，预览叠加图与 `foregroundPixels` 实时更新；点击「保存新掩码修订」成功调用 `create_mask_revision` 并校验 `expectedLabelSha256` / `expectedPreviewSha256` 一致。
2. **正常路径（50/50 对比同步）**：开启 Split 对比后播放、暂停、拖动进度条或单帧步进 `Program` 视频时，左侧 `Source` 叠加视频按 `trimStartSec + programTime` 同步播放/定格，帧漂移不超过 1 帧间隔。
3. **失败路径（无前景点 / SAM2 不可用 / Worker 繁忙）**：仅点选背景点未选前景点时前端禁用提交并提示「至少需要一个前景点」；若后端返回 `CAPABILITY_UNAVAILABLE` 或 `WORKER_BUSY`，清晰展示可恢复错误并保留用户已标点位供重试。
4. **取消路径**：用户在点选精修中途点击「清空/取消」或切换素材，立即丢弃未保存点位并忽略过期的 `inspect_frame` 响应，不污染已批准掩码。
5. **恢复路径**：保存新掩码修订后刷新页面或重启 daemon，通过 `video.v1.get_mask_revision` 校验哈希并完整恢复最新修订图。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run apps/web/test/web-workbench.test.ts services/daemon/test/object-edit.e2e.test.ts`（新增坐标映射与对比时间同步单测，以及点选调用 `inspect_frame` / `create_mask_revision` 集成断言）
- `AVE_TEST_CHROMIUM=/usr/bin/google-chrome npx vitest run services/daemon/test/workbench.e2e.test.ts`（在有 Chromium 宿主验证画布点击与 Split 同步）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py`

## 风险

- **高延迟环境下连续点击触发 `WORKER_BUSY`**：SAM2 单帧推理在消费级 GPU 上可能需要 200ms–1.5s。缓解：前端实行单飞行队列（in-flight + latest pending）合并快速点击，显示局部微调加载指示器。
- **浏览器 `<video>` 精确 seek 精度受关键帧间隔影响**：部分长 GOP 源视频的 HTML5 `currentTime` 定位存在轻微偏差。缓解：在对比工具栏显式标注「代理帧同步误差参考值」，最终严格逐帧校验仍依赖服务端 `inspect_frame` 与 FFmpeg 索引。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实 GPU 硬件与真实 SAM2.1 Tiny 权重下的交互点选延迟（E07 实验指标）；
- Electron 实机窗口下的高 DPI 画布坐标映射与双 `<video>` 硬件解码同步流畅度；
- Windows / macOS 安装包与 Android `.apk` 真机（注：Android 不承载点选编辑，仅验证审批流衔接）。

## 工作量估计

- **M（约 3 人日）**：坐标映射与点选画布组件 1.5d + 50/50 对比双视频同步 1d + 单测与 E2E 补齐 0.5d。

## 优先级

**P1**（补齐 F-05/F-06 局部掩码人工修正与逐帧对比核心体验，且复用已完备的后端二进制 RPC）。
