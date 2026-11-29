# PRD-13 · E12 自动 QA 人工标定工作流与「软报告 vs 硬门禁」分离治理

> 候选 ID：CAN-13 · 对应 ICP 痛点：C9 · ICE：60 (I=4, C=5, E=3) · 优先级：P2

## 问题

`demo/01-product.md:56,100` 与 `demo/09-risks-research.md:38,94`（E12 自动 QA 实验与未验证声明清单）明确划定了两条红线：「**自动质量指标作硬门必须先经人工标注集标定**」「**未标定只报告，最终人工审批不可移除**」。但当前代码将未经标定的启发式阈值直接硬编码为自动通过/失败门禁：

1. `packages/contracts/src/v1.ts:1507-1511` 硬编码了 `OBJECT_EDIT_QA_LIMITS = { residualRatioMax: 0.02, completeRatioMin: 0.98, flickerRatioMax: 0.05 }`，没有任何标定数据集版本、误报率（FPR）/漏报率（FNR）统计或人工审阅元数据。
2. `packages/domain/src/object-qa.ts:34-58` 的 `evaluateObjectQa` 将上述硬编码常数直接算作 `verdict.passed`，并在 `storage/sqlite/src/repositories/object-edit-repository.ts:393-404` 中据此直接把对象编辑工作流转入 `completed` 或 `failed` 终态——既可能误杀肉眼完全可用的好镜头（高误报），也可能把存在明显阴影/纹理闪烁的坏镜头自动标为 `completed`（高漏报）。
3. `apps/web/src/ObjectEditPanel.tsx:157` 仅以纯文本打印 `残留率 X · 完整率 Y · 闪烁率 Z`，不告知创作者「该指标尚未经 E12 标定，仅供参考」，也没有提供结构化的人工审片评分/瑕疵标注（如 `残留` / `闪烁` / `边缘光晕` / `阴影未去`）供离线标定集持续校准阈值。

## 目标用户/角色

- **桌面项目所有者**：在审看局部去人/去物成片时，清楚区分「确定性硬门禁（G0–G2：哈希、全片解码、时间基、音画时长，必须 100% 通过）」与「未标定 AI 视觉软报告（残留/完整/闪烁，仅供参考，仍由人类拍板）」，并可在审片时一键记录人工视觉评判结果。
- **质量与算法评审者（团队内部 E12 实验）**：导出本地脱敏的人工标注集（不含原视频像素，仅存指标向量、人工 verdict 与瑕疵标签）运行离线标定脚本计算 ROC/FPR/FNR，生成带版本哈希的 `qa-calibration-profile.json`。
- **远程 operator / 远程 viewer**：在监督端明确看到哪些 QA 项属于硬门禁、哪些属于未标定软提示，避免误把自动数字当成最终质量保证。

## 目标 / 非目标

### 目标
1. **严格分离「确定性硬门」与「未标定视觉软报告」**：
   - 在 `packages/domain/src/object-qa.ts` 新增 `QaGateMode = "advisory_uncalibrated" | "calibrated_gate"` 与 `QaCalibrationProfile`（含 `profileId`、`datasetSha256`、`sampleCount`、`measuredFpr`、`measuredFnr`、`calibratedAt`、`reviewer`）；
   - 默认内置配置必须明确标记 `mode: "advisory_uncalibrated"`；在未加载经人工标定且签收的 `QaCalibrationProfile` 前，`evaluateObjectQa` 返回 `advisoryOnly: true`，UI 显式提示「AI 质量指标未标定，仅供参考，最终仍须人工审片确认」。
2. **补全 `ObjectEditPanel.tsx:157` 审片解释与瑕疵反馈视图**：
   - 将三项指标以进度条+文字+阈值说明呈现（说明每项含义与当前模式为 `未标定软参考` 还是 `已标定基线`）；
   - 保持人工最终交付审批不可跳过（即使所有自动指标显示通过，仍须经用户审片批准导出）。
3. **提供 E12 离线标定脚本（`conformance/` 或 `scripts/`）**：
   - 输入人工标注的 JSONL（样本 ID、实测 `residualRatio`/`completeRatio`/`flickerRatio`、人工裁决 `accept`/`reject`、瑕疵标签），输出混淆矩阵、FPR、FNR、推荐阈值及签收清单，只有人工审阅确认后方可更新产品内标定配置。

### 非目标
- **不宣称**存在适用于所有题材/场景的通用 AI QA 阈值（严格遵守 `demo/09-risks-research.md:94`）。
- **不移除**任何人工交付审批步骤，即使未来完成 E12 标定，自动 QA 也只能拦截明显坏片、绝不自动放行最终交付。
- **不自动**上传用户视频帧或标注数据至云端（默认 100% 本地保留）。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **契约层（`packages/contracts/src/v1.ts:1513-1521`）**：
   - 向 `ObjectQaReportSchema` 以**向后兼容 optional 字段**扩展：
     - `calibrationStatus?: "uncalibrated_advisory" | "calibrated"`
     - `calibrationProfileId?: string`
     - `humanReviewVerdict?: "accepted" | "rejected" | "pending"`
     - `defectTags?: Array<"residual" | "flicker" | "edge_halo" | "shadow_mismatch" | "identity_drift">`
   - 保持 R0 196 条既有 fixtures 与 63 个 RPC 100% 兼容。
