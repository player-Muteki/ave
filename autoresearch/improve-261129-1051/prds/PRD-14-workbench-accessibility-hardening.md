# PRD-14 · 工作台无障碍（A11y）合规加固：键盘时间线修剪、非颜色状态编码与焦点管理

> 候选 ID：CAN-14 · 对应 ICP 痛点：C10 · ICE：60 (I=4, C=5, E=3) · 优先级：P2

## 问题

`demo/01-product.md:77` 在非功能需求中明确提出可访问性底线：「**状态不只靠颜色；键盘操作、焦点、错误文本、图表有文本说明**」。对当前 `apps/web` 组件的逐行代码审计暴露了四类真实无障碍缺口：

1. **纯颜色状态点违背非颜色原则**：`apps/web/src/components/ProjectRail.tsx:136-138` 仅通过彩色圆点 `<span className="ave-status-dot ${health}" aria-hidden="true" />` 区分项目健康态（`needs_input` / `failed` / `running` / `attention` / `done`），色觉障碍与屏幕阅读器用户无法直接读取状态；`apps/web/src/components/TimelineDeck.tsx:400` 的渲染状态条（红/黄/绿）仅依靠颜色且标注 `aria-hidden="true"`。
2. **ARIA 控件缺少键盘实现**：`apps/web/src/components/TimelineDeck.tsx:411-424` 的时间线标尺声明了 `role="slider"` 与 `tabIndex={0}`，却没有任何 `onKeyDown` 处理器（聚焦后按 `ArrowLeft`/`ArrowRight`/`Home`/`End`/`PageUp`/`PageDown` 无效）；同样，`apps/web/src/components/TimelineDeck.tsx:152-206` 的入/出点与滑动修剪手柄仅响应鼠标/指针拖拽，不支持键盘微调。
3. **分栏分隔线键盘不可达**：`apps/web/src/components/ResizeHandle.tsx:40-52` 声明了 `role="separator"` 与 `aria-orientation`，但未设置 `tabIndex={0}` 且缺少方向键调整与回车重置，纯键盘用户无法调整工作台布局。
4. **图表与电平表缺少诚实文本说明**：`apps/web/src/components/AudioMeter.tsx:17-48` 在无 `qaSummary` 时播放正弦波假电平并渲染写死的 `M -18.0 / P -6.2`，既缺乏可供屏幕阅读器朗读的 `aria-valuetext` / 文本摘要，也在未做真实响度分析时误导用户；同时全局缺少 `aria-live="polite"` / `role="alert"` 统一播报通道与 `CommandPalette` 完整 Tab 焦点循环（`apps/web/src/components/CommandPalette.tsx:55-73`）。

## 目标用户/角色

- **桌面项目所有者（含重度键盘剪辑师、色觉障碍或辅助技术用户）**：不依赖鼠标即可完成时间线定位、入/出点修剪、面板尺寸调整、命令面板操作与审批确认，且所有状态与波形/电平图表均附带清晰文本与形状标识。
- **远程 operator / 远程 viewer**：同样受益于统一的语义角色与非颜色状态规范。

## 目标 / 非目标

### 目标
1. **非颜色状态编码全覆盖**：为 `ProjectRail` 项目健康态、审批状态与任务状态补充可读形状符号 + 文字/屏幕阅读器文本（如 `● 失败`、`▲ 待审`、`◆ 运行中`、`✓ 就绪`），绝不只靠红/黄/绿色点传递语义。
2. **时间线标尺、入/出点手柄与分栏分隔线全键盘操作**：
   - `TimelineDeck` 标尺（`role="slider"`）：支持 `ArrowLeft/Right`（±1 帧）、`Shift+ArrowLeft/Right`（±1 秒）、`Home/End`（跳至 0 / 结尾）、`PageUp/PageDown`（跳至上/下一场景切点或标记）；
   - `TimelineDeck` 入/出点修剪手柄：增加 `tabIndex={0}` 与 `role="slider"` + 方向键步进修剪、`Escape` 撤销当前键盘修剪；
   - `ResizeHandle`：增加 `tabIndex={0}`、`aria-valuenow`/`valuemin`/`valuemax`，方向键 ±16px 调整，`Home`/`Enter` 重置默认宽度/高度。
3. **图表文本说明与诚实电平显示**：
   - 修复 `AudioMeter.tsx:17-48`：未运行真实响度分析时明确展示 `未测响度 (N/A)` 而非伪造 `-18.0 / -6.2` dB 数值；并补充 `aria-label` + 屏幕阅读器文本摘要（如「综合响度 -14.2 dB，峰值 -1.1 dB」或「尚未执行音频响度分析」）；
   - 为时间线波形图（`TimelineDeck`）增加可朗读摘要（总桶数、静音候选段数量、采样率）。
4. **焦点管理与 Live Region**：
   - 在 `App.tsx` 顶层增加统一的屏幕阅读器 `aria-live="polite"` 状态播报区与 `aria-live="assertive"` 错误警报区；
   - 完善 `CommandPalette`（`CommandPalette.tsx:46-73`）模态焦点圈禁与关闭后焦点精确归还，确保视觉 `:focus-visible` 轮廓在中性深色主题下达到 WCAG AA 对比度（≥ 3:1）。

