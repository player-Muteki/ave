# 私有工程和修补工作流

0.1.8 开发版将原件、供体图、核验和撤销记录保存在私有工程中。工程目录内有可恢复数据，勿直接分发。示例使用当前目录下的 PNG，全部命令在本地执行。文件名和摘要是两个不同概念，工程名和资产名只使用英文字母、数字、下划线、点及短横线。首次导入只读原件，保存原字节和原生尺寸的像素检查点。

```sh
pixelweave project import input.png --project demo
pixelweave project asset permit.png --project demo --name allowed
pixelweave project asset hole.png --project demo --name repair
pixelweave project show --project demo
```

复制返回的 `revision` 摘要替换下列字符串中的 `PARENT`。把以下内容保存为工程同级文件 `repair.json`。请求文件中的工程名按该文件的父目录解析。蒙版必须为同尺寸灰度 PNG。顶层 mask 声明许可，操作 mask 声明待修区域，白色是核心，灰阶是过渡，黑色不改。可选的二值 core 能单独指定必须完全替换的区域。核心与禁止写入区域冲突会指出位置。

```json
{
  "schema": "pixelweave/0.2-draft.2",
  "project": "demo",
  "revision": "PARENT",
  "mask": "allowed",
  "lockAlpha": true,
  "operations": [
    {"op": "inpaint", "mask": "repair", "variants": 3, "seed": 17}
  ]
}
```

可登记同尺寸二值 PNG 作为顶层 protect、操作 donorMask 与 exclude。protect 禁止写入，exclude 禁止采样。所有待修区域均从供体中扣除。可用 guides 数组描述 structure 和 barrier，每条线含 type 和 points。坐标系原点在左上，像素中心为半整数。折线至少两个点，三次曲线另加 `"curve":"cubic"` 且使用四个点。材质边界必须闭合或贯通至画布边界。结构线两端要有可用材质。

也可在请求顶层添加 `"excludeRects":[[12,18,24,10]]`。每个框使用整数 `[x,y,宽,高]`，左上包含、右下不含。示例禁止从 x 为 12 到 35、y 为 18 到 27 的像素取样。指定时填 1 到 64 个非空且完全在画布内的框，省略表示不加框。它与禁采蒙版合并，对所有操作生效，不增加写入许可。变更后需重新生成候选并核验。客户端使用本次构建附带的 0.2-draft.2 清单。

```sh
pixelweave apply --protocol 0.2-draft.2 repair.json choices
pixelweave compare --project demo --candidates CANDIDATE_A CANDIDATE_B --output review
```

### 带光照和材质边界的修补

将下面的字段放在单个 inpaint 操作中。points、litPoint 和半影宽度的单位都是原画布像素。坐标以左上角为原点，像素中心各加 0.5。示例中的尺寸和受光侧仅用于说明。

~~~json
{
  "op":"inpaint","mask":"repair","illumination":"local",
  "match":"spatial","blend":"multiband-screened",
  "guides":[
    {"type":"barrier","points":[[140,0],[140,120]]},
    {"type":"shadow","points":[[12,48],[116,48]],"litPoint":[64,89],"mode":"auto"}
  ]
}
~~~

barrier 需闭合或延伸至两端画布边缘。自动模式需要阴影两端各有同材质、完整且未过曝的明暗参照。两端不足或互相矛盾时返回 SHADOW_UNRELIABLE，重新标注后再运行。有可靠测量值时可以改为 manual，同时传入 ratio 三通道线性暗亮比和 penumbraPx 的 10% 到 90% 过渡宽度。多段折线和四控制点的曲线都可使用，后者需附 "curve":"cubic"。

structure 线要从已知纹理穿过洞口延伸到另一端的已知纹理。可用 anchors 传入一对额外的起、终点，或用 period 指定法向重复周期。引擎按两端的剖面估计宽度变化，沿标线切向和法向寻找有完整插值邻域的样本。每次操作的 statistics 记录各尺度覆盖、图割次数和结构线的采样量。边缘过窄时需补充采样范围。

空间匹配按材质分别拟合。在保留样本上没有改善时，会在 lighting.materials 里注明实际采用的 global 或 identity。blend 可选 feather、multiband 和 multiband-screened。多频段只在过渡带读取旧样本，最后一种还会在统一光照下求解带颜色约束的泊松方程。统计中保留残差、迭代和被截断的像素数量。来源图给出直接纹理来源，光照、匹配与融合的邻域依赖要结合工程中的约束、参数和重放结果复查。

### 核对候选

按[离线示例](offline.md)打开私有校样。选择操作后可调整结构线和材质边界。新建阴影线时，完成折线后在受光侧单击以填写 `litPoint`，默认使用 `mode: auto`。禁采框用两个对角点绘制。撤销、重做只影响页面内的标注。导出的请求另存到原请求同级，重新运行 apply 并使用新输出目录。

从 `choices/report.json` 获取真实候选 ID。逐份检查 PNG、诊断、原尺寸对照与来源图。来源 PNG 为 RGBA16，前两通道分别是供体 x 与 y 加一，第三通道的低 4 位为支撑半径，第 4 到 9 位、第 10 到 15 位分别是 x、y 的 1/64 像素偏移，第四通道为零表示此操作未写入。在相同结果被合并后，候选数量可能少于请求数量。查看对照不会移动当前版本。

将以下内容保存为 `verify.json`。候选和授权分别使用 apply 返回的 candidate 与 authorization 摘要。用 `pixelweave verify --protocol 0.2-draft.2 verify.json evidence` 独立重算。只有在检查图像且确认符合意图后，才用新返回的 verification 摘要和真实复核理由填写决定。

