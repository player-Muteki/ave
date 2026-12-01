# 当前状态与下一步

> 逐次迭代的"做了什么"不再记在这里：提交信息是它的正式位置，不可逆的结论与理由在 [findings.md](findings.md)，分级证据在 [ROADMAP.md](ROADMAP.md)，历史迁移清单在 [demo/11-native-migration-plan.md](demo/11-native-migration-plan.md)。

## 已验证到什么程度

按 [ROADMAP.md](ROADMAP.md) 的三级口径（代码完成 / 本机验证 / 实机验证，互不替代）：

- **R0–R5 全部"代码完成 + 本机验证"**：196 条契约 fixtures、63 RPC、17 工具、4 个黄金媒体样本；原生 `packages/*`、`storage/*`、`services/daemon` 的真实 FFmpeg 导入→审批→渲染→QA→导出全链路；`services/planner-worker` 的确定性 provider；`services/media-worker` 的 Python 内核与对象编辑 E2E；`apps/mobile` 远程监督与旧库只读迁移。
- **本机门禁最近一次记录全绿**：`node apps/web/scripts/build.mjs && npm run typecheck`；`npm test`（24 文件 / 158 用例）；`pytest services/media-worker/tests`（7 通过 2 跳过）；`check_native_boundaries.py`、`check_native_rpc_surface.py`、`verify_r0_baseline.py`、`check_project.py`。
- **实机验证全部未通过**，即下面的四个缺口；只有实机验证能作为对外交付证据。

## 当前在做的主题

- **编辑能力收敛**：把参考 NLE 的序列/轨道语义收敛到 AVE 的"单主轨 + 单叠加轨"模型——序列栅格与交付规格（画幅/铺满/帧率/码率/关键帧/级别/像素比/声道/响度/侧车/纯音频）、逐段变速/倒放/定格、画幅与转场族、字幕样式。每加一个旋钮都要同时配一条互斥判据（见 [findings.md](findings.md) §1 的"未写字段不改变输出"）。
- **测试组织**：daemon 端到端用例从单个 `daemon.e2e.test.ts` 拆到 `services/daemon/test/e2e/` 下按能力分文件（lifecycle / sequence / transitions / delivery / audio / caption / framing / overlay）。
- **文档治理**：`findings.md` 只留不变量与根因，`progress.md` 只留状态，媒体管线讲解回到 `demo/04-media-pipeline.md`。
- **团队看板**：唯一 `in_progress` 的工作流是 `release-validation`（[research/team.json](research/team.json)）。

## 已知缺口（诚实边界）

1. **桌面实机**：无显示服务器的 headless Linux 宿主，Electron 只验证了安全选项（`contextIsolation`、`nodeIntegration: false`、`sandbox`）与拉起真实原生 daemon 进程；窗口渲染、NSIS/DMG/AppImage 打包与签名未运行。
2. **真实模型 provider**：planner 只跑确定性 / 录制的 strict-schema provider，真实模型接入与方案质量未验收。
3. **GPU 与模型权重**：SAM2.1、Wan2.1-VACE-1.3B 与可选 Python ML 运行时未做端到端推理；未配置时系统返回 `CAPABILITY_UNAVAILABLE` 并按 `importorskip` 跳过。
4. **Android**：`.apk` 构建、真机联调与远程审批链路未在设备上验收。

## 下一步

1. 交付规格收口：把已经进契约的旋钮在真实素材矩阵上跑一遍（混帧率、VFR、多流、长镜头），确认"预览不参与、成片可审计"这条分工在所有分支上都成立。
2. 用真实模型 provider 跑 `services/planner-worker`，把提示词与线格式的漂移守护扩到"模型真的这么写"的样本上。
3. 在可显示环境跑 Electron 窗口与三平台安装包，再走 Android 真机配对/审批/下载，逐项把 ROADMAP 的实机列从"未通过"改成有证据的状态。
4. 把发布验收清单补进 [demo/08-delivery.md](demo/08-delivery.md)：每个交付字段一条"方案写了什么、文件里是什么、谁记录"。
