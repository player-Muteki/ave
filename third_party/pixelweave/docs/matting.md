# 前景分离、模型与验证

一根胡须只遮住一个像素的一部分。原片中剩下的光来自旧墙。直接把透明度乘到原片上，换背景时会把一部分旧墙带过去。Pixelweave 在**线性光**中保存前景的贡献 `αF`，随后再与新背景合成。

## 从两个可运行的例子开始

在源码根目录用 Python 3.10 以上执行。默认路径只依赖 Python 标准库和编译好的 Pixelweave。输出目录必须是新目录。

```sh
python3 tools/portraits.py build/pixelweave build/portraits
build/pixelweave apply build/portraits/teal-pinned.json build/teal-again
build/pixelweave verify build/portraits/paws-pinned.json build/paws-again
```

打开 `build/portraits/proof.html` 查看暹罗猫、拉布拉多及局部对照。`teal.png` 和 `autumn.png` 是改完背景的原尺寸图，另附两张 `*-cutout.png` 透明前景。第三条命令核对随包的 `autumn.png`。在源码目录运行 `python3 tests/portraits.py build/portraits` 可用 NumPy 和 ImageMagick 独立解码复核保护区、透明度和修改数量。已有样片包时将命令中的 `build/portraits` 换成解压目录就能重放，无需模型或网络。

### 在原图中改背景

```json
{
  "schema": "pixelweave/0.1",
  "frames": [{"source": "cat.png"}],
  "region": [195, 0, 1059, 953],
  "lockAlpha": true,
  "holdout": {"trimap": "cat-trimap.svg"},
  "operations": [
    {"op": "grade", "mask": "cat-wall.svg", "feather": 2, "gain": [0.095,0.53,1.32], "ev": -0.42}
  ],
  "view": {"crop": [380,214,524,235], "zoom": 2, "showGate": true}
}
```

顶层 `holdout` 在开始时分离一次前景，从原图中扣除这部分光。所有操作依次作用于可见背景，最后加回同一份前景。即使叠多次曝光和图层也只计算一次毛发覆盖率。明确禁止修改的眼睛等部位继续使用顶层 `protect`。需要局部遮挡时，分成多次提交独立验收的操作，每次固定原始授权范围和资产哈希。

### 从已有照片取出前景

```json
{
  "schema": "pixelweave/0.1",
  "frames": [{"source": "new-background.png"}],
  "operations": [{
    "op": "over", "layer": "photo.png",
    "extract": {"alpha": "matte.npy", "background": "clean-plate.png"},
    "at": [80.75, 42.25], "scale": 0.8
  }]
}
```

`extract` 用于 over 或 replace。透明度、三值蒙版、先验和干净底片都在图层自身坐标里，尺寸须与照片相同。先抠图后变换。操作的 mask、深度和光照在输出坐标里。透明底画布与等尺寸前景相叠可导出 RGBA16。已有正确的透明前景时，直接 over 即可。

## 输入约定与失效模式

