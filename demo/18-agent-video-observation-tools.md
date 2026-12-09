# 18 · Agent 视频观察工具设计

原生 Planner 通过已有的 `get_contact_sheet` 请求原片概览或连续帧。daemon 校验项目、素材、选区和模型授权，用 FFmpeg 生成可追溯到原片时间的 JPEG，规划 Worker 将图像附入下一轮模型请求。文字证据检索和工作台中的证据跳转属于后续设计。

## 一次工具调用解决什么问题

用户问「他什么时候第一次拿起杯子」。Agent 需要先缩小查找范围，再看连续几帧，区分「碰到杯子」和「杯底离开桌面」。系统从素材读取画面和时间，拥有视觉输入能力的调用方负责解释画面。帧号与原片时间供后续定位、剪辑和审片引用。

| 操作 | Agent 什么时候用 | 工具与状态 |
| --- | --- | --- |
| 概览 | 给整段授权素材或某个选区抽样，决定下一步该看哪里 | `get_contact_sheet`，传 `observation.mode = overview` |
| 逐帧追看 | 已知大致范围，需要看动作顺序或核对边界 | `get_contact_sheet`，传 `observation.mode = inspect` |
| 查已有证据 | 有一句描述，想从带时间的已知证据中找候选 | 后续扩展 `get_analysis` 的 `query` 参数 |

`get_contact_sheet` 属于现有 17 个规划工具。省略 `observation` 时仍返回流信息和索引摘要。可先用此调用取得要看的视频 `streamUid`。模型请求的 strict schema 与 daemon 校验使用同一输入契约。[工具契约](../packages/contracts/src/v1.ts) · [规划工具](../services/planner-worker/src/tool-schemas.ts) · [daemon 工具分发](../services/daemon/src/tool-broker.ts)

## 观察请求与证据

输入包含 `assetId`、`contentHash` 和可选的 `observation`。项目、运行和操作者由 daemon 绑定。以下请求查看原片第 12 至 14 秒之间的连续画面，素材标识与哈希为示意值。

```json
{
  "assetId": "asset-demo",
  "contentHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "observation": {
    "mode": "inspect",
    "streamUid": "video-0",
    "sourceRange": {
      "start": { "num": "12", "den": "1" },
      "duration": { "num": "2", "den": "1" }
    },
    "maxFrames": 8
  }
}
```

- **概览**按输入播放时间将请求范围等分，每格取格内最靠近中心的实际帧起点，同距离时取较早的一帧，空格保留缺口标记。省略范围时使用本次运行允许查看的范围。默认最多取 8 帧，模型策略可设置更低上限。相邻样本之间可能发生完整动作。
- **逐帧追看**要求给出正时长的半开区间 `[start, start + duration)`，从区间内第一帧起连续返回最多 `maxFrames` 帧。选帧以实际帧起点为准，过短范围内没有帧起点时返回空帧集和原因。有余帧时返回 `nextCursor`。下一次使用相同素材、流与范围，将该值作为 `observation.cursor` 传入。游标由 daemon 签发并校验绑定。
- **结果**回显素材 ID、内容哈希、请求的 `sourceRange`、`streamUid`、`sourcePresentationIndexHash`，并返回取样方式和 `frames[]`。每帧含显示序号 `frame`、原始 `pts`、换算后的 `sourceTime` 和格号 `tile`。清单记录整张图的摘要 `previewSha256` 及视频流的 `timeBase`。概览明确标为抽样，逐帧模式以实际返回的帧和游标标明当前页覆盖范围。
- **时钟**使用原片输入播放时间，与裁剪使用的 `sourceRange` 对齐。有可信输入原点时，`sourceTime = pts × timeBase − inputStartTime`。可变帧率直接读取显示索引。无法建立可信映射时返回 `CAPABILITY_UNAVAILABLE` 并说明缺失项。若来自节目时间线，调用方应先把所选片段映射到相应素材范围。[仓库时间约定](06-interfaces.md)
- **取帧路径**按已选视频流的显示索引选帧，在同一次 FFmpeg 解码中选取这些帧，核对每帧的 PTS，再缩放并拼成 JPEG。格号从 1 开始，按行从左到右计数。时间和编号由同一份清单给出。[取帧与拼图实现](../services/daemon/src/video-observation.ts)

## 画面怎样交给调用方

在工作台选好视频素材和时间范围后，直接问「这两秒发生了什么？」或「你看不到画面吗？」即可。AVE 先调用 `get_contact_sheet`，把选区概览、各帧原片时间和问题放入首次模型请求。`/看画面` 也可以显式要求取帧。模型服务成功响应后，展开聊天中的「查看执行过程」，相应的「查询素材预览」一行会显示「已向模型发送 N 帧」。数字取自送达拼图所含的原片帧数。仅查询流信息时没有交付回执。若选区没有帧或授权不足，工作台会显示失败原因。只询问帧率、时长等信息时无需预先取帧。遇到需要核对动作细节的问题，模型仍可调用工具逐帧追看。

