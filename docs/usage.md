# écoute 使用与构建

## Windows 客户端

将 Windows x64 便携版 `Ecoute-*-Portable.exe` 放在可写文件夹中，双击即可打开。首次运行会在 EXE 旁创建 `Ecoute-data` 保存订阅、打卡和字幕。移动程序时请一并移动这个文件夹。换电脑或 Windows 用户后，需要重新填写 WebDAV 密码。

- 播客音频保存在 `Ecoute-data/episode-audio/`，已确认的转录文件保存在 `Ecoute-data/transcripts/`。转录预览使用的音频在确认保存字幕后长期保留，也会在「已下载」中出现。

Windows 版会在首次使用本地转录或翻译时下载相应的运行组件。转录组件约 64 MB，翻译组件约 40 MB。也可以提前在「客户端设置」下载 Whisper Base（约 60 MB）、Small（约 190 MB）、Large v3 Turbo（约 574 MB）或 Hy-MT2 模型。运行组件和所选模型准备好后，生成字幕和译文可以离线运行。

- 在播客练习页点「生成字幕」，可以在保存前预览和逐段回听。确认后，字幕会保存在客户端，重开同一单集时自动读取。视频精听可选本机上与视频对应的音频文件转录。
- 生成字幕时会显示当前阶段和语音识别百分比。翻译会显示已完成的段落数和总段落数。
- 打开「客户端设置」，在「转录模型」和「翻译模型」里选择或下载模型。没有已保存字幕时也可以设置，重开客户端会保留选择。翻译模型会按需下载到 `Ecoute-data/translation/models/`。
- 在已保存字幕的练习页点「双语对照」添加中文。可以点「手动填写中文」，也可以点「生成中文」，用设置中选好的模型在本机按段生成草稿。遇到超长独白，应用会自动切分。点「保存修改」后，宽窗口左栏显示法语，右栏显示对应的中文段落。
- 点「编辑字幕」可再次校对法语原文和中文译文。修改保留时间轴和本机配对的音频。开启 WebDAV 时，保存的法语字幕和中文译文一起同步。
- Windows 版保存转录字幕时会保留转录用的原音频。要让其他设备使用同一版节目，在「客户端设置 → WebDAV 同步 → 同步字幕对应音频」选择 **24 kbps 单声道**或 **32 kbps 双声道**。默认关闭。Windows 会把有本机配对音频的节目转为 Opus，再上传到 WebDAV。
- Windows 和 Android 打开已同步的节目时，会按需下载字幕对应的音频，下载后可离线听。音频还没配对时，客户端会提示，直接听 RSS 版本时广告可能导致时间轴偏移。更换音质只影响之后上传的音频，已同步的版本继续复用。
- 在「WebDAV 同步」填写已有的 WebDAV 父目录地址及账号，支持 `http://` 和 `https://`。应用会在其中创建 `french-listening/`，并在里面分类保存字幕、打卡、RSS 订阅和收听历史。收听历史放在 `listening-history/`。
- WebDAV 双向同步已保存的字幕、打卡、RSS 订阅和收听历史。开启后，客户端启动、恢复联网、保存字幕、打卡或修改订阅时会尝试后台同步。收听进度分批同步，暂停或切换节目时也会尝试同步。换设备时配置同一个父目录，点「立即同步」可马上拉取。关闭自动同步后仍可手动同步。
- 收听历史按 RSS 地址和单集标识合并，同一单集以最近的收听记录为准，包括续听位置。升级会保留本机已有记录，下次同步时一并上传。
- 转录草稿是还在预览的生成字幕。关闭预览会丢弃草稿，点「确认保存」后才写入转录文件。播客音频和模型保存在本机。HTTP 连接以明文传输，密码在本机由 Windows 加密保存。

从源码构建需要 Windows x64 和 Node.js 22 或更新版本。在项目目录运行 `npm install`，再运行 `npm run desktop:build`。便携版 EXE 输出到 `dist/`。

## Android 客户端

从 GitHub Release 下载与设备架构对应的 64 位 APK。大多数安卓手机和平板选择 `arm64-v8a`，x86-64 模拟器或设备选择 `x86_64`。从 0.2.2 或更早的通用 APK 升级时，先从发布页手动下载一次并覆盖安装。之后客户端会自动选择对应架构的更新包。

