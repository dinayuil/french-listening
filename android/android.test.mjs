// Android 外壳的静态契约检查（无需模拟器/NDK）。
// 运行：node --test android/android.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ANDROID_DIR,
  BUILD_INFO_FILE,
  LICENSES,
  NODE_MOBILE,
  REPO_ROOT,
  REQUIRED_APP_FILES,
  androidBuildNumber,
  defaultAbis,
  elfLoadAlignments,
  planAssets,
  readZipDirectory,
  readZipEntry,
  writeBuildInfo,
} from './prepare.mjs';

const appDir = join(ANDROID_DIR, 'app');
const javaDir = join(appDir, 'src', 'main', 'java', 'app', 'ecoute', 'frenchlistening');

async function read(...parts) {
  return readFile(join(...parts), 'utf8');
}

async function exists(path) {
  return Boolean(await stat(path).catch(() => null));
}

async function walk(dir, base = dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, base, out);
    else out.push(full.slice(base.length + 1).split('\\').join('/'));
  }
  return out;
}

test('nodejs-mobile 版本与 SOURCE 校验固定', () => {
  assert.equal(NODE_MOBILE.version, '24.20.0-0');
  assert.equal(NODE_MOBILE.asset, 'nodejs-mobile-android-24.20.0-0.zip');
  assert.equal(NODE_MOBILE.sha256, 'f5ffbaf4f2679fa9180b0758c637c2f8fc8828300f95129badf213a028fb37bb');
  assert.match(NODE_MOBILE.sha256, /^[0-9a-f]{64}$/);
  assert.match(NODE_MOBILE.url, new RegExp(`/download/v${NODE_MOBILE.version}/${NODE_MOBILE.asset}$`));
  assert.deepEqual([...NODE_MOBILE.abis], ['arm64-v8a', 'x86_64', 'armeabi-v7a']);
  assert.equal(NODE_MOBILE.minLoadAlign, 0x4000);
});

test('ABI 选择只接受官方发布的三个 ABI', () => {
  assert.deepEqual(defaultAbis({}), [...NODE_MOBILE.abis]);
  assert.deepEqual(defaultAbis({ ECOUTE_ANDROID_ABIS: 'x86_64' }), ['x86_64']);
  assert.deepEqual(defaultAbis({ ECOUTE_ANDROID_ABIS: 'x86_64, arm64-v8a' }), ['x86_64', 'arm64-v8a']);
  assert.throws(() => defaultAbis({ ECOUTE_ANDROID_ABIS: 'mips' }), /不支持的 ABI/);
});

test('运行时资源清单覆盖共享模块且排除测试', async () => {
  assert.ok(REQUIRED_APP_FILES.includes('mobile/host.mjs'));
  assert.ok(REQUIRED_APP_FILES.includes('mobile/bridge.js'));
  assert.ok(REQUIRED_APP_FILES.includes('lib/downloads.mjs'));
  assert.ok(REQUIRED_APP_FILES.includes('lib/updates.mjs'));
  assert.ok(REQUIRED_APP_FILES.includes('desktop/audio-cache.mjs'));
  assert.ok(REQUIRED_APP_FILES.includes('desktop/translation.mjs'));

  const files = await planAssets({ root: REPO_ROOT });
  const targets = files.map(file => file.target);
  for (const required of REQUIRED_APP_FILES) assert.ok(targets.includes(required), `缺少 ${required}`);

  assert.ok(targets.includes('public/index.html'));
  assert.ok(targets.includes('public/app.js'));
  assert.ok(targets.includes('node_modules/fast-xml-parser/package.json'));
  assert.ok(targets.includes('node_modules/ipaddr.js/package.json'));

  const forbidden = targets.filter(target =>
    /\.test\.(mjs|js)$/.test(target)
    || /\.(gguf|onnx|safetensors|node)$/.test(target)
    || target.startsWith('desktop/')
      && !['desktop/library.mjs', 'desktop/translation.mjs', 'desktop/audio-cache.mjs'].includes(target));
  assert.deepEqual(forbidden, []);

  for (const { target } of files) {
    assert.ok(!target.startsWith('/') && !target.includes('..'), `不安全的路径 ${target}`);
  }
});

