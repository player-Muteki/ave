# Pixelweave 常驻进程与冻结契约

## 0.1.9 直接编辑单一写入口（推荐）

面向 Agent 与宿主服务的 0.1.9 协议为 `pixelweave/direct-edit/0.1-draft.1`（清单见 [manifest-direct-edit-0.1-draft.1.json](../schema/manifest-direct-edit-0.1-draft.1.json)）：

- **常驻 JSON-RPC 2.0**：`pixelweave serve --stdio --root DIR --protocol direct-edit`
  - 视觉写方法仅有 `edit`（`writeMethods: ["edit"]`）；只读方法为 `capabilities`、`observe`、`verify`、`audit`、`classify`。
- **MCP 2025-11-25**：`pixelweave serve --stdio --root DIR --protocol mcp`
  - `tools/list` 仅注册一个视觉写工具 `edit` 以及只读观察/校验/审计/判型工具，不包含 `apply`、`--overlay`、`--flatten` 或任意文件写入。
- **退出码与状态机**　`0` 成功或无变化，`1` 运行或交付失败，`2` 参数错误，`3` 硬拒绝，`4` 等待引导或复核，`5` 版本或幂等冲突，`6` 已取消。

### 提交、补交和回读

宿主核准候选时可以指定交付文件。下例把目标绑定到工程目录同级的 `review.svg`，Agent 的请求中不传文件路径。

```sh
pixelweave direct authorize --project p --prepared prep-01 --candidate candidate-a \
  --decision-ref review-01 --reason "已核对预览" --deliver review.svg
```

| commit 的状态 | 宿主可以确认的结果 |
|---|---|
| `committed` | 已保存私有版本，尚未指定交付目标。此时 `publicReady=false` |
| `published` | 成品已写入指定位置，回读字节与审计摘要相符 |
| `unchanged` | 没有新增版本。检查 `publicReady` 和 `delivery.delivered` 确认是否交付 |
| `committed_pending_delivery` | 私有版本已提交，成品写入或回读失败。保留原请求重试 |

CLI 可在提交时用 `--deliver FILE` 选定目标。首次提交没有交付目标时，可为同一请求补充目标。文件丢失时重放原提交可从已提交版本补写，不会再产生版本。换目标、重用请求 ID 提交不同内容、在后续版本上重放旧交付、覆盖其他人后来修改的文件都会被拒绝。

`verify` 解析指定版本并核对母版与矢量内容。文件审计须提供同一工程和版本。A 类 `redacted` 交付需要绑定输出摘要的替换证明。B 类当前无法提供该证明，返回 `PRIVACY_UNPROVEN`。B 类编辑在 1、2、4、8 倍渲染下逐个核对变化样本所属的原始掩码单元。

曲面融合根据舌尖或其他曲面末端所在一侧确定前景线方向，`occlusion.emergingSide` 报告输入点序对应的符号。诊断在融合后检查可见像素连通性。完全遮挡或断开的曲面不能提交。修补的供体坐标图仅在私有工程内保存，`provenance[].sourceMaps` 提供其摘要。

---

## 0.2.0 直接编辑契约：`pixelweave/direct-edit/0.2`

0.2.0 在 `0.1-draft.1` 之上只新增造型与预览能力，安全底座不变：唯一写方法仍是 `edit`，写区仍是
`W = bounds ∩ mask \ protect`，`redacted` 仍需反事实字节证明，成品仍是零历史单覆盖。
清单与三份 JSON Schema 见 [manifest-direct-edit-0.2.json](../schema/manifest-direct-edit-0.2.json)；
生成器为 `tools/schema20.py`（`--check` 纳入 CTest 的 `registry20`）。

### 三阶段：`draft` → `prepare` → `commit`

| 阶段 | 写账本 | 推进 `epoch` | 产物 | 能否 `authorize` |
|---|---:|---:|---|---|
| `draft` | 否 | 否 | ROI 对比图与逐步 `stepPreviews`（可选内联 base64 PNG） | 不能，返回 `DRAFT_CANNOT_AUTHORIZE` |
| `prepare` | 幂等记录与候选块 | 否 | 完整诊断、反事实隐私证明、`bindingDigest` | 可以 |
| `commit` | 不可变版本事件 | 是 | 私有版本或已交付成品 | 终态 |