Android 版支持播放播客、订阅、收听历史、打卡、导入和编辑字幕，以及 WebDAV 同步。可以读取 Windows 版同步过来的双语字幕。需要本地转录或自动生成译文时，在 Windows 版操作并保存。

从源码构建需要 Node.js 22 或更新版本、JDK 21、Android SDK 35、NDK `28.2.13676358` 和 CMake `3.22.1`。在项目根目录运行 `npm ci`、`node android/prepare.mjs`，再用 `./android/gradlew -p android :app:assembleRelease` 打包。Windows 上使用 `./android/gradlew.bat`。APK 按架构输出到 `android/app/build/outputs/apk/release/`。

本地签名文件保存在 Git 忽略的 `android/.signing/release.p12` 和 `android/.signing/signing.json`。GitHub Actions 使用仓库的 Actions Secrets 给 APK 签名。覆盖安装需要沿用同一签名。

## 启动网页版

需要 Node.js 22 或更新版本。在项目目录执行以下命令。

```sh
npm install
npm start
```

在这台电脑上打开 [http://localhost:4173](http://localhost:4173)。手机与电脑连接同一网络时，可在手机浏览器访问这台电脑的局域网地址和 `4173` 端口。可通过 `PORT` 和 `HOST` 环境变量调整监听端口和地址。

## 使用

- Windows 和 Android 客户端会在后台检查 GitHub Releases。也可以打开「客户端设置 → 应用更新」手动检查，查看当前版本和构建编号。发现新版本后点「下载新版」，然后按系统提示安装。Windows 便携版请将新版 EXE 放到原 `Ecoute-data` 旁边，Android 版可覆盖安装。
- 启动后，「正在练习」会打开上次播放的内容并定位到上次进度，点播放即可继续。第一次使用时显示内置示范，从订阅列表点「精听」可换节目。
- 播放播客音频时，可以用 Windows 的系统媒体控件或媒体键播放和暂停。Android 的通知栏和锁屏会显示节目名和进度，也可以播放、暂停或快退和快进 10 秒。
- 「收听历史」按最近收听时间排列，可按节目名或单集标题查找。应用保留最近 2,000 个播放过的播客单集。旧单集即使已不在 RSS 列表里，也能从这里重新打开，并定位到上次听到的位置。Windows 和 Android 客户端可通过 WebDAV 同步这些记录。
- 在节目列表或练习页点「下载音频」，然后在「已下载 → 本机」中打开节目，可离线收听。列表显示原音频或已转换的 Opus 码率和声道。删除本机文件可以腾出设备空间，仍可在联网时重新下载。
- 「已下载 → 云端音频」列出 WebDAV 中已转换并上传的节目音频。删除云端音频后，自动同步会跳过这一集；其他设备已经下载的副本仍可离线听。两种删除都保留字幕和收听记录。
- 保存与本机音频配对的字幕后，可在「已下载 → 本机」点「同步到云端」，单独上传这集或恢复已删除的云端音频。已有配对 Opus 时直接上传，原音频需要在 Windows 上转换。自动上传关闭时，手动转换使用 24 kbps 单声道。
- 在「订阅节目」粘贴播客的公开 RSS 地址添加订阅。Le Crayon 和 HugoDécrypte 已预设，可移除并重新添加。 [Le Crayon RSS](https://feeds.acast.com/public/shows/6929ae46a443330de9a91585) · [HugoDécrypte RSS](https://feeds.acast.com/public/shows/95497e34-ecc2-596a-b910-bb3342918621) · [InnerFrench RSS](https://podcast.innerfrench.com/feed.xml)
- 节目的 RSS 如果提供了转录文件，网页会尝试读取。也可以从练习页导入 SRT、VTT 或 TXT，或粘贴公开的字幕文件地址。带时间戳的字幕支持点按跳转。
- 可以添加支持嵌入的 YouTube 视频，然后导入自己已有的字幕文件。
- 练习结束后打卡。订阅、导入的字幕和打卡记录保存在当前浏览器里。不同设备各自保存。

示例《Une nouvelle vie pour les livres》使用原创法语文本和合成语音。封面由 All Bong 拍摄，按 Unsplash 许可使用。 [图片来源](https://unsplash.com/photos/assorted-book-lot-7cq0F-sTw9M) · [Unsplash 许可](https://unsplash.com/license)