test('nodejs-mobile 压缩包可解析、SHA 已校验、16 KB 对齐', async (t) => {
  const archive = join(ANDROID_DIR, '.cache', NODE_MOBILE.asset);
  if (!(await exists(archive))) {
    t.skip('尚未下载 nodejs-mobile 压缩包（先运行 node android/prepare.mjs）');
    return;
  }
  const zip = await readFile(archive);
  const directory = readZipDirectory(zip);
  assert.ok(directory.has('include/node/node.h'));
  for (const abi of NODE_MOBILE.abis) {
    const name = `bin/${abi}/libnode.so`;
    assert.ok(directory.has(name), `缺少 ${name}`);
    const aligns = elfLoadAlignments(readZipEntry(zip, directory.get(name)));
    assert.ok(aligns.every(align => align >= NODE_MOBILE.minLoadAlign),
      `${name} 的 LOAD 段不是 16 KB 对齐：${aligns.join(',')}`);
  }
});

test('Gradle wrapper 固定官方发行版与 SHA', async () => {
  const properties = await read(ANDROID_DIR, 'gradle', 'wrapper', 'gradle-wrapper.properties');
  assert.match(properties, /gradle-8\.14\.3-all\.zip/);
  assert.match(properties, /distributionSha256Sum=ed1a8d686605fd7c23bdf62c7fc7add1c5b23b2bbc3721e661934ef4a4911d7c/);
  assert.ok(await exists(join(ANDROID_DIR, 'gradle', 'wrapper', 'gradle-wrapper.jar')));
  assert.ok(await exists(join(ANDROID_DIR, 'gradlew.bat')));
  assert.ok(await exists(join(ANDROID_DIR, 'gradlew')));
});

