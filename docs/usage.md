# écoute 使用与构建

## Windows 客户端

Windows x64 安装包自带 Vibe 转录引擎、FFmpeg 和约 60 MB 的多语 Whisper Base 模型。安装后即可在练习页试转录。可在应用内下载并切换到 Small（约 190 MB）或 Large v3 Turbo（约 574 MB）。模型下载完成后，转录在这台电脑上运行。

- 在播客练习页点「生成字幕」，可以在保存前预览和逐段回听。确认后，字幕会保存在客户端，重开同一单集时自动读取。视频精听可选本机上与视频对应的音频文件转录。
- 在「WebDAV 同步」填写已有的 WebDAV 文件夹 HTTPS 地址及账号。启用后，确认保存的逐字稿会同步到该文件夹。重装或换电脑时，在新客户端配置同一个文件夹并点击「立即同步」恢复字幕。凭据由 Windows 加密保存。
- WebDAV 同步的是确认保存的字幕。远端数据放在 `ecoute-transcripts-v1` 子目录。

从源码构建需要 Windows x64 和 Node.js 22 或更新版本。在项目目录运行 `npm install`，再运行 `npm run desktop:build`。安装包输出到 `dist/`。

## 启动网页版

需要 Node.js 22 或更新版本。在项目目录执行以下命令。

```sh
npm install
npm start
```

在这台电脑上打开 [http://localhost:4173](http://localhost:4173)。手机与电脑连接同一网络时，可在手机浏览器访问这台电脑的局域网地址和 `4173` 端口。可通过 `PORT` 和 `HOST` 环境变量调整监听端口和地址。

## 使用

- 打开「今日练习」试听内置法语音频，先盲听，再打开法语字幕逐段回听。
- 在「订阅节目」粘贴播客的公开 RSS 地址添加订阅。Le Crayon 和 HugoDécrypte 已预设，可移除并重新添加。 [Le Crayon RSS](https://feeds.acast.com/public/shows/6929ae46a443330de9a91585) · [HugoDécrypte RSS](https://feeds.acast.com/public/shows/95497e34-ecc2-596a-b910-bb3342918621) · [InnerFrench RSS](https://podcast.innerfrench.com/feed.xml)
- 节目的 RSS 如果提供了转录文件，网页会尝试读取。也可以从练习页导入 SRT、VTT 或 TXT，或粘贴公开的字幕文件地址。带时间戳的字幕支持点按跳转。
- 可以添加支持嵌入的 YouTube 视频，然后导入自己已有的字幕文件。
- 练习结束后打卡。订阅、导入的字幕和打卡记录保存在当前浏览器里。不同设备各自保存。

示例《Une nouvelle vie pour les livres》使用原创法语文本和合成语音。封面由 All Bong 拍摄，按 Unsplash 许可使用。 [图片来源](https://unsplash.com/photos/assorted-book-lot-7cq0F-sTw9M) · [Unsplash 许可](https://unsplash.com/license)
