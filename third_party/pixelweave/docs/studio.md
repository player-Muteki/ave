# Pixelweave 0.1.6 · 观察、合成与验收

一次调用处理一张图或一段等尺寸画面。Agent 保存原始素材、用户授权的编辑范围和验收规则。模型只提供候选图层和辅助图。让独立验收请求始终使用原来的规则，避免候选自行扩大权限。

同一份请求可通过 CLI 单次调用或[常驻 JSON-RPC 会话](protocol.md)提交。请求、报告和消息格式由[离线清单](../schema/manifest-v0.1.json)固定。

## 最小可运行示例

从仓库根目录运行。Linux 上除 README 所列依赖外，也可以用 `python3 -m pip install --target build/vendor nlohmann_json==3.12.0` 单独提供 JSON 头文件。其他路径在配置 CMake 时指定 `-DPW_JSON_INCLUDE=/path/to/include`。

```sh
work=$(mktemp -d)
cp examples/dog.png "$work/"
echo '{"schema":"pixelweave/0.1","frames":[{"source":"dog.png"}],"view":{"crop":[504,86,120,116],"zoom":6,"grid":10}}' > "$work/look.json"
echo '{"schema":"pixelweave/0.1","frames":[{"source":"dog.png"}],"lockAlpha":true,"region":[572,0,128,128],"operations":[{"op":"grade","ev":-0.8,"feather":10}]}' > "$work/edit.json"
echo '{"schema":"pixelweave/0.1","frames":[{"source":"dog.png","candidate":"result.png"}],"lockAlpha":true,"region":[572,0,128,128],"view":{"crop":[540,0,192,174],"zoom":3,"showGate":true}}' > "$work/check.json"
build/pixelweave observe "$work/look.json" "$work/eye"
build/pixelweave apply "$work/edit.json" "$work/render"
cp "$work/render/0.png" "$work/result.png"
build/pixelweave verify "$work/check.json" "$work/audit"
python3 tools/proof.py "$work/proof.html" --report 原图 "$work/eye" --report 验收 "$work/audit"
echo "$work"
```

请求遵循 [JSON Schema 2020-12](../schema/studio-v0.1.json)。入口选 `#/$defs/observe`、`#/$defs/apply` 或 `#/$defs/verify`。引擎额外核对帧数、时间顺序、尺寸及文件内容。输出目录必须不存在，父目录必须存在。每次使用新的目录。工作区应由调用方独占，限制磁盘、内存与运行时间。只接受请求旁的普通素材文件名或受限的内联 SVG，避免符号链接及网络引用。

| 命令 | 输入 | 结果 |
|---|---|---|
| observe | source，可带 candidate | 默认预览，可按坐标读 16 位样本 |
| apply | source 与有序 operations | 从 0 编号的 RGBA16 PNG，写后回读，硬约束失败则整批撤销 |
| verify | 每帧 source 与 candidate | 全图逐通道核对，违规时保留报告供定位 |

成功发布目录后 stdout 给出单行 JSON。核对 `reportSha256` 后读 `report.json`。退出码 0 可能对应 observed、candidate、passed 或 **review**。遇到 review 应查看告警并返工或人工复核。3 表示硬约束失败，2 表示输入无效，1 表示执行错误。禁止仅靠退出码放行。若提供 `replaySha256`，先核对 `replay.json`，再将其复制回素材目录，用原命令重跑到新目录。非空 pins 必须覆盖全部实际输入的 SHA-256。哈希用于一致性检查，信任根由调用方保存。跨库版本和压缩器的文件字节可能不同。

## 图层与权限

