# AGENTS.md

本文件约束在本仓库工作的编码 Agent。

## 先读

1. `README.md` 与 `demo.md`：原生产品结构与文档地图。
2. `docs/adr/0012-native-ave-architecture.md`：原生 AVE 架构与去宿主化约束。
3. `demo/06-interfaces.md`：跨端唯一契约来源（`packages/contracts`）。
4. `demo/11-native-migration-plan.md`：R0–R5 迁移规范与不变量清单。

## 工程边界

- AVE 使用原生桌面、daemon 和工作进程。历史 Paseo 架构归档于 `legacy/paseo-based`。Pi 1.5.2 Agent Core 只在规划工作进程内运行。
- 依赖方向严格固定为：
  - `apps/*`（`desktop`、`web`、`mobile`）只能调用 `@ave/client-sdk` 与 `@ave/contracts`，严禁直接访问 SQLite、CAS 或 `services/*`。
  - `services/daemon` 独占项目事实源（`storage/sqlite` 五个 Repository 共享单库单事务协调器与 `storage/cas`）、权限校验、审批与任务调度。
  - `services/planner-worker` 使用 Pi Agent Core 调度现有 strict JSON Schema Provider 和 AVE 工具，仅获得受控只读/提议工具与 `submit_edit_plan` 终止工具，严禁 shell、任意文件 I/O、MCP、扩展或审批/渲染权限。
  - `services/media-worker` 通过参数数组 + `shell:false` + staging 目录运行 FFmpeg/Python 内核，不进入 daemon SQLite 事务。
- `check_native_boundaries.py` 只在规划适配器中允许直接使用 `@earendil-works/pi-agent-core` 和 `@earendil-works/pi-ai`。Paseo、Pi Coding Agent 和其他被门禁禁用的导入仍受限制。
- 运行时数据目录 `AVE_HOME`（默认 `~/.ave`）必须与历史 `.paseo/video-editor` 严格隔离；旧项目迁移仅通过 `scripts/migrate_legacy_project.mjs`（只读导出 + SHA-256 校验导入）完成。
- 会话、EditJob、审批、渲染进度分别以真实服务状态为准；`agent_settled` 不等于任务完成。
- 密钥、素材、生成媒体、模型权重、缓存、构建产物（`dist/`）和安装包不得提交。

## 验证

- 构建与类型检查：`node apps/web/scripts/build.mjs && npm run typecheck`
- 全量自动化测试：`npm test && pytest services/media-worker/tests`
- 架构与基线门禁：`python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 conformance/r0-baseline/verify_r0_baseline.py`
- 文档与统计校验：`python3 scripts/check_project.py`
- 实事求是：未运行的 GPU 权重（SAM2/VACE）、Electron 实机窗口渲染、Android APK/真机与 Windows/macOS 安装包必须在汇报中明确标为未验证。

## 团队统计

- `DIVISION.svg` 只能由 `python3 scripts/update_division.py` 生成；人员职责与任务状态改 `research/team.json`。
- **统计刷新不再跟着每个功能提交走**：`.github/workflows/stats-refresh.yml` 每天（或手动触发）重新生成一次并提交 `chore(stats): refresh division`。功能提交里不要带 `DIVISION.svg`；本地只有在一批工作收尾时才手动跑一次脚本并单独提交。
  - 原因：计数器（提交数 / 有效代码行 / 快照哈希）没有任何产品信息，跟着功能提交走会让一半的提交历史变成 3 行 SVG 数字变动。
- 参考检出（`paseo/`、`pi/`、`filmcraft/`、`vendor/`、`references/`）是只读的本地副本，由 `scripts/bootstrap_references.py` 还原，已被 `.gitignore`、`vitest.config.ts`、`check_project.py` 与 `update_division.py` 排除；不要在它们上面跑全仓扫描，也不要提交。

## 长期前端开发规范

- 新增或重构界面前先读 `DESIGN.md`；统一使用 `apps/web/src/workbench.css` 中的语义 tokens、共享 `Icon` 与原生 `Modal`，不增加独立色板或层叠 CSS 补丁。
- 视频是工作台中心。区域用背景层级、留白与细分隔组织；独立审批、异常才使用有边界的对象。禁止装饰性假数据、模拟电平、以模型注册项冒充 GPU 环境实测。
- 方案、审批、执行、产物状态均以 daemon 为准；定位方案读取真实 Plan，调整范围生成独立草稿，执行仍需现有审批/Revision 校验。试听静音不得表示为输出静音，不制作不可工作的剪刀、多轨或撤销控件。
- 保留长列表的分页、memo 分块、搜索完整性和 content-visibility 的 flex-shrink 防护。涉及素材/助手/时间线改动，运行 `bench/studio/run.ts` 的完整性门禁；性能比较必须注明机器和工作负载。
- 交付前真实检查 1280×800、1440×900、1920×1080、高 DPI 和收起侧栏的窄窗口；检查 Dialog 的 Escape、焦点回归、键盘访问和 reduced-motion。截图不得使用 mock 业务结果替代真实流程。
- 运行 web 构建、类型检查、相关浏览器回归及现有全量测试；区分生产 daemon/FFmpeg 验收、录制视觉 Worker 测试和真实 GPU/账号验收。截图与源媒体、缓存、凭据、安装包放在工作区验收目录或 `.tools/`，不提交源素材。
