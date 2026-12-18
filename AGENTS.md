# AGENTS.md

本文件约束在本仓库工作的编码 Agent。开始修改前先读唯一核心架构文档 [`README.md`](README.md)。

## 架构红线（以 `README.md` 重构方向为准）

- **单一事实源**：本地 `AVE Daemon` 独占项目数据、工程单写者锁、审批、后台任务队列、SQLite 与本地内容哈希库（CAS）。桌面审片端、审片侧栏手动剪辑与手机端只通过客户端协议连接 Daemon，严禁前端直连数据库或私自写工程文件。Pi 候选与人工修改共用同一套工程语义，候选未经采纳不能覆盖工作版本。
- **Pi 1.10 完整接入 + 极简工具原则**：完整复用 `@earendil-works/pi-coding-agent` 及其内置 4 工具（`read` / `bash` / `edit` / `write`）与 Pi `login`（ChatGPT Responses SSE）。8 个运行时包以 `1.10.0-ave.1` 私有 workspace 纳入 [`third_party/pi`](third_party/pi/UPSTREAM.md)，版本事实源为 `source.json`；SDK 定制须附 Pi 回归测试和 AVE 集成证明。扩展工具保持极简高杠杆（`media_inspect`、`ave_inspect`、`ave_edit`、`pixelweave`、`vision_gen`、`send_video`），复杂剪辑套路放到 Pi Skills 中按需加载，不堆叠大量零碎窄工具。
- **硬安全边界（靠钩子与服务端，不靠提示词）**：
  - 原始素材只读保护，禁止通过 `bash`/`write`/`edit` 修改或删除原片；
  - 禁止直接手改 `.fcproj` 或 `.ave` 工程文件，工程修改统一走 `ave_edit` 对应的原子批处理并进入 Undo 栈；
  - 最终导出与高危越界操作必须挂起等待审批；
  - 模型与账号凭据只留在本地系统安全存储与 Daemon，严禁进入渲染页、日志或发送到手机端。
- **追求极致成片效果**：面向目标帧区间支持 Agent 自主构思多帧策略（不写死单帧或固定帧数约束），优先落「渲染 → 回看 → 挑刺 → 精修」多轮自审闭环，导出经独立 FFmpeg 全流解码复查。
- **引擎边界**：现有 `.fcproj` 仍由 FilmCraft CLI 处理。按[实施方案](research/implementation-plan.md)迁移到自研 `.ave` 与 AVE Engine，保留旧工程的恢复路径。新模型、协议和渲染计划不依赖旧引擎命令。FFmpeg 负责媒体处理与独立解码验证。`../pixelweave` 必须经独立适配层解耦，不把演进中的内部细节写死进 AVE 协议。迁移期的 `vision_gen` 与外部 Worker 按实测能力开放，原生核心不依赖内置生成模型。
- **远程与手机端**：支持局域网直连与端到端加密中继（中继不可见明文）；手机端只做审片与远程监督，不塞桌面多轨剪辑，也不开放凭据和设备管理权限。

## 前端开发底线

- 审片前端参考 OpenCode Desktop、Codex、Claude Code Desktop、Paseo、Orca 的简洁工作台范式，采用 Daemon 事件推送刷新（避免轮询）；审片与侧栏手动剪辑切换前自动暂停播放并同步工程版本。
- 统一语义化 CSS 样式变量、共享图标组件与原生 `<dialog>` 模态；不造假音频电平、假进度或以模型声明冒充实测就绪；保留长列表分页/虚拟化、键盘导航、焦点回归与 `prefers-reduced-motion`。

## 仓库卫生与门禁演进

- 密钥、源素材、生成媒体、模型权重、缓存、构建产物（`dist/`）和安装包严禁提交。
- [`DIVISION.svg`](DIVISION.svg) 仅由 [`scripts/update_division.py`](scripts/update_division.py) 生成，职责改动改 [`research/team.json`](research/team.json)，功能提交不携带 `DIVISION.svg`。
- 参考副本目录（`paseo/`、`pi/`、`filmcraft/`、`vendor/`、`references/`）不纳入全仓扫描或提交。
- [`third_party/pi`](third_party/pi/UPSTREAM.md) 是受版本控制的运行时源码，不是参考副本；`dist/`、`node_modules/`、`prebuilds/` 和 `.artifacts/` 不提交，平台原生模块由构建脚本生成并进入对应安装包。
- 重构过渡期仓库内仍留有旧版门禁脚本（[`scripts/check_project.py`](scripts/check_project.py) 等）：改动文档或代码时确保 `python3 scripts/check_project.py` 通过；当新架构落地替换旧模块时，须同步升级对应边界/测试门禁，严禁靠删断言或伪造输出过检。

## 诚实汇报

- 所有未在本机实际跑通的项（真实 GPU 视觉/生成模型、真实在线 ChatGPT/云模型推理、桌面实机窗口渲染、三端签名安装包、手机真机联调）必须在汇报中明确标为未验证。