`draft` 只用于草稿打磨：它按请求计算候选，写入 `drafts/<requestId>.json` 这一非账本标注后返回，
不新增版本、不改变 `epoch`、不签发候选。`draft` 目前仅支持 Class A 照片工程；B 类请直接
`prepare`。宿主对 `draft` 的 `requestId` 调 `authorize`/`commit` 会得到 `DRAFT_CANNOT_AUTHORIZE`。

### 内联造型 guide 与逐步子掩码

- `changes[].guide` 可以是已登记 guide 的 ID 字符串，也可以是内联对象。**只有** `vector`、
  `mesh_warp`、`adjust`、`repair` 接受内联对象；`shape`、`synthesize`、`integrate`、`erase`、
  `recolor`、`warp` 仍要求宿主登记的 ID，以保持 0.1.9 的最小攻击面。
- 内联对象经规范化 JSON 写入内容寻址块，摘要以 `inlineGuide:<stepIndex>` 进入 `resource_pins`
  与 `bindingDigest`，宿主核准即绑定每一条路径和每一个控制点。
- `changes[].mask` 是可选子掩码，必须由宿主登记，只会把该步写区收窄为 `W_k = W ∩ mask_k`；
  未登记时返回 `SUBMASK_NOT_REGISTERED`（退出码 5）。
- `changes` 上限 32 步；单个 `vector` SVG ≤ 512 KiB、节点 ≤ 2,048、路径命令 ≤ 32,768、树深 ≤ 32。

### 预览与 `observe` 读数

`preview` 字段在 `draft`/`prepare` 中可用：

```json
{"includeStepPreviews": true, "roi": [900, 880, 420, 480], "zoom": 2,
 "returnInlineImages": true, "maxImageBytes": 1048576}
```

- `previews[]` 每项为 `{name, mimeType, width, height, bytes}`，请求内联时再带 `data`
  （base64 PNG）；超过 `maxImageBytes` 的项带 `omitted` 说明。
- MCP `tools/call` 会把 `image`/`previews[].data` 作为标准 `image` 内容块追加在文本块之后，
  单帧累计内联数据不超过 7 MiB，保证整条 JSON-RPC 帧低于 8 MiB。
- `observe` 在 `view.sampleMetrics: true` 时返回 `metrics`：`colorStats`（`meanRgb`、`medianRgb`、
  `p10Rgb`、`p90Rgb`、最多 8 色 `palette`）、`lighting.estimatedLightDir`、
  `camera.estimatedPsfSigma` / `estimatedNoiseSigma`；`view.returnInlineImage: true` 时追加
  `image` 裁剪块。

### 三个新原语

| kind | 关键参数 | 语义 |
|---|---|---|
| `vector` | `svg`、`blendMode`（`normal`/`multiply`/`soft-light`/`preserve-luma`）、`opacity`、`featherPx`、`matchCamera`、`lockAlpha`、`seed` | 白名单 SVG 在 ROI 内光栅化，按线性光合成进 `W_k`，成品不留任何图层 |
| `mesh_warp` | `mode`（`grid`/`ribbon`）、控制点、`featherPx`、`matchLighting`、`sampleSource`（`original`/`current`）、`lockAlpha` | 双三次重采样原图真实纹理；`ribbon` 中线用 Catmull-Rom 平滑，目标网格自交即拒绝 |
| `adjust` | `exposureEv`、`temperature`、`tint`、`saturation`、`contrast`、`gamma`、`featherPx` | 线性光局部调色，保留原生纹理；羽化不会渗到 `W` 或 protect 之外 |

`mesh_warp` 的每次双三次采样都会检查核内 16 个源像素；任一像素位于 `blocked_read`
（敏感区或禁采区）即返回 `FORBIDDEN_SAMPLE`。

### 新增拒绝码

