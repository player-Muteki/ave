# AVE 原生工程与引擎实施、验收基线

[核心架构](../README.md) · [目标架构图](../ARCHITECTURE.svg) · [当前运行方式](../RUNNING.md) · [脱离收口记录](closeout-plan.md)

本文是当前 v4 native-only 基线，取代旧的“保留 `.fcproj` 迁移与双运行时”方案。当前产品不打开、编辑、迁移或恢复旧工程，不保留旧协议回落，也不双写。各阶段的“完成”只表示所列本机证据已经存在；在线模型、真机、跨平台安装包和长片压力测试必须另有证据。

## 1. 交付次序与当前状态

| 阶段 | 当前可验证的交付 | 当前状态与证据 |
| --- | --- | --- |
| P0 工程语义 | 稳定 ID、精确有理数时间、半开区间、源/成片映射、保护范围和快照不变式 | [P0 记录](acceptance/p0.md)；`packages/project-model` 与基准/性质测试已落地 |
| P1 原生内核 | 无旧引擎地创建、修改、撤销、恢复 `.ave`；原子批次、幂等、CAS 和 SQLite 事务 | [P1 记录](acceptance/p1.md)；`packages/ave-engine`、`services/daemon/src/native` |
| P2 独立交付 | 从注册媒体创建工程，预览、重启、获批导出和独立全流解码 | [P2 记录](acceptance/p2.md)；[发布测试](../services/daemon/test/native-release.test.ts) |
| P3 人机交接 | Desktop/Web、手机和 Pi 使用 v4 原生项目、候选、修订与事件 | [P3 记录](acceptance/p3.md)；[v4 权限矩阵](../conformance/v4/access.json)、[socket 测试](../services/daemon/test/network-v4.test.ts) |
| P4 自主创作 | Pi 只写隔离候选，plan 只读，支持每轮上下文、分页、重放、检查点和冲突报告 | [P4 记录](acceptance/p4.md)；[Pi loopback 测试](../services/daemon/test/pi.test.ts)、[协议回放](../services/daemon/test/native-replay-protocol.test.ts)。真实在线模型未验证 |
| P5 图像精修 | 独立 Pixelweave 适配器、授权区域、保护区校验和候选图层采纳 | [P5 记录](acceptance/p5.md)；多帧跟踪与生成能力不由此推断为可用 |
| P6 质量与性能 | 证据模型、渲染缓存、调度、混音/解码检查和可复现基线 | [P6 记录](acceptance/p6.md)；长片峰值内存和复杂工程压力仍未完成 |
| P7 旧运行时退出 | 只保留原生运行时、v4 协议、FFmpeg/ffprobe、Electron 和 `ave-guard`；旧格式显式拒绝 | [P7 记录](acceptance/p7.md)、[native-only 门禁](../scripts/check_native_only.py)。本机 Linux 未签名包已验证；干净机器与跨平台安装包未验证 |

第一个发布候选是 P2 的无头剪辑与交付链路。P3–P5 的界面或模型能力不能反向证明 P2 的独立交付失效；反之，本地 loopback 也不能代替在线模型或真机证据。

## 2. 不可逾越的工程规则

1. **单一事实源。** Daemon 独占项目数据、写锁、审批、任务和事件。Desktop、Web、Android 和 Pi 只通过 v4 客户端协议连接，不直接写 SQLite 或工程文件。
2. **不可变快照。** `.ave` 是带 `schemaVersion` 的 UTF-8 JSON。对象 ID 唯一、引用可解析、嵌套无环；不接受宿主路径、外部 URL、脚本入口或未知字段。
3. **精确时间。** 帧率使用约分后的正整数分数，区间为 `[start,end)`。源 PTS、序列帧和音频采样分别建模，转换从绝对边界计算，不能用平均帧率反推变帧率源。
4. **原子编辑。** 未知操作默认拒绝。任何操作、约束或资源校验失败，整批不生效；一次有效批次可一步撤销。
5. **候选隔离。** Pi 只写分配的候选。采纳以当前工作版本为父节点产生新修订；基线移动时报告冲突，不静默合并。
6. **原片只读。** 媒体和字体按内容哈希进入 CAS。拒绝旧格式不会修改原文件，也不会删除用户原件。
7. **交付另行批准。** 预览不复用导出审批。最终导出绑定修订、范围、参数和计划摘要，批准后重新鉴权，并经独立全流解码。

## 3. v4 接口面