```json
{"schema":"pixelweave/0.2-draft.2","project":"demo","revision":"PARENT","candidate":"CANDIDATE_A","authorization":"AUTHORIZATION"}
```

将复核决定保存为 `decision.json`。

```json
{"schema":"pixelweave/0.2-draft.2","project":"demo","revision":"PARENT","candidate":"CANDIDATE_A","verification":"VERIFICATION","decision":"accept","reason":"请替换为本次复核位置和判断依据"}
```

```sh
pixelweave project accept --project demo --parent PARENT --candidate CANDIDATE_A --decision decision.json
pixelweave project history --project demo
```

所有移动版本的操作都要带当时的父版本。竞争写入时返回码 5 表示重新读取当前状态。使用 `project undo`、`project redo` 并指定 `--project demo --parent ID`。使用 `project branch` 加上 `--name alternative` 从当前版本建立并切换分支。以 `project checkout` 切回已存在的分支。可用 `project restore --project demo --output restored.png` 恢复像素。另加 `--original` 并使用原文件扩展名可取回原件字节。

## 迁移私有工程

```sh
pixelweave project pack --project demo --output private.pwproject
pixelweave project unpack private.pwproject --project restored
```

打包会先在本机做一次恢复演练。默认保留所有已采纳版本、已登记资产、分支和重做位置。给 pack 增加 `--revision ID` 时，只存该版本及其祖先和所依赖的资产，在接收端生成一条 main 分支。解包只接受新目录。打包和解包均返回 archiveSeal，可通过独立渠道核对。该校验值用于检查完整性，不能证明来源身份。私有包包含原始文件和修补来源，不加密，禁止混入公开成品。

## 发布一套成品

将采纳后的 revision 和 approval 填入 `delivery.json`。

```json
{"schema":"pixelweave/0.2-draft.2","project":"demo","revision":"REVISION","approval":"APPROVAL","profile":"flat-exact","formats":["png","svg","svgz"],"precision":"srgb8-exact","history":"none","require":["pixelAudit","diagnostics","deliveryAudit"]}
```

```sh
pixelweave export --request delivery.json --output public
pixelweave audit --request delivery.json --input public --output private-audit
```

仅发布状态为 published 且 publicReady 为 true 的 public 目录。校验报告、项目、原件和标注留在私有空间。预览候选与耗尽诊断预算的候选需要重新计算。已批准单幅图的独立导出另见[成品核验](delivery.md)。

## 指定敏感移除

首次编辑就要在顶层加入 removal，交付时重复同一对象、选择 redacted，并将 privacyAudit 加入 require。程序核对登记的二值遮罩及其向四周扩张的像素边距。边距包含在完整替换区内。锁定 Alpha 时，原敏感区内任何非不透明样本都会导致拒绝。只在确认可以改变透明度时显式设置 `"lockAlpha":false`。

```json
{"sensitiveMask":"private-zone","marginPx":4,"method":"isolated-inpaint","completeCoverage":true,"counterfactual":true}
```

另一种模式用 `"method":"solid"` 并附加 `"color":[0,0,0]`，表示原件传递函数下的三通道 8 位色值。此时 operations 必须是空数组。两种策略都要求原件、标注和处理链可追溯。未在首步隔离的工程必须从导入版本重新开始，后续版本须能在已隔离结果上重放。核验只涉及圈定的原生栅格区域和固定标注。人脸身份推断、遮罩外的影子、由操作者在标注中携带的信息都需另外复查。

## 本地工作器

以 `pixelweave serve --stdio --root DIR --protocol 0.2-draft.2` 启动。每行收发一条 JSON-RPC 2.0 消息。根目录须可信且仅供工程参与者写入。使用简单文件名，workspace 只允许指定根目录的一个直接子目录。所有导入都核对原始字节的 SHA-256，解包核对打包时的 archiveSeal。安装目录 share/pixelweave 中的 manifest-v0.2-draft.2.json 与工作器的 contractSha256 对应，收发前可用同目录四份 Schema 离线验证。默认服务和 `--experimental-schema 0.2-draft.1` 继续独立运行。

```json
{"jsonrpc":"2.0","id":1,"method":"capabilities"}
{"jsonrpc":"2.0","id":2,"method":"project.show","params":{"project":"demo"}}
{"jsonrpc":"2.0","id":3,"method":"apply","params":{"requestFile":"repair.json","output":"choices","async":true,"idempotencyKey":"attempt-01"}}
```

工作器先读入请求文件内容，也可直接传 request 对象。任务按接收顺序执行，最多等待 32 项。耗时操作请设 async 为 true。同步调用会等待前序任务，标准输入关闭后服务会等待队列完成。用返回的 jobId 调用 job.status 或 job.cancel，两个方法都只接收 jobId 字段。也可在另一进程中执行下列命令。

```sh
pixelweave job status --root DIR --id JOB_ID
pixelweave job cancel --root DIR --id JOB_ID
```

相同 workspace 下的幂等键绑定一次调用，包括输出名和请求内容。重复调用返回原作业状态，更换内容需要新键。状态保存在根目录的私有 .pixelweave-jobs 中，不能随成品分发。completed 表示已结束运行，读取 result 了解复核和发布状态。cancelAccepted 只表示取消请求抢先到达，最终取消由 cancelled 和退出码 6 确认。进入提交阶段后等待最终回执。进程异常退出会显示 interrupted，publication 为 unknown 时先检查工程历史或独立审计输出目录。确认是否已提交后再决定是否用新键重试。新进程不会自动重放写操作。