在工作台打开「登录与模型授权」，启用项目云模型许可并登记规划模型。展开该模型的「视频预览帧」并点击「允许发送预览帧」。ChatGPT 账号的接收地址固定为 `https://api.openai.com`。使用自定义云模型时，填写与 daemon 实际配置一致的 HTTPS 来源，例如 `https://model.example.com`。此处授权该地址接收画面，模型服务地址仍在后台配置。授权可在同一处撤销。实际连接到本机回环地址的本地规划模型可读取获准的素材范围。

daemon 在取帧前和交付时检查目的地与模型策略，并按当前请求的原片选区或冻结的节目选区限制读取范围。OpenAI 兼容的 Chat Completions 请求把文字清单放在工具响应中，把对应图片放在紧随其后的多模态消息中。ChatGPT Responses 请求把文字清单和图片作为同一次工具调用的输出发送。每次向模型发送预览前再次校验授权，成功获得响应后记录含素材、帧号、时间与摘要的交付回执。持久化事件只保留清单信息。接收模型须支持图像输入，具体模型的视觉理解效果需要单独验证。[授权与选区](../services/daemon/src/planner-observation.ts) · [Chat Completions 适配器](../services/planner-worker/src/provider.ts) · [Responses 适配器](../services/planner-worker/src/chatgpt-responses.ts)

## 开源实现与原型实验

