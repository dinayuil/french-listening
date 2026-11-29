# 本地转录调研：OpenWhispr 与 Vibe

面向 écoute 首版：Node 22 Web 应用、Windows PC（12 GB RTX 3060）、RSS 音频直链、YouTube 官方嵌入、VTT/SRT/TXT 导入，PC 与手机共用同一页面。结论基于源码、官方文档与本机实测。

## 结论

- **用 Vibe 的独立 `vibe-server` v0.6.17 做本机转录引擎，Node 负责下载、排队、存储和同源 API。** 它能直接产出带时间戳的 SRT/VTT/JSON，且不需要 GUI 或账号。 <https://github.com/thewh1teagle/vibe/releases/tag/server-v0.6.17>
- **OpenWhispr 不适合字幕。** CLI 0.3.0、本地桥接、云端 beta 都只返回文本，没有分段/时间戳；它的 `format=vtt` 只格式化“已经存在分段”的记录，不是文件转录路径。 <https://docs.openwhispr.com/cli/commands>
- 手机只是客户端；真正的推理在这台 PC 上。PC 关机时，由它托管的页面本身就无法访问，也不存在“先排队、开机再跑”的队列。
- 如果只是偶尔人工转写，Vibe 桌面版的 Auto-export 也能把 SRT/VTT 自动落盘；但网页上的“生成字幕”按钮仍应走独立引擎，避免依赖 GUI。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/desktop/src/lib/auto-export.ts>

## 本机实测

- Vibe `vibe-server v0.6.17` + 多语 `ggml-base-q5_1` + FFmpeg，转写 `public/demo-fr.mp3`（52.6 秒），未播放音频、未开 GUI；`transcribe MODEL MP3 --language fr --word-timestamps` 退出码 0，得到 106 个带时间词。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/server/crates/vibe-server/src/cli.rs>
- HTTP `POST /v1/audio/transcriptions`，multipart `file` + `language=fr` + `response_format=vtt`，返回 200、`WEBVTT`、10 条时间轴字幕；同一接口单独请求 `response_format=srt` 也返回 200，得到 10 条编号字幕；`verbose_json` 返回 10 个 `{start,end,text}` 分段。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/server/crates/vibe-server/src/server/transcription.rs>
- 生成的 `demo-generated.vtt` 已放进当前 écoute：无头、静音 Chromium（Windows Edge 桌面）与 WebKit（iPhone 14 模拟）都渲染出 10 条；点击法语句子，播放器跳到约 **19.58 秒**，与字幕 `start` 对上。
- `devices` 识别到 RTX 3060（Vulkan），但**没有独立断言推理确实走了 GPU**。base 量化模型对普通法语出现可见识别错误；本次验证的是接口、字幕结构和跳转，不是整集准确率或速度。

## Vibe 的可用接口

- 稳定版 **v3.3.8**（2026-11-21）内嵌 **v0.6.17**；Windows 安装包 `vibe_3.3.8_x64-setup.exe`，另有独立 `vibe-server-windows-amd64.exe` 与带 FFmpeg 的 ZIP。 <https://github.com/thewh1teagle/vibe/releases/tag/v3.3.8> · <https://github.com/thewh1teagle/vibe/blob/v3.3.8/desktop/src-tauri/tauri.conf.json>
- `whisper-large-v3-turbo` 可作为质量候选（约 1.62 GB、MIT、约百种语言），法语用 `language=fr` 或 `french`。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/website/public/models.json>
- 独立引擎默认只监听回环（`--host` 可配置，默认 `127.0.0.1`）；`serve` 默认端口 0，启动打印一行 `{"status":"ready","port":…}`。Windows 走 Vulkan；无 CUDA 构建说明。
- Windows 上裸 EXE 不自带 FFmpeg：用带 FFmpeg 的 ZIP，或把 `ffmpeg.exe` 放到引擎旁/`PATH`，也可设 `VIBE_SERVER_FFMPEG_PATH`；模型和音频都传绝对路径最稳。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/server/crates/vibe-server/src/audio.rs>
- 最短命令（语法来自源码）：`vibe-server devices`；`vibe-server serve D:\models\ggml-large-v3-turbo.bin --port 8765`；`vibe-server transcribe D:\models\... D:\audio\ep.mp3 --language fr`。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/server/crates/vibe-server/src/cli.rs>
- HTTP：先 `POST /v1/models/load`（`{"path":"…","gpu_device":0}`）或 `serve <model>`；再 `POST /v1/audio/transcriptions`，字段 `file`、`language`、`response_format=srt|vtt|verbose_json`。一次只跑一个任务，并发会得到 `429 busy`；请求体上限 15 GiB。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/server/crates/vibe-server/src/server/mod.rs>
- 引擎**没有鉴权、没有 CORS**。浏览器不能跨源直读；同机 Node 通过 `127.0.0.1` 调用即可，对 LAN 暴露的应是 Node 自己的路由。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/server/crates/vibe-server/src/server/routes/transcriptions.rs>
- **不要开启 `enhance_audio`**：它会先做 `silenceremove`，静音被剪掉后所有时间戳都会偏移。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/server/crates/vibe-server/src/audio.rs>
- 手机二维码功能：官方 README 描述为“手机录音，PC 转写并把文本回传”；源码里传输的是原始音频字节（上限 512 MiB，可带文件名），返回厘秒分段，但没有 SRT/VTT 序列化。源码确认 UI 是录音入口；**未用真机验证**，也不适合当作我们的自动化接口。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/desktop/src-tauri/src/handoff/protocol.rs>
- 若走 GUI 而非 HTTP：v3.3.8 的 **Auto-export** 可在转写后自动保存 SRT/VTT，位置为源文件旁或指定文件夹；配合文件夹监听可做半自动导入，但仍需桌面应用在跑，网页按钮仍以独立 HTTP 为主。 <https://github.com/thewh1teagle/vibe/blob/v3.3.8/desktop/src/lib/auto-export.ts> · <https://github.com/thewh1teagle/vibe/blob/v3.3.8/desktop/src/pages/settings/sections/auto-export.tsx>