- 像素坐标从左上角零起算。矩形为 [x,y,宽,高]，右下界排除。顶层 region 与 mask 取交集，protect 优先排除。非零覆盖就生效，包括抗锯齿边缘。lockAlpha 默认关闭，建议保留原透明度时显式开启。无约束时整张画布可改。
- 操作内的 mask 表示连续权重。默认取灰度乘透明度，透明抠图建议指定 `{"file":"matte.png","channel":"alpha"}`。操作权重、光照和深度图按目标画布对齐。feather 是高斯标准差，单位像素，同时在区域边界向内衰减。refine 用原图颜色辅助细化。毛发应提供软透明度，二值语义分割无法恢复全部细丝。
- 顶层 holdout 可把主体保留在整组操作之前，适用于改背景。over 或 replace 内的 extract 在图层自身坐标中分离前景。两者均可用 alpha、trimap 和可选的背景底片。模型数据支持 NPY。详见[前景分离](matting.md)。
- over 做预乘透明合成，replace 按权重替换。layer 支持 PNG、SVG 或逐帧数组。at 是图层原点的位置，scale 等比缩放，rotate 以度计。matchContext 只标注双方都未修改的同位置背景，用于估算线性 RGB 增益与偏移。先做好几何配准，避开新增物体和阴影。
- grade 支持 ev、gain 与绕线性 0.18 的 contrast。relight 接收 map 或 normals 与 direction，法线 RGB 映射到 [-1,1]。occlusion.depth 使用近小远大的归一化深度，plane 与 softness 控制遮挡过渡。shadow 按 mask 和 opacity 向线性 color 混合，保持透明度。接触阴影和投影可分开两次处理。阴影形状、法线和深度来自外部。
- 8 位样本乘 257 提升到 16 位。未标记 PNG 按 sRGB 解读，线性 sRGB 使用 gAMA 100000。颜色图拒绝 ICC、cICP 和动画 PNG，先在上游做色彩转换。64×64 工作块使用 Float32 线性预乘 RGBA，输出沿用底图传递函数。SVG 通过现有受限渲染器进入 8 位栅格。需要高精度遮罩时用 16 位 PNG。允许区外保留解码后的原始样本，包括全透明 RGB。文件元数据不在保证范围内。
- 输入、成片仍需整帧解码。单图至多 16777216 像素、单边至多 32767。长序列分批时在两侧各留一帧给时序检测，并保留原始 PTS 与完整关键帧曲线。

## 透视投影与边缘定位

`over` 和 `replace` 可将整个图层投影到目标画布。`quad` 的四点按源图左上、右上、右下、左下的对应顺序填写。坐标表示像素边界，完整原图的四角为 `[0,0]`、`[宽,0]`、`[宽,高]`、`[0,高]`。可使用小数或画布外坐标。例子将照片置于一块倾斜的浅色纸面，保留底图的光照。

```json
{
  "schema":"pixelweave/0.1",
  "frames":[{"source":"frames.png"}],
  "mask":"gate.svg",
  "lockAlpha":true,
  "holdout":{"alpha":"sprig.npy"},
  "operations":[{
    "op":"over","layer":"teal.png",
    "quad":[[215.7042,246.4002],[639.6197,237.865],[682.2958,650.4002],[258.3803,688.3345]],
    "surface":{"black":[0.013,0.014,0.016],"glare":"reflection.png"}
  }],
  "view":{"sample":[434,318],"maxSide":1400,"showGate":true}
}
```

- 可以翻转整幅画面，四边形必须保持凸形且不退化。整条动画曲线均不能混用 `quad` 与 `at`、`scale`、`rotate`。可在操作上指定默认四角，也可给每个关键帧单独指定。按 PTS 对四个对应点分别线性插值，连两帧之间的翻折也会被拒绝。
- 默认 `sampling:"auto"` 对缩小与四角投影积分源像素在目标像素中的实际覆盖面积，单位比例及放大的普通仿射变换使用双线性插值。`sampling:"area"` 强制面积积分。颜色始终按预乘线性光合成。`replace` 在变换图层之外也能清空许可区内的像素，局部贴入可用 `over`。
- `surface` 仅用于 `over`，适合已有浅色纸面和反光的底图。`black` 给出油墨最低线性反射率 RGB，各通道 0 到 1，默认全零。`glare` 是与目标等大的反光估计，使用该层的预乘线性 RGB。对于不透明纸面及图层，先从纸面颜色中减掉反光，用剩余漫反射调制图层，再保留原反光。白色保持原纸面。反光估计需由调用者提供。
- `view.locate` 可传 1 至 8 组 `{"quad":[[201,231],[651,224],[697,660],[245,700]],"radius":7}`。搜索基于原始画布，半径为 2 至 64 像素，默认 8。读取 `frames[i].locations[j]` 中的 `guide`、`found` 及四条边的 `samples`、`inliers` 和 `rms`。只有 `found=true` 时才有拟合后的 `quad`。低对比度、遮挡和相邻强边会影响定位，请先检查预览。定位不会修改授权范围。

