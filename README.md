# écoute. 法语听力训练

écoute. 是一款用法语播客和视频练听力的 App，提供 Windows、Android 客户端和网页版。

- **订阅播客和添加视频**。添加公开 RSS 或 YouTube 链接，每天从订阅中选一期练习。预设订阅包括 Le Crayon 和 HugoDécrypte。
- **用字幕逐段精听**。可以变速、隐藏字幕、导入 SRT/VTT，或点击字幕跳转回听。
- **在 Windows 本地转录**。内置 Vibe，可切换模型、预览并保存带时间戳的法语字幕，已确认的字幕可通过 WebDAV 同步。
- **记录每日打卡**。用日历查看练习日期和连续打卡天数。

## 下载客户端

- Windows 下载 `Ecoute-*-Windows-x64-Portable.exe`，双击运行。升级时，把新版 EXE 放到原来的 `Ecoute-data` 旁边。
- Android 下载 `Ecoute-*-Android.apk` 安装。安卓版可以下载播客并离线收听，也可通过 WebDAV 查看电脑上保存的双语字幕。本地转录和自动生成译文在 Windows 版提供。

[下载最新版本](https://github.com/dinayuil/french-listening/releases/latest)

每次推送到 `main`，GitHub Actions 会运行测试，并在 Windows 便携版和 Android APK 都构建成功后发布到同一个 Release。标签格式为 `v<版本>-build.<构建编号>`。
