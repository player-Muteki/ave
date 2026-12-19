# FilmCraft 脱离执行计划（当前版）

[收口记录](closeout-plan.md) · [依赖清单](filmcraft-removal-inventory.md) · [当前架构](../README.md)

本文记录实际执行顺序，不再保留“只读迁移、双写过渡或默认回落”的旧方案。代码与配置移除、v4 协议收紧和 Linux 未签名包的本机最终验证已经完成；其他发布平台与在线能力仍明确保留为未验证。

## 已完成的实施步骤

1. **冻结边界**：新版不支持 `.fcproj` 的打开、编辑、迁移、恢复或备份；旧输入显式拒绝且原文件不变。
2. **拆分共享能力**：媒体 probe、解码时序、响度、资源预算、CAS 和 FFmpeg 执行不再依赖旧适配器。
3. **原生化组成根**：Studio、Store、Pi 会话、检查点、网络、Desktop/Web/Android 只保留 `.ave` 与 v4。
4. **删除旧面**：旧 CLI 适配器、文档解析、命令目录、队列、Worker 配置、窗口桥、v2/v3 注册表、Schema、权限矩阵、迁移 payload 和 fixtures 已移除。
5. **收紧协议**：SDK 和 Daemon 只接受明确的 v4；旧版本与未知方法返回 `SCHEMA_UNSUPPORTED`，没有旧 dispatcher。
6. **清理构建**：引擎锁、准备/打包脚本、CI 和安装清单只保留 Electron、FFmpeg/ffprobe 与 `ave-guard`。
7. **强化门禁**：native-only 扫描生产源码、Skills、构建配置、包清单和可选安装 payload；显式拒绝模块的少量旧格式字符串有窄豁免，import/RPC 仍禁止。
8. **替换测试**：旧集成测试替换为原生行为、真实 socket、真实 FFmpeg、真实 relay、Pi loopback 和旧格式拒绝测试，不通过删断言伪造绿色。
9. **最终本机验证**：全量串行 Vitest 为 76 files / 769 passed / 1 skipped，Python 为 50/50；Schema 与所有仓库门禁通过；Android export 和 Rust relay 测试通过。
10. **最终包验证**：final-3 离线构建成功；新 staging、用户空间提取 deb 和 Android bundle 通过 native-only 扫描；提取后的 deb 完成真实 Electron 完整工作流、旧格式拒绝、子进程、ELF 依赖和网络审计。
11. **修好 Chromium 探测根因**：将错误的 `~NOTFOUND` resolver replacement 改为该版本真正的 `^NOTFOUND` sentinel；最终开发机与 deb 的 strace/netlog 均无非 loopback connect、IPv6 reachability 或 NQE 事件。

## 仍未验证的发布扩展

- 干净机器离线安装、macOS/Windows、签名安装包、Android 模拟器与真机；当前只有 Linux 未签名包的用户空间解包及实际运行证据。
- 真实在线 Pi、真实 GPU、公网 relay、推送、网络切换和长片峰值内存。
- 上游全量 Pi suite 不是全绿：六个失败已定位为 OAuth 端口冲突、Bun 1.3.14 与目标 1.4 的差异及 Windows locale；final-3 的 Pi build/pack、policy smoke 和 8 个 consumer 检查通过。具体证据与针对性复跑见 [closeout-plan](closeout-plan.md)，没有修改或跳过断言。

任何平台没有实际运行记录，不得根据其他平台结果推断通过。

## 内存与工作区约束

测试串行执行，使用小媒体、单 worker 和 `NODE_OPTIONS=--max-old-space-size=1024`；不并行运行大型构建。既有 dirty work 不 reset、clean 或覆盖，不提交、发布或停止其他会话。参考目录和 stale `dist/` 不作为运行时证据，安装审计只针对 final-3 新暂存树和当次提取树。