- `holdout` 与 `extract` 都要求不透明照片。`background` 是可选的、配准且同曝光的无人底片。已知底片时逐通道求 `αF = I − (1 − α)B`，保留预乘值以免细发处除以极小的 α。可行范围外的分量会被限制。报告的 `plateConflicts` 仅统计半透明像素，最大越界超过 0.1 或冲突比例超过 1% 时进入 review。计数容差为 0.00005，任一输入为 8 位时为 0.01。错误配准也可能给出范围内的数值，仍需检查边缘。
- 无底片时，通过多尺度局部回归联合估算前景和背景，保留覆盖率与颜色的交叉矩以及覆盖率二阶矩。上采样后补偿重建残差，使两种颜色在可行范围内。颜色相近、强反射、染色玻璃和折射仍可能歧义。参见 [Germer 等的多层前景估计](https://arxiv.org/abs/2006.14970)。
- `alpha` 和 `trimap` 必须二选一。alpha 是成品覆盖率。trimap 的覆盖率 ≤ 0.001 为确定背景，≥ 0.999 为确定前景，其他像素待求解。有未知区域时需同时提供两类确定标签。黑白语义分割没有待求区域，可先给轮廓留出灰带。粗标签误伤草叶时应把这片区域改为灰色再推理。
- 三值求解使用 [Levin 等的闭式抠图](https://doi.org/10.1109/TPAMI.2007.1177) 局部模型，补充空间和颜色近邻，稀疏系统只保留未知像素。超过 225000 个未知量时递归缩小并在原图上用局部仿射模型恢复细节。`solver.reductions` 和 `systemSize` 标明实际求解规模。残差以重新计算的方程为准，迭代上限 1400。未收敛进入 review。残差很小仍可能抠错对象。
- 可在 trimap 旁加入 `"prior":"model.npy","priorWeight":1`，用外部预测替代近邻正则项，权重范围 0.001 到 1000。已知标签始终优先。如果模型已经给出质量很好的软透明度，优先直接传 alpha，二次求解可能抹平细节。
- 验收时保留原始 holdout。alpha 量化后完全不透明的像素、trimap 中的确定前景，以及显式保护区和许可范围外的像素均按解码后的 RGBA16 **逐通道硬校验**。半透明位置本来就会透出新背景。独立 verify 不会推断这部分前景颜色是否正确，应查看放大差异图或比对可信参考。verify 不重新推理，也不能替代 apply 的求解器和底片告警。
- 数据图接受 PNG、SVG 及 [NPY](https://numpy.org/doc/stable/reference/generated/numpy.lib.format.html) 0.1.0、0.2.0、3.0。NPY 限 C 连续 H×W 或 H×W×1/3/4，支持 bool、无符号 8/16 位整数、浮点 16/32/64 位。整数按满量程归一，浮点须有限且在 [0,1] 中。读入后量化为 16 位，任意正样本最小保留一码。拒绝对象、结构化类型、隐式变形、尾随数据及超过 4096 字节的头。单文件上限 256 MiB。默认使用灰度乘透明度，RGBA 可用 `{"file":"m.npy","channel":"alpha"}`。多帧时可按顺序传每帧一个文件名。颜色图层继续使用 PNG 或 SVG。

## 可选的离线模型

已测试 Python 3.12、PyTorch 2.9.1、torchvision 0.24.1、Transformers 4.57.6、NumPy 2.3.5 和 Pillow 13。适配器绑定 [ViTMatte Base 的指定版本](https://huggingface.co/hustvl/vitmatte-base-composition-1k/tree/bf486d01a7d9e3dbcc8400f7942835caf0eaf76e)。将该版本原始 `config.json` 和 `pytorch_model.bin` 放在独立目录。脚本核对两者 SHA-256 后在本地以 weights_only 模式加载。参考测试还需要同版本 `preprocessor_config.json`。源码与样片包均不附模型。以下命令在已准备的独立 Python 环境中执行。

```sh
python tools/portraits.py build/pixelweave build/model-portraits --weights /path/to/weights --device cuda
python tools/vitmatte.py /path/to/weights build/maps examples/cat.png build/portraits/cat-labels.png --device cuda --passes 4
python tests/vitmatte.py /path/to/weights examples/cat.png build/portraits/cat-labels.png cuda
```

推理使用同尺寸的 8 位 sRGB 代理图和不透明灰阶标签，原始高位深图用于最后合成。标签 0 与 255 固定，其他值视作未知。可一次传多个图像和标签对，按序写出 `0.npy` 等浮点数组及带输入、权重和输出哈希的报告。默认 CPU 单次推理。四次推理合并水平与垂直翻转，适合更精细的单帧。视频各帧独立推理可能抖动。

注意力按查询分块并保留全部键值，局部解码默认使用 896 像素块和 64 像素重叠上下文。设 `--decoder-tile 0` 可对照整幅解码。CUDA 关闭 TF32 以减小不同块形状引起的数值差异。在 RTX 5060 Laptop 上，2080×2600 的 GT03 第一张标签单次推理，整幅与分块的透明度数组相同，PyTorch 峰值分配从 5.73 GB 降到 2.50 GB。3694×2457 的 GT25 第二张标签分块为 3.78 GB。显存需求仍随尺寸增加，全局注意力计算量随图像面积近似平方增长。跨硬件和库版本不能保证位级一致。

## 回归测量

下列数据来自 [Alpha Matting 公共训练集](https://static.alphamatting.com/datasets.html)，按站点条件仅供非商业个人实验。数据集论文为 [Rhemann 等，CVPR 2009](https://doi.org/10.1109/CVPR.2009.5206503)。参数选择使用过这批训练图，结果只作本地回归参考，无隐藏测试集成绩。仓库只含测量数字。

同一批 27 幅图、每图两张标签。每组只在未知区测量，最终 54 组等权。梯度列是中心差分向量误差。PyMatting 1.1.16 使用默认 estimate_alpha_cf。原生路径从最终 16 位 PNG 读回，模型路径读取未量化的浮点预测。[逐例数据](matting-0.1.5.csv)保留了原生方案优于模型的 GT23 第一组等反例。

| 路径 | 分辨率 | α 平均绝对误差 | 均方误差 | 梯度误差 |
|---|---|---:|---:|---:|
| PyMatting CF | 低 | 0.062455 | 0.022996 | 0.029088 |
| Pixelweave C++ | 低 | 0.056833 | 0.018237 | 0.027830 |
| ViTMatte 四次 | 低 | 0.025482 | 0.003628 | 0.019115 |
| Pixelweave C++ | 高 | 0.061907 | 0.020039 | 0.015875 |

两档原生求解均为 54/54 收敛，最大未知区为 3681622 像素。高低分辨率的像素梯度尺度不同，应分别比较。

**单独评价前景去底色**时固定真实透明度，使用 27 幅高分辨率 16 位 TIFF，按线性 RGB 解释。只在 11468299 个半透明像素上计算预乘前景 RGB 绝对误差，先按图平均，再对 27 图等权。直接拿照片乘 α 为 0.012742，PyMatting estimate_foreground_ml 为 0.005300，内置估计为 0.004654。该实验隔离了透明度预测误差。[逐图结果](foreground-0.1.5.csv)可用于定位退步。

将网站的原始训练压缩包置于同一路径，保留文件名。透明度评测需要输入、标签和真值三份压缩包，前景测量需要 `input_with_gt_fgd.zip` 与 `gt_training_highres.zip`。评测额外依赖 NumPy、Pillow、ImageMagick，前景测量需要 tifffile，比较基线需要 PyMatting。每条命令输出逐例 JSON Lines。

```sh
python tools/matting_bench.py /path/to/data --engine cf
python tools/matting_bench.py /path/to/data
python tools/matting_bench.py /path/to/data --highres
python tools/matting_bench.py /path/to/data --engine vitmatte --weights /path/to/weights --device cuda --passes 4
cmake --build build --target foreground_bench
python tools/foreground_bench.py /path/to/data --ml
```
