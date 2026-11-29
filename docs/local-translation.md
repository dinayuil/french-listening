# 本地翻译调研

écoute 优先按完整的段落或对话轮次翻译。遇到超长独白时，优先利用句子、停顿和已有字幕的边界自动切分。单条字幕仍然过长时，可以在短语或词之间切分，这些译文段共享该条字幕的时间范围。每条法语字幕保留原时间戳。

## 模型选择

**这台 Windows PC 首选 Hy-MT2-7B 的 `Q4_K_M`，低资源设备可用 1.8B 的同级量化。** 两款官方 GGUF 都支持直接法译中，无需登录下载。模型权重采用 Apache 2.0，可商用和再分发，分发时保留许可和归属声明。Windows 推理使用 MIT 许可的 llama.cpp，模型可按需下载。 [7B 文件与许可](https://huggingface.co/tencent/Hy-MT2-7B-GGUF/tree/main) · [1.8B 文件与许可](https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/tree/main) · [llama.cpp 许可](https://github.com/ggml-org/llama.cpp/blob/b12846/LICENSE)

| 模型 | 官方文件 | 文件大小 | 运行验证 |
| --- | --- | --- | --- |
| Hy-MT2-7B | `Hy-MT2-7B-Q4_K_M.gguf` | 4.62 GB | Windows Vulkan，RTX 3060 上 33/33 层加载到 GPU |
| Hy-MT2-1.8B | `Hy-MT2-1.8B-Q4_K_M.gguf` | 1.13 GB | Windows i5-12400 CPU 与 RTX 3060 均跑通 |

上表是模型文件的十进制大小。本机使用 RTX 3060 12 GB、47.8 GiB 内存和官方 llama.cpp b12846 Windows Vulkan 构建。用发布方公布的 SHA-256 验证了两个模型和运行时下载。常规 Q4 权重已用这个主线构建运行。1.25 位和 2 位版本的 STQ 兼容性有待在 Windows x64 单独验证。 [7B 文件列表](https://huggingface.co/tencent/Hy-MT2-7B-GGUF/tree/main) · [1.8B 文件列表](https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/tree/main) · [运行时版本](https://github.com/ggml-org/llama.cpp/releases/tag/b12846) · [STQ 实现](https://github.com/ggml-org/llama.cpp/pull/22836)

腾讯报告的 FLORES-200 中文相关语言方向聚合中，Q4 的 7B 得分为 88.96，1.8B 为 82.22。报告这一列聚合了多种语言方向。模型卡提供背景信息提示，可把相邻的法语段落作为背景。 [量化评测](https://arxiv.org/html/2605.22064v2#S3.T5) · [提示词说明](https://github.com/Tencent-Hunyuan/Hy-MT2)

## 本机试译

- 两个模型用了同一组 6 条自写法语短样本。1.8B 把一条新闻的生效时点译成指定日期之前，也把「按时下班」译成「下班前赶到」。7B 在这两处译对，两个模型都保留了票数和 `1250万欧元`。7B 的 6 次 GPU 请求各耗时约 0.25–0.81 秒。
- 用 7B 复测同一句 `Il a pris un avocat.`。单独输入时译成「他请了律师」，放回买食材做沙拉的整段后译成「他买了一个牛油果」。另一个同时提到手机和笔记本电脑的段落，整段送入后仍误判了 `son portable` 所指的设备。
- 这组 4 个自写段落的 GPU 请求各耗时约 0.53–0.88 秒，测试上下文为 2,048 token，采样温度为 0。段落中有一处译成「1月1日之后」，保留了否定方向，但可能把原文「不早于1月1日」的日期边界推迟了一天。
- Windows 便携版 0.1.5 在同一台电脑上用 7B 翻译了一集 439 秒的 HugoDécrypte。转录产生 210 条法语字幕，翻译生成 19 段中文，含模型启动耗时约 54 秒。验证了译文段落覆盖字幕时间范围，逐段准确率待评估。

## 其他候选

- **Hy-MT3** 于 2026 年 11 月 24 日开源。11 月 29 日的本机选型只试译了 Hy-MT2，遗漏了 Hy-MT3。同为 `Q4_K_M`，MT3 的 7B 为 5.15 GB，1.8B 为 1.35 GB，MT2 对应为 4.62 GB 和 1.13 GB。官方报告的多语种真实场景评测中，MT3 7B 整体得分高于 MT2 7B。法语播客译为简体中文的效果需用相同播客段落实测。 [发布记录](https://github.com/Tencent-Hunyuan/Hy-MT3#news) · [MT3 7B 文件](https://huggingface.co/tencent/Hy-MT3-7B-GGUF/tree/main) · [MT3 1.8B 文件](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/tree/main) · [官方评测表](https://arxiv.org/html/2611.27673v2#S3.T3)
- MT3 的 7B 和 1.8B GGUF 都使用 `hunyuan-dense`，项目内置的 llama.cpp b12846 已识别该架构。验收需在 Windows 便携版确认官方权重能加载、聊天模板和输出正确，并用同一集播客比较专名、数字、漏译、跨段重复、耗时和显存。 [llama.cpp 架构定义](https://github.com/ggml-org/llama.cpp/blob/b12846/src/llama-arch.cpp) · [官方推理说明](https://github.com/Tencent-Hunyuan/Hy-MT3#inference-and-deployment)
- **M2M100-418M** 支持直接法译中，MIT 许可。CTranslate2 支持在 CPU 上做 INT8 推理，可作为低配对照。 [模型卡](https://huggingface.co/facebook/m2m100_418M) · [CTranslate2 支持列表](https://opennmt.net/CTranslate2/guides/transformers.html) · [量化说明](https://opennmt.net/CTranslate2/quantization.html)
- **MADLAD-400-3B** 采用 Apache 2.0，Google 发布的 `model-q4k.gguf` 文件约 1.65 GB，模型卡给出了 Candle 的 T5 运行示例。可用作不同架构的对照。 [模型卡与文件列表](https://huggingface.co/google/madlad400-3b-mt)
- **TranslateGemma 4B** 的官方报告将法语和中文分别列在以英语为中心的训练语言中。第 12 页表 7 列出的直连训练方向没有法译中。Google 官方权重需要接受 Gemma 条款，分发权重时需要附条款、使用限制和指定声明。 [官方模型卡](https://huggingface.co/google/translategemma-4b-it) · [训练语言表](https://arxiv.org/pdf/2601.09012#page=12) · [Gemma 条款](https://ai.google.dev/gemma/terms)
- **NLLB-200 600M** 的权重采用 CC BY-NC 4.0，适合非商业测试。 [模型卡](https://huggingface.co/facebook/nllb-200-distilled-600M)

## 播客验收

从新闻、访谈和口语节目各选一段，给 7B 和 1.8B 同样的法语原文和段落边界。比对漏译、数字、日期、否定、专名和代词，记录每段耗时与显存。段落的首尾时间应覆盖对应的法语字幕，点击中文整段时可跳到段首。单段译文失败时重新翻译这一整段。