test('应用构建固定 SDK/NDK/CMake 与版本来源', async () => {
  const gradle = await read(appDir, 'build.gradle');
  const pkg = JSON.parse(await read(REPO_ROOT, 'package.json'));
  assert.match(gradle, /namespace 'app\.ecoute\.frenchlistening'/);
  assert.match(gradle, /applicationId 'app\.ecoute\.frenchlistening'/);
  assert.match(gradle, /compileSdk 35/);
  assert.match(gradle, /targetSdk 35/);
  assert.match(gradle, /minSdk 24/);
  assert.match(gradle, /ndkVersion '28\.2\.13676358'/);
  assert.match(gradle, /version '3\.22\.1'/);
  assert.match(gradle, /package\.json/);
  assert.match(gradle, /ECOUTE_ANDROID_VERSION_CODE'\) \?: '1'/);
  assert.ok(pkg.version);
  assert.match(gradle, /abiFilters\(\*abis\)/);
  // 原生库压缩随包，靠 ELF 段对齐满足 16 KB 页设备要求。
  assert.match(gradle, /useLegacyPackaging = true/);
  // 每个 ABI 一个自包含 APK，绝不生成 universal 包。
  assert.match(gradle, /enable abiSplitsEnabled/);
  assert.match(gradle, /include\(\*abis\)/);
  assert.match(gradle, /universalApk false/);
  assert.doesNotMatch(gradle, /universalApk true/);
});

test('Android 构建号只来自 CI 环境，并写入 staged build-info.json', async (t) => {
  assert.equal(androidBuildNumber({}), null);
  assert.equal(androidBuildNumber({ ECOUTE_ANDROID_VERSION_CODE: '' }), null);
  assert.equal(androidBuildNumber({ ECOUTE_ANDROID_VERSION_CODE: '42' }), 42);
  assert.equal(androidBuildNumber({ ECOUTE_ANDROID_VERSION_CODE: ' 42 ' }), 42);
  assert.throws(() => androidBuildNumber({ ECOUTE_ANDROID_VERSION_CODE: '0' }), /正整数/);
  assert.throws(() => androidBuildNumber({ ECOUTE_ANDROID_VERSION_CODE: '1.5' }), /正整数/);
  assert.throws(() => androidBuildNumber({ ECOUTE_ANDROID_VERSION_CODE: 'abc' }), /正整数/);
  assert.throws(
    () => androidBuildNumber({ ECOUTE_ANDROID_VERSION_CODE: '9007199254740992' }),
    /安全整数/,
  );

  const out = await mkdtemp(join(tmpdir(), 'ecoute-build-info-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const body = await writeBuildInfo({ out, build: 42 });
  assert.equal(body, '{\n  "build": 42\n}\n');
  assert.equal(BUILD_INFO_FILE, 'mobile/build-info.json');
  const staged = JSON.parse(await readFile(join(out, 'assets', 'app', BUILD_INFO_FILE), 'utf8'));
  assert.deepEqual(staged, { build: 42 });

  await writeBuildInfo({ out, build: null });
  const local = JSON.parse(await readFile(join(out, 'assets', 'app', BUILD_INFO_FILE), 'utf8'));
  assert.deepEqual(local, { build: null });
});

test('Android 宿主读取 staged 版本与可选构建信息', async () => {
  const host = await read(REPO_ROOT, 'mobile', 'host.mjs');
  assert.match(host, /build-info\.json/);
  assert.match(host, /loadAndroidAppInfo/);
  assert.match(host, /getUpdateInfo/);
  assert.match(host, /checkForUpdates/);
  // 构建号来自 staged 文件，不在宿主里读取原生环境变量。
  assert.doesNotMatch(host, /process\.env\.ECOUTE_ANDROID_VERSION_CODE/);
});

test('release 签名来自 .signing 或四个环境变量，且不打印密钥', async () => {
  const gradle = await read(appDir, 'build.gradle');
  for (const name of ['ECOUTE_ANDROID_KEYSTORE', 'ECOUTE_ANDROID_STORE_PASSWORD',
    'ECOUTE_ANDROID_KEY_ALIAS', 'ECOUTE_ANDROID_KEY_PASSWORD']) {
    assert.ok(gradle.includes(`'${name}'`), `缺少 ${name}`);
  }
  assert.match(gradle, /\.signing/);
  assert.match(gradle, /signing\.json/);
  assert.match(gradle, /storeType 'PKCS12'/);
  assert.doesNotMatch(gradle, /println.*(storePassword|keyPassword)/);
  const gitignore = await read(REPO_ROOT, '.gitignore');
  assert.match(gitignore, /android\/\.signing\//);
});

test('Manifest 只申请网络与媒体播放所需权限且禁止外部文件访问', async () => {
  const manifest = await read(appDir, 'src', 'main', 'AndroidManifest.xml');
  const permissions = [...manifest.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(permissions, [
    'android.permission.INTERNET',
    'android.permission.ACCESS_NETWORK_STATE',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  ]);
  // 媒体会话通知在 Android 13+ 免 POST_NOTIFICATIONS，不弹通知权限。
  assert.doesNotMatch(manifest, /POST_NOTIFICATIONS/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:enableOnBackInvokedCallback="false"/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /android:exported="true"/);
  assert.match(manifest, /android:configChanges="[^"]*orientation[^"]*"/);
  assert.doesNotMatch(manifest, /READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|RECORD_AUDIO/);
  assert.doesNotMatch(manifest, /android:debuggable=/);
});

test('Java 外壳不含 JavaScriptInterface，且锁定本机端口与就绪校验', async () => {
  const source = await read(javaDir, 'MainActivity.java');
  assert.doesNotMatch(source, /addJavascriptInterface/);
  assert.match(source, /BuildConfig\.LOCAL_PORT/);
  assert.match(source, /BuildConfig\.LOCAL_ORIGIN/);
  assert.match(source, /"\/android\/ready"/);
  assert.match(source, /sha256Hex\(token\)/);
  assert.match(source, /randomHex\(32\)/);
  assert.match(source, /androidSession=/);
  // 就绪探测只带路径，不带令牌查询/请求头。
  assert.doesNotMatch(source, /LOCAL_ORIGIN \+ "\/android\/ready\?"/);
  assert.match(source, /setAllowFileAccess\(false\)/);
  assert.match(source, /setAllowContentAccess\(false\)/);
  assert.match(source, /setAllowUniversalAccessFromFileURLs\(false\)/);
  assert.match(source, /setAllowFileAccessFromFileURLs\(false\)/);
  assert.match(source, /setWebContentsDebuggingEnabled\(debuggable\)/);
  assert.match(source, /FLAG_DEBUGGABLE/);
  assert.doesNotMatch(source, /Log\.[a-z]\([^)]*token/i);
});

test('外部链接只交给系统浏览器，iframe 与返回键行为符合约定', async () => {
  const source = await read(javaDir, 'MainActivity.java');
  assert.match(source, /Intent\.ACTION_VIEW/);
  assert.match(source, /!"http"\.equals\(scheme\) && !"https"\.equals\(scheme\)/);
  assert.match(source, /CATEGORY_BROWSABLE/);
  assert.match(source, /webView\.canGoBack\(\)/);
  assert.match(source, /webView\.goBack\(\)/);
  assert.match(source, /request\.isForMainFrame\(\)/);
});

test('文件选择器走 ACTION_OPEN_DOCUMENT', async () => {
  const source = await read(javaDir, 'MainActivity.java');
  assert.match(source, /Intent\.ACTION_OPEN_DOCUMENT/);
  assert.match(source, /CATEGORY_OPENABLE/);
  assert.match(source, /onShowFileChooser/);
  assert.match(source, /FileChooserParams\.parseResult/);
});

test('Android 15 边到边：平台 insets 与系统栏处理', async () => {
  const source = await read(javaDir, 'MainActivity.java');
  assert.match(source, /setDecorFitsSystemWindows\(false\)/);
  assert.match(source, /WindowInsets\.Type\.systemBars\(\)/);
  assert.match(source, /WindowInsets\.Type\.ime\(\)/);
  assert.match(source, /setOnApplyWindowInsetsListener/);
  assert.match(source, /APPEARANCE_LIGHT_STATUS_BARS/);
  // 系统栏外观必须在 decor view 存在之后设置，且不能用 Window#getInsetsController（onCreate 早期会 NPE）。
  assert.doesNotMatch(source, /getWindow\(\)\.getInsetsController\(\)/);
  assert.match(source, /getDecorView\(\)\.getWindowInsetsController\(\)/);
  const contentIndex = source.indexOf('setContentView(createContentView())');
  const appearanceIndex = source.indexOf('applySystemBarAppearance();');
  assert.ok(contentIndex > 0 && appearanceIndex > contentIndex, 'applySystemBarAppearance 应在 setContentView 之后');
});

test('运行时目录按 versionCode/versionName/安装时间区分', async () => {
  const assets = await read(javaDir, 'AppAssets.java');
  const activity = await read(javaDir, 'MainActivity.java');
  assert.match(assets, /BuildConfig\.VERSION_CODE/);
  assert.match(assets, /BuildConfig\.VERSION_NAME/);
  assert.match(assets, /getPackageManager\(\)/);
  assert.match(assets, /getPackageInfo\(context\.getPackageName\(\), 0\)/);
  assert.match(assets, /info\.lastUpdateTime/);
  assert.match(activity, /AppAssets\.ensureRuntime\(this\)/);
  assert.doesNotMatch(activity, /ensureRuntime\(this,\s*BuildConfig\.VERSION_NAME\)/);
});

test('原生层只调用 node::Start 且处理 16 KB 页', async () => {
  const cpp = await read(appDir, 'src', 'main', 'cpp', 'node_jni.cpp');
  assert.match(cpp, /node::Start\(/);
  assert.match(cpp, /g_started\.exchange\(true\)/);
  assert.doesNotMatch(cpp, /addJavascriptInterface|printf\(|fprintf\(/);
  const cmake = await read(appDir, 'src', 'main', 'cpp', 'CMakeLists.txt');
  assert.match(cmake, /max-page-size=16384/);
  assert.match(cmake, /libnode\.so/);
});

test('库密钥使用 Keystore AES-GCM 且落在 noBackupFilesDir', async () => {
  const key = await read(javaDir, 'LibraryKey.java');
  const activity = await read(javaDir, 'MainActivity.java');
  assert.match(key, /AndroidKeyStore/);
  assert.match(key, /AES\/GCM\/NoPadding/);
  assert.match(key, /KEY_BYTES = 32/);
  assert.match(key, /getOrCreateHex\(File noBackupDir\)/);
  assert.match(activity, /getNoBackupFilesDir\(\)/);
  assert.match(key, /setUserAuthenticationRequired\(false\)/);
  assert.doesNotMatch(key, /Log\.[a-z]\([^)]*hex/i);
});

test('随包分发 Node/nodejs-mobile 许可且哈希固定', async (t) => {
  assert.ok(LICENSES.length >= 2);
  for (const license of LICENSES) {
    assert.match(license.url, /^https:\/\/raw\.githubusercontent\.com\//);
    assert.match(license.sha256, /^[0-9a-f]{64}$/);
    assert.match(license.asset, /LICENSE\.txt$/);
  }
  const names = LICENSES.map(license => license.asset);
  assert.ok(names.includes('node-LICENSE.txt'));
  assert.ok(names.includes('nodejs-mobile-LICENSE.txt'));

  const directory = join(appDir, 'prepared', 'assets', 'licenses');
  if (!(await exists(directory))) {
    t.skip('尚未运行 node android/prepare.mjs');
    return;
  }
  for (const name of names) {
    const file = join(directory, name);
    assert.ok(await exists(file), `APK assets 缺少许可 ${name}`);
    assert.ok((await stat(file)).size > 1000, `许可 ${name} 内容异常`);
  }
});

test('离线→在线时向本机页面补发 JS online 事件', async () => {
  const source = await read(javaDir, 'MainActivity.java');
  const manifest = await read(appDir, 'src', 'main', 'AndroidManifest.xml');

  assert.match(manifest, /android\.permission\.ACCESS_NETWORK_STATE/);
  assert.match(source, /registerDefaultNetworkCallback\(networkCallback\)/);
  assert.match(source, /unregisterNetworkCallback\(networkCallback\)/);
  assert.match(source, /NET_CAPABILITY_INTERNET/);
  assert.match(source, /onAvailable\(Network network\)/);
  assert.match(source, /onLost\(Network network\)/);
  assert.match(source, /ONLINE_EVENT_SCRIPT = "window\.dispatchEvent\(new Event\('online'\)\);"/);
  // 只在离线→在线的跳变时补发，并做去抖。
  assert.match(source, /ONLINE_DISPATCH_DEBOUNCE_MS/);
  assert.match(source, /if \(networkAvailable\) return;\s*\n\s*networkAvailable = true;\s*\n\s*notifyPageOnline\(\);/);
  // 只对已加载的本机页面派发，且不引入 JavaScriptInterface。
  assert.match(source, /!pageLoaded \|\| !claimOnlineDispatch\(\)/);
  assert.match(source, /!isLocal\(Uri\.parse\(current\)\)/);
  assert.doesNotMatch(source, /addJavascriptInterface/);
  // 生命周期成对注册/注销。
  assert.match(source, /protected void onResume\(\) \{[\s\S]*startNetworkMonitoring\(\);[\s\S]*\}/);
  // 后台重连（回调已注销）后回到前台仍要补发：onResume 在网络可用时无条件尝试一次通知。
  assert.match(source, /startNetworkMonitoring\(\);[\s\S]*?if \(networkAvailable\) notifyPageOnline\(\);/);
  assert.match(source, /protected void onPause\(\) \{[\s\S]*stopNetworkMonitoring\(\);[\s\S]*\}/);
  assert.match(source, /protected void onDestroy\(\) \{[\s\S]*stopNetworkMonitoring\(\);[\s\S]*\}/);
  // 不因此放宽其它权限（麦克风/摄像头/存储）。
  assert.doesNotMatch(manifest, /RECORD_AUDIO|CAMERA|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE/);
  assert.doesNotMatch(source, /PermissionRequest request\) \{\s*request\.grant\(\)/);
});

test('媒体会话由内部前台服务承载，通知含进度与播放控制', async () => {
  const manifest = await read(appDir, 'src', 'main', 'AndroidManifest.xml');
  assert.match(manifest, /android:name="\.MediaPlaybackService"/);
  assert.match(manifest, /android:exported="false"/);
  assert.match(manifest, /android:foregroundServiceType="mediaPlayback"/);
  assert.match(manifest, /android:stopWithTask="true"/);
  assert.doesNotMatch(manifest, /android\.permission\.RECORD_AUDIO/);

  const service = await read(javaDir, 'MediaPlaybackService.java');
  assert.match(service, /new MediaSession\(this, "ecoute"\)/);
  assert.match(service, /FLAG_HANDLES_MEDIA_BUTTONS/);
  assert.match(service, /PlaybackState\.Builder/);
  assert.match(service, /PlaybackState\.ACTION_SEEK_TO/);
  assert.match(service, /PlaybackState\.ACTION_FAST_FORWARD/);
  assert.match(service, /PlaybackState\.ACTION_REWIND/);
  // Android 13+ 媒体卡片按钮位来自 CustomAction，而非 REWIND/FAST_FORWARD。
  assert.match(service, /new PlaybackState\.CustomAction\.Builder\(/);
  assert.match(service, /\.addCustomAction\(/);
  assert.match(service, /ACTION_SEEK_BACKWARD, getString\(R\.string\.media_rewind\)/);
  assert.match(service, /ACTION_SEEK_FORWARD, getString\(R\.string\.media_forward\)/);
  assert.match(service, /android\.R\.drawable\.ic_media_rew/);
  assert.match(service, /android\.R\.drawable\.ic_media_ff/);
  assert.match(service, /onCustomAction\(String action, Bundle extras\)/);
  assert.match(service, /Notification\.MediaStyle/);
  assert.match(service, /setShowActionsInCompactView\(0, 1, 2\)/);
  assert.match(service, /FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK/);
  assert.match(service, /IMPORTANCE_LOW/);
  assert.match(service, /startForeground\(/);
  assert.match(service, /stopForeground\(STOP_FOREGROUND_REMOVE\)/);
  assert.match(service, /onTaskRemoved\(Intent rootIntent\)/);
  // 通知动作交回页面执行，原生不创建第二个播放器。
  assert.match(service, /dispatch\("seek-backward", 0d\)/);
  assert.match(service, /dispatch\("seek-forward", 0d\)/);
  assert.match(service, /dispatch\("seek", Math\.max\(0L, positionMs\) \/ 1000d\)/);
  // 服务存活时快照直接落到主线程实例；只有首次播放才 startForegroundService。
  assert.match(service, /MediaPlaybackService live = instance\.get\(\);/);
  assert.match(service, /live\.applySnapshot\(snapshot\)/);
  assert.match(service, /if \(!shouldStart\) return;/);
  assert.match(service, /live\.stopPlayback\(\)/);
  assert.equal((service.match(/startForegroundService\(/g) || []).length, 1);
  assert.doesNotMatch(service, /MediaPlayer|ExoPlayer|AudioTrack|addJavascriptInterface/);
});

test('媒体快照桥只在解析后派发动作，且不引入 JavaScriptInterface', async () => {
  const source = await read(javaDir, 'MainActivity.java');
  assert.match(source, /MEDIA_BRIDGE_PATH = "\/android\/media-session\/"/);
  assert.match(source, /window\.ecouteAndroidNative/);
  assert.match(source, /updateMediaSession/);
  assert.match(source, /shouldInterceptRequest/);
  assert.match(source, /new JSONObject\(Uri\.decode\(encodedPayload\)\)/);
  // 桥接请求必须同源 GET、非主框架、带自定义头与每次进程随机令牌；
  // 预检/伪造请求只得到不带 CORS 头的 403，不进入 Node。
  assert.match(source, /X-Ecoute-Android-Media/);
  assert.match(source, /"GET"\.equalsIgnoreCase\(request\.getMethod\(\)\)/);
  assert.match(source, /request\.isForMainFrame\(\)/);
  assert.match(source, /mediaBridgeToken\.equals\(remainder\.substring\(0, separator\)\)/);
  assert.match(source, /403, "Forbidden"/);
  assert.doesNotMatch(source, /Access-Control-Allow-Origin/);
  assert.doesNotMatch(source, /Log\.[a-z]\([^)]*(mediaBridgeToken|encodedPayload|remainder)/);
  assert.match(source, /ecoute:media-action/);
  assert.match(source, /new JSONObject\(\)\.put\("action", action\)/);
  // 只在已加载的本机页面派发，WebView 不在或换页后直接丢弃。
  assert.match(source, /destroyed \|\| webView == null \|\| !pageLoaded/);
  assert.match(source, /!isLocal\(Uri\.parse\(current\)\)/);
  assert.match(source, /onMediaAction\(String action, double seekTimeSeconds\)/);
  // 快照字段按白名单解析，状态只接受三种值。
  assert.match(source, /"playing"\.equals\(state\) && !"paused"\.equals\(state\) && !"none"\.equals\(state\)/);
  assert.match(source, /mediaText\(snapshot, "title"\)/);
  assert.match(source, /mediaNumber\(snapshot, "duration"\)/);
  assert.match(source, /mediaNumber\(snapshot, "position"\)/);
  assert.match(source, /snapshot\.optDouble\("playbackRate", 1d\)/);
  // Activity 销毁时注销接收方并停止服务。
  assert.match(source, /protected void onDestroy\(\) \{[\s\S]*?MediaPlaybackService\.setListener\(null\);[\s\S]*?MediaPlaybackService\.stop\(this\);/);
  assert.doesNotMatch(source, /addJavascriptInterface/);
});

test('依赖与静态资源只打包运行期文件', async (t) => {
  const files = await planAssets({ root: REPO_ROOT });
  const targets = files.map(file => file.target);
  const moduleFiles = targets.filter(target => target.startsWith('node_modules/'));
  assert.ok(moduleFiles.length > 0, '没有收集到生产依赖');

  // 源码映射、类型声明与文档（许可除外）一律不进包。
  const junk = moduleFiles.filter(target => /\.(map|markdown|mdx)$/i.test(target)
    || /\.d\.(ts|cts|mts)$/i.test(target)
    || (/\.md$/i.test(target) && !/(LICEN[CS]E|COPYING|NOTICE|COPYRIGHT)/i.test(target)));
  assert.deepEqual(junk, []);

  // 运行期源码默认保留。
  for (const required of [
    'node_modules/fast-xml-parser/package.json',
    'node_modules/fast-xml-parser/src/fxp.js',
    'node_modules/fast-xml-parser/src/xmlparser/XMLParser.js',
    'node_modules/fast-xml-builder/src/fxb.js',
    'node_modules/@nodable/entities/src/index.js',
    'node_modules/path-expression-matcher/src/index.js',
    'node_modules/ipaddr.js/lib/ipaddr.js',
    'node_modules/strnum/strnum.js',
  ]) {
    assert.ok(targets.includes(required), `运行时缺少 ${required}`);
  }

  // 这三个包的 ./lib 是 CJS/浏览器压缩构建，fast-xml-parser 还有只给 CLI 用的 src/cli；
  // Android 只用 ./src 的 ESM 源码，剔除前提是 exports['.'].import.default 仍指向 ./src/。
  for (const [name, variants] of [
    ['fast-xml-parser', ['lib/', 'src/cli/']],
    ['fast-xml-builder', ['lib/']],
    ['path-expression-matcher', ['lib/']],
  ]) {
    const manifest = JSON.parse(await read(REPO_ROOT, 'node_modules', name, 'package.json'));
    const esmEntry = manifest.exports?.['.']?.import;
    const entry = typeof esmEntry === 'string' ? esmEntry : esmEntry?.default;
    assert.match(String(entry), /^\.\/src\//, `${name} 的 ESM 入口已不在 ./src，需重新确认能否剔除`);
    for (const prefix of variants) {
      const packaged = moduleFiles.filter(target => target.startsWith(`node_modules/${name}/${prefix}`));
      assert.deepEqual(packaged, [], `${name}/${prefix} 不该进包`);
    }
    assert.ok(targets.includes(`node_modules/${name}/LICENSE`), `${name} 的 LICENSE 不能少`);
  }
  assert.ok(targets.includes('node_modules/fast-xml-parser/src/fxp.js'));
  // ipaddr.js 的入口就在 lib/，不能被上面的规则误伤。
  assert.ok(targets.includes('node_modules/ipaddr.js/lib/ipaddr.js'));

  // 许可文件始终随包分发，演示音频（系统音频）也要在。
  assert.ok(targets.includes('node_modules/fast-xml-parser/LICENSE'));
  assert.ok(targets.includes('public/demo-fr.mp3'));

  // 体积回归线：整包拷贝约 1.9 MB，按规则裁剪后约 0.4 MB。
  let bytes = 0;
  for (const file of files) {
    if (!file.target.startsWith('node_modules/')) continue;
    bytes += (await stat(file.source)).size;
  }
  assert.ok(bytes < 600 * 1024, `生产依赖体积 ${(bytes / 1024).toFixed(0)} KB 超出裁剪预期`);
  t.diagnostic(`生产依赖入包 ${moduleFiles.length} 个文件，共 ${(bytes / 1024).toFixed(0)} KB`);
});

test('每个 APK 只含一个 ABI，原生库可解压且 16 KB 对齐（构建后检查）', async (t) => {
  const candidates = [];
  for (const variant of ['debug', 'release']) {
    const directory = join(appDir, 'build', 'outputs', 'apk', variant);
    if (!(await exists(directory))) continue;
    for (const name of await readdir(directory)) {
      if (name.toLowerCase().endsWith('.apk')) candidates.push(join(directory, name));
    }
  }
  if (!candidates.length) {
    t.skip('尚未构建 APK');
    return;
  }

  for (const apk of candidates) {
    const label = apk.slice(appDir.length + 1);
    const zip = await readFile(apk);
    const directory = readZipDirectory(zip);
    const libraries = [...directory.keys()].filter(name => /^lib\/[^/]+\/.+\.so$/.test(name));
    if (!libraries.length) continue;

    const abis = new Set(libraries.map(name => name.split('/')[1]));
    assert.equal(abis.size, 1, `${label} 混入了多个 ABI：${[...abis].join(', ')}`);
    const [abi] = [...abis];
    assert.ok(libraries.includes(`lib/${abi}/libnodejni.so`), `${label} 缺少 libnodejni.so`);
    assert.ok(libraries.includes(`lib/${abi}/libnode.so`), `${label} 缺少 libnode.so`);
    // 32 位 ARM 只用 4 KB 页；64 位 ABI 必须 16 KB 段对齐。
    const minLoadAlign = abi === 'armeabi-v7a' ? 0x1000 : NODE_MOBILE.minLoadAlign;

    for (const name of libraries) {
      const entry = directory.get(name);
      if (entry.method === 0) {
        // 未压缩的原生库还需按 16 KB 页对齐存放（zipalign -P 16）。
        const header = entry.headerOffset;
        assert.equal(zip.readUInt32LE(header), 0x04034b50);
        const dataOffset = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
        assert.equal(dataOffset % 0x4000, 0, `${label}:${name} 数据偏移 ${dataOffset} 不是 16 KB 对齐`);
      }
      const aligns = elfLoadAlignments(readZipEntry(zip, entry));
      assert.ok(aligns.every(align => align >= minLoadAlign),
        `${label}:${name} 的 LOAD 段对齐不足 16 KB：${aligns.map(a => '0x' + a.toString(16)).join(',')}`);
    }
  }
});

test('已准备的运行时目录不含模型/翻译二进制', async (t) => {
  const prepared = join(appDir, 'prepared', 'assets', 'app');
  if (!(await exists(prepared))) {
    t.skip('尚未运行 node android/prepare.mjs');
    return;
  }
  const files = await walk(prepared);
  const modelFiles = files.filter(file => /\.(gguf|onnx|safetensors|ggml|bin|pt|pth)$/i.test(file));
  assert.deepEqual(modelFiles, []);
  assert.ok(files.includes('mobile/host.mjs'));
  assert.ok(files.includes('mobile/bridge.js'));
  assert.ok(files.includes('lib/downloads.mjs'));
  assert.ok(files.includes('desktop/audio-cache.mjs'));
  assert.ok(files.includes('public/index.html'));
});