| 错误码 | 退出码 | 触发场景 |
|---|---:|---|
| `SVG_UNSAFE_NODE` | 3 | 内联 SVG 含禁止标签/属性（脚本、`<image>`、`<use>`、`filter`、外链、DTD、注释等） |
| `SVG_COMPLEXITY_LIMIT` | 3 | 内联 SVG 超 512 KiB、节点/路径/深度超限 |
| `WARP_FOLD_INVERTED` | 4 | 目标网格出现翻转或自交单元，返回首个单元坐标 |
| `SUBMASK_NOT_REGISTERED` | 5 | `changes[].mask` 引用未登记的掩码 |
| `DRAFT_CANNOT_AUTHORIZE` | 2 | 对 `draft` 的 `requestId` 调 `authorize` 或 `commit` |

### 诊断扩展

0.2.0 在原有 8 项诊断之外，仅在对应原语参与时追加两项（0.1.9 编辑仍恰好 8 项）：

- `vector_seam`：写入区边界 2px 内的亮度阶跃与周边高频能量的比值；> 4 报警，> 12 硬失败。
- `warp_distortion`：形变区局部梯度相对原图的拉伸比；> 6 或 < 1/6 报警。

---

## 冻结兼容协议：`pixelweave/0.1`（0.1.6 起保持不变）

本节定义已冻结的 `pixelweave/0.1` 调用方式（清单摘要 `8b9ffd3d3d4873739f2b590d12f2b37d3a7c9ca8a5ec3b239d176a6e4534f4b7` 不变），与 0.1.9 Agent 默认服务隔离。一次性 CLI 和常驻进程共用请求解析器、渲染、回读验收和报告生成逻辑。单个进程串行执行任务，帧内可以多线程并行。进程只使用标准输入输出和本地文件。

## 先跑一个会话

在源码根目录构建后，用空工作区启动。下面四条消息复用同一个进程。每个响应单独占一行，第四条返回的 `hits` 应至少为 1。末尾关闭输入，等待进程退出。

```sh
work=$(mktemp -d)
cp examples/dog.png examples/observe.json "$work/"
build/pixelweave serve --stdio --root "$work" --cache-mib 192 <<'JSONL'
{"jsonrpc":"2.0","id":1,"method":"capabilities"}
{"jsonrpc":"2.0","id":2,"method":"observe","params":{"requestFile":"observe.json","output":"eye"}}
{"jsonrpc":"2.0","id":3,"method":"apply","params":{"request":{"schema":"pixelweave/0.1","frames":[{"source":"dog.png"}],"region":[572,0,128,128],"lockAlpha":true,"operations":[{"op":"grade","ev":-0.8,"feather":10}]},"output":"render"}}
{"jsonrpc":"2.0","id":4,"method":"cache.stats"}
JSONL
```

验收前，将 `render/0.png` 复制成该工作区的 `candidate.png`，复用原始授权和底图，发送下列消息。交互调用时可在同一进程中等待 `apply` 响应、核对文件并复制，随后继续发送 `verify`。仓库中的 [session.py](../examples/session.py) 会自动完成这一步。

```json
{"jsonrpc":"2.0","id":5,"method":"verify","params":{"output":"audit","request":{"schema":"pixelweave/0.1","frames":[{"source":"dog.png","candidate":"candidate.png"}],"region":[572,0,128,128],"lockAlpha":true,"view":{"showGate":true}}}}
```

## 协商和兼容

首先读 `capabilities`，要求 `name=pixelweave`、`protocol=pixelweave/0.1`、`reportSchema=pixelweave.report/0.1` 和所需方法。`version` 标识可执行程序的版本。`contractSha256` 是下表三份规范的[清单](../schema/manifest-v0.1.json)原始字节的 SHA-256。v0.1.6 发布值为 `8b9ffd3d3d4873739f2b590d12f2b37d3a7c9ca8a5ec3b239d176a6e4534f4b7`。安装位置为 `<prefix>/share/pixelweave/`。规范固定为 LF 换行，可离线解析。

