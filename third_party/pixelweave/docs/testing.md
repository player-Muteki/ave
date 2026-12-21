# 验证与复现

## 快速回归

在仓库根目录执行。常规构建步骤见 [README](../README.md)。

```sh
ctest --test-dir build --output-on-failure
cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug \
  -DPW_SANITIZE=ON -DPW_DEFLATE=OFF
cmake --build build-asan --parallel 4
UBSAN_OPTIONS=halt_on_error=1 ctest --test-dir build-asan --output-on-failure
```

- [unit.cpp](../tests/unit.cpp) 使用固定种子，在所有六种布局上单独回渲。包含随机颜色、各种透明度、跨路径长度边界的条纹、细长图、单像素、径向与线性渐变、轮廓孔洞和对角连接。还对多档容差的噪声输入检查逐像素上界。
- [cli.py](../tests/cli.py) 只依赖 Python 标准库。它生成灰度、索引、RGBA 和损坏的 PNG，检查参数约束、SVG 元素白名单、gzip 解析、中文文件名、文件冲突、并发发布和失败后的原文件完整性。
- [ci.yml](../.github/workflows/ci.yml) 配置 Linux GCC Release、Clang Debug、macOS GCC 和 Windows MSYS2 UCRT64 构建。Linux Debug 使用 zlib、ASan 和 UBSan。工作流要在 GitHub Actions 上运行后才有原生结果。
- [publish.cpp](../tests/publish.cpp) 检查 12 个并发目录发布者、拒绝覆盖和失败回滚。默认 POSIX 构建额外编译可移植分支。可用 `-DPW_PORTABLE_PUBLISH=ON` 让整个程序和测试走 POSIX 预留目录方案。
- [warp.py](../tests/warp.py) 独立前向投影每个源像素，与引擎输出逐通道比较，并检查单线程极端缩小、关键帧翻折、边缘和镜像。[性能数据](performance-0.1.6.md)给出了复测命令。
- [rpc.py](../tests/rpc.py) 通过真实管道覆盖超长行、通知、批处理、EOF、角色隔离、同时间戳文件更新、缓存淘汰和错误恢复。[contract.py](../tests/contract.py) 对照冻结清单、成功报告、错误响应和 CLI。缺少 JSON Schema 依赖时普通 CTest 仍执行摘要和引擎检查。严格复测请在独立 Python 环境执行以下命令。

```sh
python3 -m pip install 'jsonschema>=4.18,<5'
python3 tests/contract.py build/pixelweave --strict
python3 tests/diagnostics.py build/pixelweave --strict
python3 tests/worker.py build/pixelweave --strict
python3 examples/session.py build/pixelweave build/session-test
```

0.1.8 的 CTest 包含 [18 个负例](../tests/failures.py)、工作器并发读取、跨度索引与历史回归、[独立目录安装和篡改检测](../tests/installed.py)。交叉编译时跳过安装用例，需在目标平台另验。开发包自检见[离线指南](offline.md)，浏览器与性能复测见[0.1.8 验证记录](validation-0.1.8.md)。

## 独立回渲与离线校样

需要 Inkscape、Python 3、NumPy 和 Pillow。使用空的输出目录，脚本默认不覆盖已有文件。测试时不要使用会移除断言的 Python 优化选项。

```sh
mkdir -p out/photos
python3 tests/graphics.py build/pixelweave
python3 tests/photos.py build/pixelweave out/photos --previews out/previews > out/photos/metrics.csv
python3 tools/report.py out/photos out/previews out/compare.html
python3 tests/photos.py build/pixelweave out/photos --reuse > out/remeasured.csv
```

[graphics.py](../tests/graphics.py) 生成细线与嵌套孔洞、256 级透明度、半透明圆环、非方形斜向渐变及全透明画布。每幅图分别执行 exact、gradient、gradient --fast 和 trace，检查 SVGZ 图元、回渲尺寸、透明度和预乘通道误差。快速渐变测试可避免精确候选体积更小时漏测蒙版。

[report.py](../tools/report.py) 核对普通 SVG 的回渲尺寸、峰值误差和两种文件大小，生成离线 HTML。浏览器展示已测量的 PNG，精确模式验证一致后复用原图。页面里的差值对应普通 SVG。SVGZ 独立验证，结果见 CSV。可用左右方向键调整分界线。

