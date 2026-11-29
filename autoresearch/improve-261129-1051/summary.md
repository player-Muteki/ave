# Autoresearch `improve` 总结报告 — `improve-261129-1051`

- **模式**：`improve`（15 次迭代，验证门禁 = `AGENTS.md` 8 项门禁，本地逐篇提交，未推送）
- **基线提交**：`e6bf6c7`
- **结果统计**：共执行 **15** 轮迭代，保留（`keep`）**15** 篇 PRD，丢弃（`discard`）**0** 篇，结论 **`CONVERGED`**
- **门禁回归检查**：基线 7/8 PASS（非浏览器 Vitest 21/21 文件、85/85 用例全过；仅 `workbench.e2e.test.ts` 因沙箱缺 Chromium 失败），最终 7/8 PASS + 85/85 非浏览器 Vitest 全过，**零回归**。

---

## 1. PRD 排序总表（按优先级与 ICE 排序）

| 序号 | PRD | 候选 ID | 痛点 | 优先级 | ICE | 契约 RPC 变化 | 本地提交 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | [PRD-01 · 真实能力探测与 GPU/SAM2/VACE 诚实状态 UI](prds/PRD-01-honest-gpu-capability-probe.md) | CAN-01 | C2 | **P0** | 125 | 0 新增（扩展 `WorkerProfile` 可选字段） | `1f596d0` |
| 2 | [PRD-02 · 审批前成本上限、外发目的地与 EditPlan 结构化 Diff 审查卡](prds/PRD-02-pre-approval-cost-privacy-diff.md) | CAN-02 | C3 | **P0** | 100 | 0 新增（复用 `get_plan` 与 `ApprovalRequest`） | `30318a8` |
| 3 | [PRD-03 · ExportManifest 查看器与一键全片交付校验](prds/PRD-03-export-manifest-viewer-verify.md) | CAN-03 | C6 | **P0** | 100 | 0 新增（复用 `get_export_summary` + `verify_export`） | `d1d2392` |
| 4 | [PRD-04 · 崩溃恢复可见性、中断任务对账横幅与暂停/恢复/重试控制闭环](prds/PRD-04-crash-recovery-job-controls.md) | CAN-04 | C8 | **P0** | 100 | 0 新增（复用 `control_job` 四动作） | `93c5c5b` |
| 5 | [PRD-05 · E06 媒体体检与 VFR / 非零 PTS / 多流 / 色彩保真预检报告 UI](prds/PRD-05-e06-media-fidelity-preflight.md) | CAN-05 | C5 | **P0** | 100 | 0 新增（扩展 `AssetMetadata` 可选字段） | `c7386cd` |
| 6 | [PRD-10 · Android 远程配对安全改造（免 `ownerToken` 二维码配对 + 桌面设备管理）](prds/PRD-10-secure-android-pairing-device-manager.md) | CAN-07 | C7 | **P0** | 75 | 新增 WS 帧 `pair_redeem`；设备列表计划 +1 RPC (`list_devices`) | `22828b7` |
| 7 | [PRD-06 · 对象编辑交互式正/负点选掩码精修与 50/50 对比监视器同步播放](prds/PRD-06-interactive-mask-refinement-compare-sync.md) | CAN-08 | C4 | **P1** | 80 | 0 新增（复用 `inspect_frame` + `create_mask_revision`） | `aa0d044` |
| 8 | [PRD-07 · 默认拒绝模型注册表（12 项许可/SHA-256 门禁）与许可合规审阅面板](prds/PRD-07-default-deny-model-registry-license-ui.md) | CAN-09 | C9 | **P1** | 80 | 0 新增（扩展 `WorkerProfile.compliance`） | `9f17f8b` |
| 9 | [PRD-08 · 首次启动引导与内置 R0 黄金样本一键体验项目](prds/PRD-08-first-run-onboarding-sample-project.md) | CAN-10 | C10 | **P1** | 80 | 0 新增 RPC（Electron IPC +1 受控通道） | `73a0b37` |
| 10 | [PRD-09 · 真实 Planner Provider 引导配置、加密凭据与 E02 Strict Schema 探针](prds/PRD-09-planner-provider-onboarding-e02-probe.md) | CAN-06 | C1 | **P1** | 75 | 路径 A 0 新增；路径 B 计划 +1 RPC | `2c42c1d` |
| 11 | [PRD-11 · 三桌面（Win/macOS/Linux）与 Android APK 自动化打包、签名校验与 Smoke CI](prds/PRD-11-tri-desktop-android-release-smoke-ci.md) | CAN-11 | C10 | **P1** | 75 | 0 新增 | `2aa344c` |
| 12 | [PRD-12 · Revision-Pinned CAS 垃圾回收、磁盘配额与渲染准入保护](prds/PRD-12-revision-pinned-cas-gc-admission.md) | CAN-12 | C10 | **P1** | 60 | 准入/统计 0 新增；手动 GC 计划 +1 RPC (`gc_storage`) | `007e963` |
| 13 | [PRD-13 · E12 自动 QA 人工标定工作流与「软报告 vs 硬门禁」分离治理](prds/PRD-13-e12-qa-calibration-soft-hard-gates.md) | CAN-13 | C9 | **P2** | 60 | 0 新增（扩展 `ObjectQaReport` 可选字段） | `7496bae` |
| 14 | [PRD-14 · 工作台无障碍（A11y）合规加固：键盘时间线修剪、非颜色状态编码与焦点管理](prds/PRD-14-workbench-accessibility-hardening.md) | CAN-14 | C10 | **P2** | 60 | 0 新增 | `7f10d91` |
| 15 | [PRD-15 · 结构化本地诊断日志（JSONL 轮转）、Electron 崩溃捕获与脱敏诊断包导出](prds/PRD-15-structured-local-diagnostics-crash-export.md) | CAN-15 | C10 | **P2** | 60 | 0 新增 RPC（Electron IPC +2 受控通道） | `6361a82` |