| 文件 | 注册 URI | 校验入口 |
|---|---|---|
| [studio-v0.1.json](../schema/studio-v0.1.json) | `urn:pixelweave:request:0.1` | `#/$defs/observe`、`#/$defs/apply`、`#/$defs/verify` |
| [report-v0.1.json](../schema/report-v0.1.json) | `urn:pixelweave:report:0.1` | 根对象 |
| [rpc-v0.1.json](../schema/rpc-v0.1.json) | `urn:pixelweave:rpc:0.1` | `#/$defs/requestLine`、`#/$defs/responseLine`、`#/$defs/cliSummary`、`#/$defs/cliError` |

按清单的 `uri` 将三份文件注册到同一个 JSON Schema Draft 2020-12 注册表，再解析跨文件引用。先验证可信清单的摘要，再逐个核对表内摘要。示例见 [contract.py](../tests/contract.py)。Schema 检查结构和范围，引擎还要核对图像、素材摘要、几何、序列长度、时间顺序和文件系统约束。

冻结范围包括请求与报告的字段和单位、调用方法、传输上限、状态及错误分类。新增不兼容行为需要新版本号和单独的规范。不要覆盖这套文件。构建会校验三份文件的散列，契约测试还固定清单本身的散列。旧报告可能没有 `audit.boundary.worstPixel`，0.1.6 写入该字段。计时、错误消息原文、缓存统计值、工作块数和压缩后字节不承诺跨构建一致。精确重放请保存可执行程序、依赖版本、输入和规则。

## stdio 帧格式