**VIVID 的拼图布局已接入媒体 Worker。** AVE 沿用 VIVID 固定版本的 Pillow 布局，在多帧拼图上印出格号和原片时间，并在实现文件中保留上游 MIT 版权与许可。帧由 AVE 解码，daemon 校验每帧 PTS。清单中的 `labelsPrinted` 表示图上是否带标签。请求单帧会得到独立画面；缺少 Python/Pillow 或带标签的图片超过预算时，返回 FFmpeg 拼图，格号和精确时间仍可从清单读取。[AVE 移植实现](../services/media-worker/observation_sheet.py) · [VIVID 对应版本](https://github.com/yuwenhan07/VIVID/blob/d0dcc42a085ec2452fc3f40894fa0d5f0d5b601f/src/vivid/media.py#L142-L166)

**agentic-video 的拼图实验。** 早期实验调用它的 `compose_contact_sheet`，把已解码的帧和显示时间组成带编号的 JPEG。对照结果帮助确定了 AVE 的选帧与拼图接口：选帧使用原片显示索引，图上的时间供阅读，精确回看使用清单中的源帧身份。[拼图函数](https://github.com/tlq5l/agentic-video/blob/eef496af5a61d41698ad4a800cd213e906bf297a/src/media/contact_sheet.py#L30-L143) · [MIT 许可](https://github.com/tlq5l/agentic-video/blob/eef496af5a61d41698ad4a800cd213e906bf297a/LICENSE)

拼图格号从 1 开始，依次从左到右、从上到下。清单分别记录概览的采样区间及其对应的图片格号；空区间标明缺帧，整页无帧时只返回清单。这样即使中间有空区间，工具仍能准确解释模型说的「第 3 格」。

**图像交付参考 vidin 的 `analyze_video` 和 `zoom_clip`。** 它在概览时把格号说明和拼图一起返回，缩小区间后可以返回单帧图片。它的工具结果包含图像字节和媒体类型。agentic-video 默认的 MCP 响应则要求宿主读取本地文件。AVE 可沿用 vidin 的交互方式，由 daemon 提供获准的图像字节，由 Provider 适配器按目标接口组装图像输入。Planner 只调用已有的 `get_contact_sheet`，无需读取路径或启动 MCP 服务。[vidin 概览](https://github.com/teunlao/vidin/blob/bb5beac7b77241975eafb35da35986ba59181c0f/src/mcp/server.ts#L97-L113) · [vidin 区间追看和图像编码](https://github.com/teunlao/vidin/blob/bb5beac7b77241975eafb35da35986ba59181c0f/src/mcp/server.ts#L237-L253) · [agentic-video 默认响应](https://github.com/tlq5l/agentic-video/blob/eef496af5a61d41698ad4a800cd213e906bf297a/src/executor/mcp_server.py#L452-L472)

例如要找「拿起杯子」这一刻，概览调用给 Agent 一张拼图和一份逐格清单。Agent 看到第 3 格的杯子还在桌上、第 4 格已在手里，就用两格之间的原片时间再次调用 `inspect`。当杯底在缩略图中太小时，可以指定更小的区间并请求单帧。Agent 最终可引用格号及其对应的原片时间。这个过程可以交给任一具备图像输入和工具调用能力的模型。

**本机验证。** 用 3 秒、4 fps 的红绿蓝合成视频检查过上游代码。高层 `build_contact_sheet` 在请求 0.99 秒时抽到了 1.00 秒的绿帧，此时原片实际仍显示 0.75 秒开始的红帧。改用上游 `extract_frame_at` 取出正在显示的帧，把帧的实际播放时间传给 `compose_contact_sheet`，请求 0.99、1.99、2.12 秒分别得到标为 0.75、1.75、2.00 秒的红、绿、蓝三格，已解码 JPEG 核对颜色。此验证覆盖本地取图与拼图；AVE 的可变帧率精确回看和 Provider 图像输入仍按下表验收。[上游取帧实现](https://github.com/tlq5l/agentic-video/blob/eef496af5a61d41698ad4a800cd213e906bf297a/src/media/frames.py)

另用 4 秒、30 fps 的红转蓝合成片实际调用 vidin 本地 MCP。概览返回 WebP 图片；对转色点前后各半秒调用 `zoom_clip`（每秒 4 帧），解码收到的四张图片，依次为红、红、蓝、蓝。相同画面换成 10 fps 后，概览在片尾取图失败。AVE 的片尾验收应包含低帧率素材，并核对最后一格对应的有效帧。两项实验均在本地完成，无需模型或账号。

## 一句话查询

`get_analysis` 的拟议 `query` 包含 `kind`、`text`、`streamUid`、可选 `sourceRange` 和 `limit`（首版建议默认 3、最多 8）。查询只读。首版可定义并测试 `kind = source_text`，对已经绑定原素材时间的文字证据做字面匹配，按原片时间排序并返回原文及出处。截断时标记 `hasMore`。节目时间线上的字幕必须先具备有效的原片映射。视觉语义查询预留 `kind = visual`，在具有真实提供方之前返回 `unavailable`。

| 查询结果 | Agent 如何处理 |
| --- | --- |
| `ready` | 返回实际查询的范围和方式。每个候选含原片范围、证据类型和引用。多个时间点分别保留。若列表为空，只能说明在此范围的这些证据里没有命中。 |
| `not_indexed` | 支持这种查询，但该素材还没有对应证据。可以改用概览和追看。如果有正在运行的分析任务，可返回真实 jobId。 |
| `unavailable` | 当前环境没有这种能力，说明原因。视觉提供方缺席时不会用字幕命中代替画面命中。 |

例如字幕写着「我放下杯子」可以定位这句文字。是否真的放下，要看该区间的画面。要回答「第一次」，应按原片时间核对更早的候选与取样空隙；覆盖不足时，只能说「在已查看的范围内，最早见于……」。仅在用户要求剪辑时，另走既有计划、Revision 和审批流程。

## 首轮验收

在实际 AVE daemon、规划 Worker 和本地 Qwen3.5-0.8B 之间做过颜色对照。两段视频的颜色顺序相反，都选中原片第 1 秒起的 0.25 秒。输入同一句 `/看画面 当前选区的主色是什么？只回答颜色。`，两次都只发起一个模型请求，首个请求即携带 JPEG。独立解码收到的图像得到 RGB (0, 0, 255) 与 (254, 0, 0)，模型分别回答蓝色和红色。提问中没有素材标识或颜色提示。

另外验证了模型自行发起调用的路径。提问明确指定 `get_contact_sheet` 和选区参数后，同一模型两次自行发起原生工具调用并正确辨认颜色。普通提问时，这个小模型曾跳过取帧直接作答。需要确认已看图时，可在「查看执行过程」中核对交付回执。本机测试使用 llama.cpp 的 49,152 token 上下文，完整 17 个工具经该模型模板展开后首次请求约占 37,300 token。

| 输入 | 可直接核验的结果 |
| --- | --- |
| 带可读帧号的短片，含非零起点和可变帧率 | 对照 FFprobe 确认帧号、PTS、原片时间和缩略图一致。用真实预览回看能定位同一帧。 |
| 同一区间分页追看；一个短动作恰在两张概览图之间 | 追看分页无重帧、漏帧或越界；概览结果标明抽样，不能据此断言动作没有发生。 |
| 两条相同文字分别在不同时间出现；另有一条不存在的文字 | 两个命中分别可定位；已查询零命中、素材未索引、视觉提供方未配置可明确区分。 |
| 文本调用方、本地图像测试接收端、未授权的外部目的地 | 分别得到清单、与清单一一对应的图像、零外发。只有实际提交图像的请求可记录为已附图。 |
| 跨项目素材、哈希失效、越出冻结选区、重放到其他素材的游标 | daemon 在取帧前拒绝。重复读取同一合法请求得到相同源帧身份，项目编辑版本与审批状态保持一致。 |

概览、追看和图像交付以媒体解码和模型请求内容验收。已有文字证据查询、工作台点击回看及具体模型能否分辨「碰杯」与「拿杯」分别验收。