## OpenWhispr

- 稳定版 **v1.12.2**（2026-11-25）；独立 CLI `@openwhispr/cli` **0.3.0**，要求 Node ≥20。 <https://github.com/OpenWhispr/openwhispr/releases/tag/v1.12.2> · <https://github.com/OpenWhispr/openwhispr-cli/tree/v0.3.0>
- `openwhispr transcribe <file> --language fr --format text|json`：本地模式要求桌面应用运行；结果类型只有 `{text, language, durationMs, provider, model}`，没有 `segments`。 <https://github.com/OpenWhispr/openwhispr-cli/blob/v0.3.0/src/backends/types.ts>
- 本地桥接是 `127.0.0.1` + `~/.openwhispr/cli-bridge.json` 里的 bearer token；云端 `POST /api/v1/transcribe` 明确写“beta 不提供时间戳”。 <https://docs.openwhispr.com/cli/authentication> · <https://docs.openwhispr.com/api/transcription>
- 已单独验证 `npm exec --yes --package=@openwhispr/cli@0.3.0 -- openwhispr transcribe --help`：退出码 0，暴露 `--language`、`--model`、`--format text|json`；本次未安装或运行 OpenWhispr 桌面端。MCP 面向账号/笔记与云端接口，不是本机 ASR。

## 接到 écoute 的方式

1. Node 收到“为这一集生成字幕”的请求，下载 RSS enclosure 到临时文件，记录 `sha256` 与 ffprobe 时长；RSS 链接可能过期，应在任务发生时下载。
2. 向回环引擎只请求**一次**：主产物是 VTT；若还需要结构化分段，就改请求一次 `verbose_json`，由 Node 序列化成 VTT，不要为同一集再发一次请求。
3. 语言用 `language=fr`；`large-v3-turbo` 可作为质量候选试用。存储以 VTT 为主，结构化 JSON 是可选附加，连同音频哈希、模型哈希、引擎版本保存；音频或模型变了再重跑。
4. 校验尽量轻：字幕时间非递减、`end > start`、末条不超过音频时长太多；发现异常再人工看一集，不设一堆硬门槛。
5. 引擎只绑 `127.0.0.1`；Node 对 LAN 提供页面和 `/api/...`。这样手机不需要装 App，也不会直接碰到无鉴权的 GPU 服务。
6. 若以后确实要从手机上传音频，鉴权、大小限制、限流放在 Node，再由 Node 转发；不要直接把 8765 暴露到局域网。

## 排查播客时间轴偏移

先分别下载播放器和转录端拿到的音频，再转录这两份本地文件并对照波形。同一集 HugoDécrypte 的两次下载在片头和片尾插入了不同的广告。测试中同一片头片段相差约 20 秒，到约 52 秒处重新对齐，因此不能用整集固定偏移量修正。Windows 客户端使用同一次下载进行转录和播放，确认字幕后将对应的音频保存在本机。

## PC / 手机边界

- **PC 开机且 Node 在跑**：手机通过 LAN 打开同一页面，创建任务、轮询、播放；这是首版最顺的路径。
- **PC 关机 / 不可达**：页面打不开，任务无法排队。已导出的 VTT/SRT/TXT 只有“之前下载到本地 + 有可用播放器”时才可离线使用；或者把静态页面放到另一台常开的主机上。
- **不想依赖这台 PC**：可选 PC 端浏览器内模型、手机原生 App 内置小模型、或一台常开的宿主/服务器；这些都会改变首版的体积、首帧等待和模型质量。手机浏览器 WebGPU 只有在“页面托管”和“推理”都与这台 PC 解耦时，才作为独立未来路径评估。
- **YouTube**：YouTube 视频继续通过官方播放器播放。用户可以导入已有的字幕文件。

## 限制

- GPU 只确认“被识别”，未确认实际加速；长集（30–60 分钟）的累计漂移未测。
- 未用真机验证手机页面与 Vibe 的手机功能；iPhone 仅为 WebKit 模拟。
- base 量化模型有可见法语错误；`large-v3-turbo` 是质量候选，需整集试听评估，本机未测其准确率/速度。
- Vibe 独立引擎发布标签是 prerelease，但稳定版应用内嵌同一版本；升级时固定版本并保留二进制与哈希。