[photos.py](../tests/photos.py) 对每张照片生成三种模式的 SVG 和 SVGZ。SVGZ 通过标准 gzip 解压后交给 Inkscape。独立导出 PNG 后检查尺寸、覆盖率和最大通道差。精确模式必须逐像素一致。默认渐变模式最大误差不高于 8，亮度 SSIM 大于 0.90。描摹模式的亮度 SSIM 需大于 0.65。这些阈值仅用于已知样本的回归检测。

脚本还检查暹罗猫眼睛和拉布拉多舌头的固定区域，防止小面积的关键颜色消失。采样坐标只存在于测试中。转换器没有图像名称、物种或坐标特例。

### 指标

- PSNR 使用 RGB 三个通道的均方误差和峰值 255。无差异时记为无穷大。
- 亮度 SSIM 使用 `0.299R + 0.587G + 0.114B`，以 11 × 11 的高斯窗口和 0.1.5 的标准差计算，忽略不完整的边界窗口。常量为 (0.01 × 255)² 和 (0.03 × 255)²。参考 [Wang 等人的原始论文](https://ece.uwaterloo.ca/~z70wang/publications/ssim.pdf)。这里使用单尺度、原始分辨率，不做预先降采样。
- 指标基于当前渲染器。字体或桌面组件的 GTK 警告可能写入标准错误，脚本对渲染进程退出码和实际像素同时检查。

### 本地结果

见 [metrics.csv](metrics.csv)。本机使用 GCC 15.2、libpng 1.6.57、librsvg 2.61.3、Cairo 1.18.4、libdeflate 1.23、Inkscape 1.4.3。Release 和启用检查的 Debug 均通过 CTest。安装版和构建目录的 12 份输出逐字节一致。不同版本的渲染器、数学库和压缩器可能改变结果。

### v0.1.2 复查

与 [v0.1.1](metrics-v0.1.1.csv) 对比，猫、狗的普通 SVG 在 gradient 下分别缩小 11.0% 和 12.9%，在 trace 下分别缩小 51.2% 和 49.3%。这四组结果的亮度 SSIM 均提高。两张照片的 exact 输出与上一版逐字节相同，包含压缩版。

合成的 192 × 192 四色图包含相邻近似色、单像素线和嵌套孔洞。上一版默认描摹改变了 20,131 个像素，新版直接提取轮廓，变化像素数为零。普通 SVG 从 390 字节降至 381 字节。此例仅验证低色数路径。

### 早期调色板实验

颜色优化前，拉布拉多描摹图舌头区域的平均 RGB 约为 (153, 137, 122)，原图为 (162, 116, 133)。加入色度加权与最远点种子后，平均值变为 (162, 116, 131)。与此同时，全图亮度 SSIM 从 0.7848 降至 0.7763，暹罗猫由 0.7925 降至 0.7855。保留这次修改的原因是局部颜色改善、轮廓文件更小，且全图指标仍满足本项目的描摹回归要求。这两张照片不足以代表所有输入分布。

### v0.1.1 复查

在同一台机器上，以默认 exact 模式将各样例分别导出到新的文件名。下表为 Release 命令从启动到退出的一次实测，含解码、候选搜索、回渲、写入和同步。版本间部分任务的运行时间有重叠，机器负载与可用核心数会影响数据。结果只供本机参考。

| 样例 | 输出 | v0.1.0 秒 | v0.1.1 秒 |
|---|---|---:|---:|
| 暹罗猫 | SVG | 5.43 | 2.57 |
| 暹罗猫 | SVGZ | 23.07 | 10.49 |
| 拉布拉多 | SVG | 15.83 | 5.98 |
| 拉布拉多 | SVGZ | 35.04 | 15.06 |

新版本的两张照片、三种模式、两种格式共 12 个输出与旧版对应文件的 SHA-256 全部相同，独立回渲数据与仓库的 metrics.csv 相同。新增回归用例覆盖单像素细线、串行和并发压缩一致性、长文件名、命名管道及符号链接。65 × 1 的黑白样例在旧版描摹模式下丢失了 25 个黑色像素，新版该样例误差为零。描摹模式对任意输入仍然有损。