- 使用 [JSON-RPC 2.0](https://www.jsonrpc.org/specification) 的命名参数。启动命令为 `pixelweave serve --stdio [--root DIR] [--cache-mib N]`，亦可简写为 `pixelweave --stdio`。启动参数错误会退出。日志与诊断只走 stderr。
- 每行一条 UTF-8 消息，以 LF 或 CRLF 结束。一次可发送一个请求或 1 至 32 项的数组。数组按顺序执行，每项独立发布，单项失败不撤销其他项。整批超过上限或含重复 JSON 键会被拒绝。响应按请求顺序返回，客户端应以 `id` 匹配。
- `id` 可为最多 256 个 Unicode 码点的字符串、绝对值不超过 9007199254740991 的整数或 `null`。推荐唯一字符串。合法通知省略 `id`，即使执行失败也没有回包。只含通知的批次不会产生空行。需要验收的任务请始终提供 ID。
- 一行最多 8 MiB，不计终止符。任务 JSON 最多 4 MiB。超长行被丢弃到下一个换行符，后续请求仍可执行。禁止重复键、原始 NUL 和过深嵌套，解析事件深度上限为消息 36、任务 32，达到上限即拒绝。EOF 前没有换行的最后一条仍会处理。
- 帧图像、预览和报告通过文件交换。响应不携带整图。客户端需持续读取 stdout，并按任务设置超时、磁盘与进程内存预算。一个进程处理一个信任域。

## 六个方法

| 方法 | params | 结果 |
|---|---|---|
| `capabilities` | 省略、`{}` 或 `[]` | 版本、契约摘要、方法和上限 |
| `observe` | job | 原图、可选候选的观察报告及预览 |
| `apply` | job | 候选 PNG 及逐帧回读报告 |
| `verify` | job | 独立保护区、透明度、边界与时序报告 |
| `cache.stats` | 省略、`{}` 或 `[]` | 缓存用量和命中统计 |
| `cache.clear` | 省略、`{}` 或 `[]` | 清空缓存和计数器后的统计 |

`job` 必须提供新的输出目录名 `output`，再从 `requestFile` 和 `request` 中二选一。文件请求按原始字节计算 `requestSha256`。内联请求由 nlohmann/json 按键排序并紧凑序列化，按该字节串计算。需要与 CLI 的请求文件哈希一致时使用 `requestFile`。图层、几何、蒙版和时序语义见[操作说明](studio.md)。

`--root` 默认当前目录，必须存在。可选的 `workspace` 指向其下已存在的一级普通目录。请求文件、输入文件和新输出目录均相对该工作区。名称由 1 至 180 个 ASCII 字母、数字、下划线、短横线或点组成，首字符不得为点。拒绝路径分隔符、链接形式的输入和子工作区。Windows 还拒绝以点结尾的名称、保留设备名及重解析点。命令行根目录可以有中文和空格。使用主机独占的工作区，处理期间保持输入内容不变。不要依赖路径检查来隔离有权并发替换本地目录或设置硬链接的用户。

## 验收规则

RPC 的 `result` 包含 `output`、`exitCode` 及 CLI 同名摘要字段 `status`、`report`、`reportSha256`、`frameCount`、`elapsedMs`。先按字节核对 `<工作区>/<output>/report.json` 的 SHA-256，再核对动作、帧数、输入摘要、候选摘要和质量指标。`elapsedMs` 截止到报告序列化前，端到端耗时应由主机测量。

| status | 退出码 | 调用方处理 |
|---|---|---|
| `observed` | 0 | 观察完成，可继续规划 |
| `candidate` | 0 | 已生成候选，交给独立验收 |
| `passed` | 0 | `verify` 通过当前规则 |
| `review` | 0 | 保留报告并复查边界、抠图或时序，不自动放行 |
| `failed` | 3 | 存在硬约束违规，保留诊断并拒绝候选 |

`apply` 发现硬约束违规会丢弃整批，返回执行错误。`observe` 携带候选或 `verify` 检测到违规则正常发布诊断并返回 `failed`。自动放行需同时确认 `apply` 没有待复查项，独立 `verify` 返回 `passed`，并且规则与可信输入摘要一致。`verify` 无法替代对画面内容的人工或模型评审。

| RPC error.code | 含义 |
|---|---|
| -32700 | JSON 解析失败 |
| -32600 | 无效信封、行或批次越界、重复键或嵌套超限 |
| -32601 | 未知方法 |
| -32602 | 参数或任务无效，`data.status=invalid`、`data.exitCode=2` |
| -32000 | 任务执行失败，`data.status=error`、`data.exitCode=1` |
| -32603 | 内部调度错误 |

表中带 `data` 的两种任务错误还包含诊断 `message`。不要按消息原文分支。一次性 CLI 任务的输入与执行错误将 `status` 和 `message` 写到 stderr，进程分别退出 2 或 1。运行中的 RPC 单条错误不会终止后续请求。通信中断后先检查预定目录是否已经发布，保留已有结果，重试使用新名称。

## 缓存与发布边界

- 默认 192 MiB，可配置 0 至 2048 MiB。最多 1024 项，按最近最少使用顺序逐项淘汰。0 禁用跨任务复用，单帧内重复引用仍共享一次解码。统计含 `bytes`、`limitBytes`、`entries`、`hits`、`misses`、`evictions`、`bypassed`。`bytes` 只计已缓存的解码样本容量，活跃任务、元数据和工作缓冲另计。
- 每个任务首次引用文件时重新读取并计算 SHA-256，即使路径、大小和修改时间都相同也会重新认证。键区分颜色、灰度、透明度及内联 SVG。逐帧回读通过的候选也能复用。缓存命中仍要检查 `pins` 并执行逐像素验收。缓存没有磁盘持久化，退出后释放。
- 非空 `pins` 必须与实际使用的所有文件名和小写 SHA-256 一一对应。内联 SVG 由请求自身锁定。带摘要的请求未超过 4 MiB 时写入 `replay.json` 并给出 `replaySha256`。重放前把文件放回原素材旁，使用全新输出目录。
- 同父目录暂存完整作业，再以独占名称发布。平台实现集中在 [publish.cpp](../src/publish.cpp)，分别使用 [Linux 的 RENAME_NOREPLACE](https://man7.org/linux/man-pages/man2/rename.2.html)、[macOS 的独占重命名](https://developer.apple.com/documentation/foundation/urlresourcekey/volumesupportsexclusiverenamingkey)和 [Windows 的 MoveFileExW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw)。其他 POSIX 环境或不支持相应原语的文件系统先独占创建空目录，再替换为整个作业。此时读者可能短暂看见空目录。进程异常中断可能留下暂存目录或空占位。以成功响应和通过摘要校验的报告为准。没有跨断电持久性承诺。
