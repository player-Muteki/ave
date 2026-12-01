# 双模式前端参照与功能映射

本轮以 `e3a9178` 为 AVE 基线，实现[双模式任务书](../demo/15-dual-workspace-frontend-task.md)。参考版本来自 [upstream.json](../research/upstream.json)：Paseo `c626bf37071491981fc8e11c3e2f4df093381d37`，FilmCraft `7b8e522d63f2e2c1617dea4939feb48e769d6f2f`。本地参考检出保持只读。

## 布局和组件参照

下面 Paseo 源路径相对 `paseo/packages/app/`，FilmCraft 源路径相对 `filmcraft/crates/ui-egui/`。AVE 组件独立使用 React DOM、TypeScript、CSS 实现；未复制两项目的组件源码或导入其运行时。字体文件的来源及声明另列。

| 参考文件与机制 | AVE 实现 | 保留与适配 |
| --- | --- | --- |
| Paseo `src/screens/workspace/workspace-screen.tsx`、`adaptive-workspace-chrome.tsx` 的导航／工作区／内容面板 | [App](../apps/web/src/App.tsx)、[TopBar](../apps/web/src/components/TopBar.tsx) | AI 模式左侧项目、中央对话、右侧视频；代码和终端内容替换为视频及真实成果 |
| Paseo `src/components/sidebar-workspace-list.tsx` 的紧凑行与状态层级 | [ProjectRail](../apps/web/src/components/ProjectRail.tsx) | 36px 项目行、8px 选中圆角、底部模型与设置；不增加主机、Git、插件入口 |
| Paseo `src/components/message.tsx` 的正文、用户气泡、工具披露 | [AgentDock](../apps/web/src/components/AgentDock.tsx) | 14px 对话、16px 用户气泡圆角、工具详情折叠；请求关联和结果完全沿用 AVE |
| Paseo `src/composer/input/toolbar-rails.ts` 的正文／底部工具栏对齐 | AgentDock、[workbench.css](../apps/web/src/workbench.css) | pointer 模式正文 16px 内边距、16px 输入框圆角、28px 圆形发送／停止控件；模型与上下文放在同一输入区 |
| Paseo `src/components/ui/control-geometry.ts`、`button.tsx` 的统一尺寸与状态 | [WorkspaceControls](../apps/web/src/components/WorkspaceControls.tsx)、workbench.css | 默认 32px、紧凑 28px，统一 ghost／secondary／danger 与 pressed／disabled；触屏命中区至少 44px |
| Paseo `src/styles/theme.ts` 的 `lightSemanticColors` | workbench.css 的 AI 根节点 tokens | surface0 `#FFFFFF`、sidebar `#F4F4F5`、surface2 `#F4F4F5`、surface3 `#E4E4E7`、muted `#71717A`、border `#E4E4E7`、accent `#20744A` |
| FilmCraft `src/header.rs` 的 38px 顶栏及居中项目标题 | TopBar、WorkspaceControls | 38px 顶栏，手动模式居中项目名和下划线模式入口；狭窄窗口按实际宽度收拢标题 |
| FilmCraft `src/theme.rs` 的 `Tokens` | workbench.css 的默认 tokens | panel `#1D1D1D`、text `#D1D1D1`、separator `#303030`、hover `#2C2C2C`、focus `#5794EC`、hot text `#4096F3`、action `#2F6BDF` |
| FilmCraft `src/panels/monitor.rs`、`dock.rs` 的 Source／Program 与面板条 | [MonitorDeck](../apps/web/src/components/MonitorDeck.tsx) | 宽度大于 1360px 的手动模式双监视器；窄窗口合并视图页签，保留两个播放器实例及位置 |
| 参考监视器的统一播放控件和数值显示 | [PreviewTransport](../apps/web/src/components/PreviewTransport.tsx) | 成片的播放／暂停、逐帧、定位、试听音量／速度及全屏使用同一 token 和 SVG 系统；全屏时可使用原生媒体控制，常规工作区不混入浏览器默认皮肤 |
| FilmCraft `src/widgets.rs` 的 `hot_number`、时间码和折叠属性 | [HotNumberInput](../apps/web/src/components/HotNumberInput.tsx)、[SourceProperties](../apps/web/src/components/SourceProperties.tsx) | 复用已有热数值交互、等宽时间码与真实素材属性；原素材裁剪仍提交现有方案 |
| FilmCraft `src/panels/timeline.rs`、`tools.rs` 的轨道、标尺与工具组织 | [TimelineDeck](../apps/web/src/components/TimelineDeck.tsx)、workbench.css | 保留 AVE 全部已有序列能力；时间线贯穿手动工作区下方，不照搬不存在的工具与电平 |

## 按钮和视觉差异

两模式通过同一 CSS 入口的语义变量变体区分外观。AI 模式以 surface3 中性按钮、accent 圆形发送控件、留白和用户气泡为主；手动模式以紧凑控件、蓝色操作与下划线页签为主。图标统一由 [Icon](../apps/web/src/components/Icon.tsx) 绘制。控件保留原生 button／input／dialog 语义。

