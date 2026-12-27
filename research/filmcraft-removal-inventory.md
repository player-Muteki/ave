# FilmCraft 依赖清理清单

[执行计划](filmcraft-removal-plan.md) · [收口证据](closeout-plan.md) · [native-only 门禁](../scripts/check_native_only.py)

## 已从产品面移除

| 边界 | 移除内容 |
| --- | --- |
| Daemon | 旧 CLI 适配器、进程入口、旧文档解析、命令目录、精剪副本、旧交付/队列/传输、旧 Workspace、旧 Review 和旧 Worker 配置 |
| 原生目录 | 所有旧格式 `legacy-*`、迁移记录/报告/执行/备份/降级模块；保留的 [migrate.ts](../services/daemon/src/native/migrate.ts) 只表示 `.ave` schema 版本升级 |
| 协议 | v2/v3 注册表、dispatcher、Schema、生成器、权限矩阵、旧 project/cut/job/chat/review/upload/download 方法和全部 `native.migration.*` payload |
| Pi | 旧工具集、视频链接、旧会话/工程写入；当前只有四内置工具与 `native_inspect`/`native_edit`，候选外不得写入 |
| Desktop/Web | 旧窗口/WASM 桥、旧页面、内存试剪历史、模拟候选、旧导出路径和 `apps/web/preview` 浏览器 mock |
| Android | 旧素材库、旧上传/下载、旧审片与审批页面；保留配对、原生项目/候选审片、导出申请和校验下载 |
| 构建 | 旧引擎锁、下载/解包、安装资产、CI 任务、旧测试 fixtures 和辅助程序 |
| 测试 | 指向已删除 API 的旧套件；保留并改写原生 RPC、网络、桌面、移动、relay 和 Pi loopback 覆盖 |

## 保留的原生能力及其原因

- [project-model](../packages/project-model) 与 [ave-engine](../packages/ave-engine)：`.ave` 的唯一语义与求值内核。
- [CAS](../storage/cas) 与 [Store](../services/daemon/src/store.ts)：内容完整性、原生修订、单写者和事务。
- [runtime](../services/daemon/src/runtime.ts)、[execute](../services/daemon/src/native/execute.ts)、[deliver](../services/daemon/src/native/deliver.ts)：FFmpeg/ffprobe 结构化执行、合成、混音和独立解码。
- [media upload](../services/daemon/src/native/media-upload.ts) 与 [preview](../services/daemon/src/native/service.ts)：有界分块、设备绑定、临时预览和 revision 校验。
- [Pixelweave adapter](../services/daemon/src/native/pixelweave.ts)：独立图像适配层，不把兄弟项目内部字段写进 AVE 协议。
- [portable.ts](../services/daemon/src/native/portable.ts)：仅内部有界流 `.ave` 格式库；v4 没有工程副本 RPC，不声称客户端已交付。
- [input.ts](../services/daemon/src/native/input.ts)：只有旧格式显式拒绝，没有解析、迁移或恢复逻辑。

## 暂存产物与参考目录

`dist/` 可能仍有删除模块留下的旧输出，不能直接作为发布证据。[package_desktop.py](../scripts/package_desktop.py) 的 `compiled()` 只复制当前 `src` 对应产物。最终证据来自全新的 `.artifacts/ave-installed-final-3/opt/ave` 和当次用户空间解包 `.artifacts/ave-deb-extracted-final-3/opt/ave`；两者与最新 Android bundle 均通过 `final-package-native-only-5.log` 扫描。根级参考目录不进入生产扫描、运行时或安装输入；嵌套的 `services/daemon/src/pi/` 是产品代码，不会被参考目录豁免误漏。

## 尚未证明的能力

真实在线模型、真实 GPU、Android 模拟器与物理真机、macOS/Windows、签名安装包、干净机器离线安装、公网 relay、推送、网络切换和长片峰值内存。它们不能由静态扫描、loopback、单帧测试、Android export 或另一平台结果代替。上游全量 Pi suite 的六个环境失败及针对性复跑也见 [closeout-plan](closeout-plan.md)，不标为全绿。