## 观察和序列

apply 与 verify 指定 view 才输出预览。crop、zoom、grid、diffGain 控制画面，sample 取原画布坐标。showGate 以青色标许可区，红色标显式保护区。indices 只限制预览，验收仍覆盖所有帧。指定 byteBudget 时每帧预览 PNG 合计不超过预算，每张至多 1 MiB，必要时一起缩小。预算不含 JSON 和 Base64。批处理建议先只读报告，再按 worstBlock 放大局部。

校样页可拖动分界线、切换差异和选区、跳转到报告提供的 `audit.boundary.worstPixel`。移动指针或用方向键检查同一位置的两张局部预览，Shift 加方向键移动 10 像素。放大镜使用预览数据，精确的 16 位数值只对应 `view.sample` 指定的原图坐标。定位报告可以开关引导和拟合线。

多帧必须给 timeBase 和严格递增的整数 pts。秒数等于 pts × 分子 / 分母。例子中每帧相隔 1001/24000 秒。

```json
{
  "schema":"pixelweave/0.1", "timeBase":[1,24000],
  "frames":[{"source":"dog.png","pts":0},{"source":"dog.png","pts":1001},{"source":"dog.png","pts":2002}],
  "operations":[{"op":"grade","keys":[{"pts":0,"ev":0},{"pts":2002,"ev":-0.5}]}],
  "view":{"indices":[1],"byteBudget":524288}
}
```

关键帧按 PTS 线性插值。切镜首帧写 `"cut":true`，阻断跨镜检测。边界指标看许可区内外相邻像素新增的反差，默认峰值超过 0.15 提醒。内部蒙版接缝可能漏检。时序检测以三帧为窗口，原片 16×16 分块在 ±6 像素内找对应位置，检查候选相对原片的残差是否突然反转，默认阈值 0.035。镜头首尾无完整窗口。快速运动、遮挡和有意的闪光需要人工判断。没有告警不能证明视觉上没有瑕疵。

## 0.1.6 相框样片包

解压独立样片包后打开 `proof.html`，查看相框合成、透视定位、枝叶遮挡和猫眼细节。运行 `pixelweave apply replay.json rerender` 重新渲染，运行 `pixelweave verify verify.json audit-again` 验收随包的 `finished.png`。验收重渲染图时使用原规则，在独立副本里更新候选文件名和对应摘要。独立复核可在源码目录执行 `python3 tests/frames.py /path/to/kit`，需要 NumPy、ImageMagick 与 Inkscape。

## 0.1.4 拉布拉多样片包

在独立样片包解压目录中，使用已安装的 pixelweave 执行以下命令。model-reference.png 是内置图像生成工具的参考图，prompt.txt 是原始指令，model.png 是模型返回值。复现使用已保存的返回值。plate.png 在原照片上方扩展 420 行。final.json 只取帽子区域，眼睛单独锁定。sequence.json 是静帧上注入一次曝光突变的受控实验。

```sh
pixelweave apply replay.json rerender
pixelweave verify verify.json audit-again
pixelweave verify sequence.json review-again
```

第二条验收随包的 finished.png。验收新渲染时将新成片复制到请求旁的新文件名，并在 verify.json 副本中改 candidate。第三条预期 review，仅第 4 帧触发。可在源码根目录运行 `python3 tests/portrait.py /path/to/kit`，使用 NumPy、ImageMagick 7 与 Inkscape 独立复核。性能测试运行 `python3 tools/studio_bench.py build/pixelweave`，包含启动、编解码、回读和发布。