布局对照使用仓库中的 Paseo 桌面 QA 截图及三栏 iPad 截图、FilmCraft `filmcraft-assembly.png`。AVE 业务内容、中文排版、平台窗口边框、预览媒体和可用功能不同，不声明整张界面逐像素相同。参考的顶部模式名称、内容面板与菜单内容映射为 AVE 实际操作。

### Paseo 配色与圆角校准

按用户最新要求，AI 模式采用 Paseo 白色界面，不保留原工作台自选的蓝色按钮、紫色底纹、青色标签或字符三角。颜色逐项对应锁定参考的 `lightSemanticColors`、`lightStatusColors`、`lightStatusDotColors` 及其派生关系：

| 语义 | Paseo 值与 AVE 对应 |
| --- | --- |
| 正文／次要／输入提示 | `#1A1A1E`／`#71717A`／`#A1A1AA` |
| 输入框 | surface1 `#FAFAFA`，borderAccent `#ECECF1`，圆角 16px |
| 普通 secondary 按钮 | surface3 `#E4E4E7`，正文 `#1A1A1E`，胶囊圆角 999px，默认 32px／紧凑 28px |
| 发送按钮／焦点 | accent `#20744A`，发送文字 `#FFFFFF`；发送直径 28px，图标 16px／1.5px 描边 |
| 选中项目 | 按 sidebar 到 foreground 的 1.35 对比步长推导，`#D4D4D5`；圆角 8px、行高 36px |
| 状态文本 | 成功 `#3E704A`、失败 `#9D433B`、待确认 `#7B5D39`，背景使用同色 `1f` alpha |
| 状态点 | 成功 `#299F51`、失败 `#F12E2F`、待确认 `#B37824`、运行中 `#268AE0`；蓝色仅在参考本身指定的运行状态点使用 |

可展开记录使用文字“展开／收起”，移除实心字符三角与装饰符号；原生 details 的默认三角也隐藏。撤销、重做及重排使用共享 SVG 图标，保留真实操作与原有可访问名称。两种模式的按钮外观分别按各自参考处理。

## 既有功能入口矩阵

| 已有功能 | AI 工作台 | 手动剪辑 | 保持的调用路径 |
| --- | --- | --- | --- |
| 项目新建／切换、素材导入／搜索／分页 | 左侧项目导航与素材库 | 素材面板 | 原有 SDK 项目与上传流程 |
| 模型／ChatGPT 授权、云许可 | 模型页、左下模型与授权 | 顶栏显示菜单或设置中的模型入口 | 原有账号桥接、策略及许可接口 |
| 自然语言、快捷命令、引导／排队／停止 | 唯一对话输入框 | 切换 AI 模式后继续原草稿 | 原有规划生命周期与冻结上下文 |
| 裁剪、入出点、逐帧、试听 | 右侧源素材预览及范围 | Source 与属性面板 | 原有单片段方案提交和媒体读取 |
| 序列、重排／切开、变速、淡化、字幕、画中画、音频／输出参数 | 由对应方案与成果检查，编辑进入手动 | 原有完整时间线及参数行 | 原有序列草稿、撤销历史和提交路径 |
| 方案定位／调整 | 请求内操作转入手动编辑 | 时间线显示真实方案范围 | 原有 Plan 读取；调整独立草稿 |
| 审批、撤销审批、任务、取消／重试 | 对应请求及审批／任务页 | 顶栏审批／任务临时面板，关闭后回到剪辑 | 原有权限、Revision 与任务接口 |
| 对象检测、选择、掩码／追踪审核、生成提议 | 视频区的对象页 | 监视器对象页 | 现有对象编辑流程，无新推理能力 |
| 预览、对比、QA、产物、交付与字幕保存 | 右侧视频及请求成果，顶栏导出 | Program、QA 页、任务与导出 | 原有审批链及经过校验的媒体读取 |

## 状态与键盘实现

[useWorkspaceLayout](../apps/web/src/use-workspace-layout.ts) 仅保存两种模式各自的布局偏好。App 中的 SDK 客户端、快照、事件、序列 hook 和播放器保持单实例；AgentDock 的草稿及历史分页不因切换卸载。隐藏时间线通过 RetainedView 保留状态并停止接收高频渲染更新。

[workspace-mode](../apps/web/src/workspace-mode.ts) 定义纯 Tab 条件及输入／弹层保护，App 保持单一全局键盘入口。组合输入、修饰键、重复事件、正在拖动的手势与已消费事件不触发切换。模式恢复有效非输入焦点；原生 Dialog 继续负责焦点约束与关闭回归。设置可关闭 Tab 模式快捷键，页签可用左右方向键和 Home／End 操作。

## 字体与声明

手动模式的 Inter Regular／Medium 与 JetBrains Mono Regular 来自上述 FilmCraft 锁定版本的 `assets/fonts/`；字体本身使用随文件附带的 SIL Open Font License，不包含上游品牌资产。文件与许可证保存于 `apps/web/assets/fonts/`，构建时随网页复制。AI 模式沿用 Paseo 的系统 UI 字体思路；中文按系统中文字体回退。

## 验收证据

运行截图及报告保存在 `.tools/dual-workspace/`，源码不携带测试媒体、凭据或安装包。`backend-baseline.json` 保存实施前 110 份受保护生产文件的摘要，最终对比排除现有测试文件。具体检查结果和平台范围记录在任务书的实施记录中。