2. **领域层（`packages/domain/src/object-qa.ts`）**：
   - 扩展 `evaluateObjectQa(report, profile?)`：返回 `{ passed, advisoryOnly, calibrationStatus, checks, failed, summary }`；当 `profile` 缺失或 `profile.calibrated !== true` 时强制 `advisoryOnly = true`；保留既有 `passed` 字段语义确保现有单测不回归，同时向调用方提供 `advisoryOnly` 信号供 UI 明确区分。
   - 在 `storage/sqlite/src/repositories/object-edit-repository.ts:393-404` 保留 6 态状态机不变量（确保 `verify_r0_baseline.py` 6 objectEdit states 校验通过），同时记录 `calibrationStatus: "uncalibrated_advisory"`，并在 `humanReviewVerdict` 存在时一并持久化供后续审计。
3. **前端审片卡片（`apps/web/src/ObjectEditPanel.tsx` + `MonitorDeck.tsx`）**：
   - 仅通过 `@ave/client-sdk` 与 `@ave/contracts` 渲染 `wf.qa` 与 `qaSummary`：
     - 明确分栏展示「确定性技术门禁（G0–G2：全片解码 / 时钟 / 响度）」与「视觉质量参考（未标定软报告）」；
     - 在视觉参考区块显示醒目非颜色徽标 `[未标定 · 仅供参考]` 与每项指标中文解读。
4. **E12 离线标定工具（`scripts/calibrate_object_qa.py`）**：
   - 纯 Python 标准库脚本，读取本地人工标注 JSONL，网格搜索最优阈值并输出 FPR/FNR/Precision/Recall 报告，绝不接触运行中 daemon SQLite。
5. **Planner 与 Media-Worker 边界不变**：`planner-worker` 保持 17 工具 + `submit_edit_plan`；`media-worker` 继续以 `argv + shell:false` 计算确定性指标。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（复用冻结 63 RPC 中的 `video.v1.record_object_qa`、`video.v1.get_object_edit`、`video.v1.get_qa_summary`）。
- **Schema 变更**：仅向 `ObjectQaReportSchema` 新增 optional 标定与人工瑕疵标签字段，向后兼容 R0 fixtures。

## 验收标准

1. **正常路径（默认未标定软报告态）**：记录对象编辑 QA 指标后，`evaluateObjectQa` 返回 `advisoryOnly: true` 与 `calibrationStatus: "uncalibrated_advisory"`；`ObjectEditPanel` 明确显示「未标定 · 仅供参考」及三项指标明细，且不影响最终必须人工审批导出的流程。
2. **正常路径（加载已标定配置）**：单元测试传入完整人工签收的 `QaCalibrationProfile`（含 `datasetSha256`、`measuredFpr`/`measuredFnr`、`reviewer`）后，`evaluateObjectQa` 准确切换为 `advisoryOnly: false` 并按标定阈值计算 `checks`。
3. **失败路径（残缺标定配置 / 非法指标）**：传入 `frames === "0"`、越界比例或缺少 `reviewer`/`datasetSha256` 的伪标定配置时，抛出 `INVALID_ARGUMENT` 或强制降级为 `advisoryOnly: true`，绝不伪装为已标定硬门。
4. **取消/重审路径**：若自动指标软报告通过但创作者肉眼发现边缘光晕/残留，创作者可驳回/重新开启对象编辑并记录 `defectTags`，不会因自动分数达标被强行放行。
5. **离线标定脚本验证**：对合成标注样本集运行 `scripts/calibrate_object_qa.py`，可复现输出精确的 FPR、FNR 与建议阈值 JSON。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run packages/domain/test/domain.test.ts services/daemon/test/object-edit.e2e.test.ts apps/web/test/web-workbench.test.ts`
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`

## 风险

- **过度复杂的标注 UI 增加普通创作者负担**：缓解：瑕疵标签与反馈均为可选折叠项，不增加日常审批点击步数。
- **团队误用合成样本充当真实 E12 标定集**：缓解：`QaCalibrationProfile` 必须显式记录 `sourceCorpusType: "real_human_labeled"` 与具名 `reviewer`，合成测试夹具只允许用于脚本单测。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 基于真实 GPU（SAM2 + Wan2.1-VACE-1.3B）在 10 类真实镜头语料上生成的真实人工标注 E12 标定数据集；
- Electron 实机窗口下的 QA 指标分栏排版；
- Android `.apk` 真机及 Windows / macOS 安装包中的 QA 报告展示。

## 工作量估计

- **S–M（约 2–2.5 人日）**：契约可选字段与 `object-qa.ts` 标定模式 1d + Web 软/硬门分栏展示 1d + E12 离线标定脚本与单测 0.5d。

## 优先级

**P2**（确保局部生成正式启用前不违背 E12 科学治理底线，防止未标定指标误杀好片或漏放坏片）。