---

## 2. 推荐最先落地的 Top 3 构建项

1. **PRD-01（真实能力探测与诚实 GPU 状态 UI）+ PRD-02（审批前成本/外发/Diff 审查卡）**：两者均 **0 新增 RPC**、工作量仅 4–5 人日，立即消除当前最显眼的诚实性缺陷（纯 CPU 机器误报 `GPU Ready`）并把 AVE 最核心的隐私与成本可控承诺落到每一次审批动作上。
2. **PRD-10（免 `ownerToken` 安全配对 + 桌面设备管理）**：修复 `apps/mobile/src/supervisor-model.ts:74-88` 兑换邀请码需向手机暴露 `ownerToken` 的真实安全缺陷，并补全桌面二维码配对与设备一键撤销闭环。
3. **PRD-03（ExportManifest 查看器 + `verify_export`）+ PRD-04（崩溃恢复横幅与暂停/恢复/重试）**：后端 RPC 100% 已实现，仅需 3.5–4 人日客户端接线即可完整打通 F-07 持久恢复与 F-09 交付可追溯闭环。

---

## 3. 明确未验证项（诚实边界）

依据 `AGENTS.md` 与 `ROADMAP.md`，以下项在本轮调研与当前环境中**未验证**，后续实施与发布前必须实机补测：

1. **真实 GPU 权重与推理**：SAM2.1 Tiny / Wan2.1-VACE-1.3B 真实权重加载、GPU 显存探测、E07 交互点选延迟、E08 生成质量与 E12 真实人工标注标定集。
2. **Electron 实机图形窗口渲染**：无头 Linux 沙箱未启动 Electron 真实 GUI 窗口，也未实测 `safeStorage` 密钥环弹窗与 `crashReporter` 原生 minidump。
3. **浏览器 Chromium E2E**：沙箱内缺少 Playwright Chromium 可执行文件，`services/daemon/test/workbench.e2e.test.ts`（3 项）未在本沙箱执行。
4. **目标分发包与真机验收**：Windows NSIS `.exe`、macOS `.dmg`（签名与公证）、Linux `.AppImage` 以及 Android `.apk` 构建与真机（API 29/35）联调均未运行。
5. **真实线上/本地 LLM Provider E02 实网测试**：R3 真实商业/本地模型端点（非 mock）Strict JSON Schema 工具调用矩阵未实网验收。