### 非目标
- **不重构**整套 NLE 视觉风格或引入重型第三方组件库（保持原生轻量 React + CSS 架构）。
- **不承诺**屏幕阅读器替代人工肉眼审看局部生成视频画面质量（视觉语义 QA 仍需人工视觉审片）。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **纯键盘步进计算（`apps/web/src/keyboard-scope.ts` + `workbench-state.ts`）**：
   - 新增纯函数 `stepSliderByKey(key, shiftKey, currentSec, fps, totalSec, jumpTargets)` 与 `stepResizeByKey(key, axis, stepPx)`，确保所有键盘步进、边界钳位与切点跳转 100% 单元测试覆盖且与现有 3 层 FocusScope 冲突为零（编辑输入框内不截获单键）。
2. **组件语义与交互升级（`apps/web/src/components/`）**：
   - `ProjectRail.tsx`：用「图标+短文本/sr-only 标签」替代纯色点；
   - `TimelineDeck.tsx`：为标尺与入/出点手柄接线 `onKeyDown` 与 `aria-valuetext`（格式化 SMPTE 时间码），为波形轨道添加文本摘要节点；
   - `ResizeHandle.tsx`：添加 `tabIndex={0}`、`onKeyDown` 步进调整与清晰 `:focus-visible` 高亮；
   - `AudioMeter.tsx`：移除无 QA 时的虚假 dB 数字，仅展示来自真实 `qaSummary.audioLoudness` 的实测值，无数据时诚实显示 `待测` 并提供可读文本说明；
   - `CommandPalette.tsx`：在模态内捕获 `Tab`/`Shift+Tab` 保持焦点不逸出背景 DOM，保留原有分类切换快捷键（如 `ArrowLeft/Right` 或 `Ctrl+Tab`）避免破坏键盘导航惯例。
3. **CSS 对比度与 Reduced Motion（`apps/web/src/workbench.css`）**：
   - 增加 `@media (prefers-reduced-motion: reduce)` 关闭非必要过渡动画；强化所有交互按钮、滑块与分隔线的 `:focus-visible` 2px 高对比度外框。
4. **Daemon / Planner / Media-Worker 边界不变**：本 PRD 纯属 `apps/web`（及后续 `apps/mobile` 语义标签对齐），不触碰存储、RPC 或 Worker。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（维持 63 个冻结 RPC 表面不变）。
- **Schema 变更**：**0 个变更**。

## 验收标准

1. **正常路径（纯键盘端到端剪辑）**：不触碰鼠标，仅用键盘完成「聚焦时间线标尺 → 方向键逐帧定位 → `I`/`O` 或手柄方向键设置入出点 → 快捷键调整分栏大小 → `Ctrl/Cmd+K` 命令面板 → 提交并审批裁剪方案」。
2. **正常路径（非颜色与图表文本）**：禁用颜色（灰度滤镜）后，仍可凭借符号与文本清晰分辨项目健康态、审批状态、任务状态与渲染条状态；`AudioMeter` 在无 `qaSummary` 时不再显示伪造的 `-18.0/-6.2` dB，有真实 QA 时提供准确的文本与 `aria-valuetext`。
3. **失败路径（输入法合成态与输入框冲突）**：中文 IME 组合输入（`isComposing === true`）或焦点在 `textarea`/`input` 内时，单键与时间线快捷键被安全忽略，不误触播放或修剪。
4. **取消路径**：在键盘拖动/步进修剪或打开 `CommandPalette` 时按 `Escape`，立即还原或关闭模态，并将键盘焦点准确归还触发元素。
5. **自动化断言**：在 `apps/web/test/web-workbench.test.ts` 中覆盖 `stepSliderByKey`、`stepResizeByKey` 与 `AudioMeter` 诚实文本逻辑；在具备 Chromium 的环境通过 `workbench.e2e.test.ts` 键盘焦点与 ARIA 角色断言。

## 验证命令

- `node apps/web/scripts/build.mjs && npm run typecheck`
- `npx vitest run apps/web/test/web-workbench.test.ts`
- `AVE_TEST_CHROMIUM=/usr/bin/google-chrome npx vitest run services/daemon/test/workbench.e2e.test.ts`（在具备 Chromium 宿主上验证键盘聚焦、标尺方向键与 ARIA 属性）
- `python3 scripts/check_native_boundaries.py && python3 scripts/check_project.py`

## 风险

- **修改 `CommandPalette` 的 `Tab` 键行为影响既有习惯**：当前 `CommandPalette.tsx:60-66` 用 `Tab` 切换分类。缓解：若保持 `Tab` 焦点循环以遵循 WAI-ARIA Dialog 模式，须在占位提示中清晰标注 `←/→` 或 `Alt+1..4` 切换分类，并同步更新测试。
- **高频播报 `aria-live` 刷屏**：播放时每秒更新播放头若接入 `aria-live` 会淹没读屏器。缓解：播放头仅通过 `aria-valuenow/valuetext` 暴露，`aria-live` 仅用于离散关键事件（导入完成、审批结果、任务终态与错误）。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- 真实屏幕阅读器（Windows NVDA / macOS VoiceOver / Linux Orca）在 Electron 实机窗口下的朗读实测；
- Android `.apk` 真机 TalkBack 无障碍朗读；
- 真实 GPU 权重（SAM2/VACE）任务进度与 Windows / macOS 安装包实机高对比度系统主题适配。

## 工作量估计

- **S–M（约 2–2.5 人日）**：纯键盘步进逻辑与单测 0.5d + 5 个核心组件语义/键盘改造与 `AudioMeter` 诚实修复 1.5d + CSS 焦点/对比度与测试 0.5d。

## 优先级

**P2**（补齐 `demo/01-product.md:77` 可访问性非功能需求，同时顺带消除 `AudioMeter` 伪造响度数值的不诚实表现）。