[contracts](../packages/contracts/src/native-rpc.ts) 是唯一方法注册表，[general wire types](../packages/contracts/src/general.ts) 只接受协议 4，[v4 schema](../packages/contracts/src/v4.schema.json) 当前生成 95 个定义、39 个方法。[client SDK](../packages/client-sdk/src/connection.ts) 默认 v4；Daemon 在 [network](../services/daemon/src/network.ts) 握手阶段拒绝未声明版本、v2、v3 和未知方法，返回 `SCHEMA_UNSUPPORTED`。

原生方法覆盖：

- 项目、修订、快照、编辑、撤销/重做；
- 候选创建、编辑、状态、采纳、丢弃；
- 原生 Pi 会话、分页和喊停；
- 分块媒体上传、取消和回执；
- 临时预览及其分块下载；
- 导出申请、列表、批准和已获批产物分块下载；
- OTIO、EDL、CSV、SRT、VTT 只读交换文档；
- 设备、模型和通知等工作站能力。

不提供旧 `project.*`、`cut.*`、`job.*`、旧 `chat.*`/`review.*`、上传/下载旧方法或任何 `native.migration.*`。v4 也不提供便携工程副本 RPC；[portable 模块](../services/daemon/src/native/portable.ts) 仅作为内部有界流格式库保留。

## 4. 旧格式拒绝边界

[input.ts](../services/daemon/src/native/input.ts) 只包含显式拒绝逻辑，没有旧解析器、迁移器或恢复器：

- 媒体上传 `begin` 拒绝旧扩展名；直接媒体登记也检查路径名；
- 已存储内容检查旧文档标记，改名伪装不能绕过；
- `.ave` 快照解析器只接受原生格式，旧文档不能通过建工程或便携导入进入系统；
- Pi 沙箱继续禁止工程文件和凭据访问。

[回归测试](../services/daemon/test/native-media-upload.test.ts) 使用运行时生成的旧文档，覆盖文件名、内容伪装、直接登记和建工程，并比较拒绝前后的原文件字节与 SHA-256。旧版本的数据导出/备份必须在最后一个兼容版本完成，新版不承诺原地迁移。

## 5. 验证分层

### 每次修改

```sh
npm run typecheck
npm run generate:schema
python3 scripts/check_native_only.py
python3 scripts/check_native_rpc_surface.py
python3 scripts/check_native_boundaries.py
python3 scripts/check_project.py
NODE_OPTIONS=--max-old-space-size=1024 \
  npx vitest run --maxWorkers=1 --no-file-parallelism
python3 -m unittest discover -s scripts -p 'test_*.py'
```

RPC 变更还要审阅生成的 Schema 和 [v4 权限矩阵](../conformance/v4/access.json)，不能用放宽旧断言代替新契约。Pi SDK 定制另跑 `npm run test:pi`、`npm run pack:pi` 和 [AVE Pi 集成测试](../services/daemon/test/pi.test.ts)。

### 发布前

- 真实 FFmpeg 创建、编辑、重启、撤销、预览、获批导出和独立解码；
- 真实 WebSocket v4 握手、旧版本拒绝、上传/下载和设备吊销；
- 真实 Rust relay 密文转发，`cargo test --locked --jobs 2 --manifest-path services/relay/Cargo.toml`；
- Web bundle、Electron smoke、Android export 和安装 payload 审计；
- 安装清单与实际子进程检查，确认没有旧 CLI、旧动态库或旧格式模块。

### 必须分别记录，不能互相替代

真实在线模型、真实 GPU 视觉/生成模型、桌面实机窗口、Linux/macOS/Windows 签名包、Android 模拟器与真机、公网中继、推送、长片峰值内存。开发构建、本地 loopback、未签名包和单帧测试只是各自范围的证据。

## 6. 文档与门禁维护

功能变更同步更新 [README](../README.md)、[RUNNING](../RUNNING.md) 和本文件的当前状态。旧格式或旧协议删除后，不得保留指向已删除模块的链接。`DIVISION.svg` 只由 [update_division.py](../scripts/update_division.py) 生成；职责变更修改 [team.json](team.json)，功能提交不携带生成的分工图。

仓库中的旧参考目录不是运行时或安装输入。`dist/`、`node_modules/`、缓存、媒体、凭据和安装包不提交。打包时只复制当前源码对应的编译产物，并用 native-only 门禁检查暂存安装树，不能把 stale `dist/` 当成发布证据。
