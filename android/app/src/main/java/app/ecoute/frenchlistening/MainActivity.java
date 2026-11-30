package app.ecoute.frenchlistening;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Android 外壳：启动内嵌 Node.js（本机 127.0.0.1:43973），
 * 就绪校验通过后把 WebView 指向带一次性会话令牌的页面。
 *
 * <p>安全边界：没有 JavaScriptInterface；禁止 file/content 访问；
 * 顶层导航只允许本机源，其余 http(s) 交给系统浏览器；令牌不写日志。</p>
 */
public final class MainActivity extends Activity implements MediaPlaybackService.Listener {
    private static final String TAG = "EcouteMain";
    private static final int REQUEST_PICK_FILE = 4001;
    private static final String MEDIA_BRIDGE_PATH = "/android/media-session/";
    private static final String MEDIA_BRIDGE_TOKEN_PLACEHOLDER = "__ECOUTE_MEDIA_TOKEN__";
    private static final long READY_TIMEOUT_MS = 90_000L;
    private static final long READY_POLL_MS = 150L;
    private static final String ONLINE_EVENT_SCRIPT = "window.dispatchEvent(new Event('online'));";
    private static final long ONLINE_DISPATCH_DEBOUNCE_MS = 1500L;
    private static final int MATCH = ViewGroup.LayoutParams.MATCH_PARENT;
    private static final int WRAP = ViewGroup.LayoutParams.WRAP_CONTENT;

    /**
     * 在页面里只暴露一个媒体快照入口；不使用 JavaScriptInterface。
     * 快照经 URL 路径发回本机源，由 shouldInterceptRequest 在原生侧消费，
     * 路径含每次进程随机的桥接令牌，且必须带自定义请求头；不写日志。
     */
    private static final String MEDIA_BRIDGE_SCRIPT = """
            (function () {
              if (window.ecouteAndroidNative
                  && typeof window.ecouteAndroidNative.updateMediaSession === 'function') return;
              var pending = null;
              var timer = 0;
              function flush() {
                timer = 0;
                var json = pending;
                pending = null;
                if (json === null) return;
                try {
                  fetch('/android/media-session/__ECOUTE_MEDIA_TOKEN__/' + encodeURIComponent(json), {
                    method: 'GET',
                    credentials: 'same-origin',
                    cache: 'no-store',
                    headers: { 'X-Ecoute-Android-Media': '1' }
                  }).catch(function () {});
                } catch (error) {}
              }
              var api = {
                updateMediaSession: function (json) {
                  if (typeof json !== 'string' || json.length === 0 || json.length > 6000) return;
                  pending = json;
                  if (!timer) timer = setTimeout(flush, 120);
                }
              };
              Object.defineProperty(window, 'ecouteAndroidNative', {
                value: api,
                enumerable: false,
                configurable: true,
                writable: false
              });
            })();
            """;

    // 进程级会话：Activity 被系统重建时复用同一个令牌与运行时。
    private static final Object SESSION_LOCK = new Object();
    private static volatile String sessionToken;
    private static volatile String sessionTokenDigest;
    private static volatile boolean sessionStarted;

    private ExecutorService bootstrapExecutor;
    private FrameLayout root;
    private WebView webView;
    private View launchOverlay;
    private TextView titleView;
    private TextView messageView;
    private ProgressBar progressView;
    private Button retryButton;

    private ValueCallback<Uri[]> fileChooserCallback;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private View fullscreenView;
    private int appearanceAttempts;
    private ConnectivityManager connectivityManager;
    private boolean networkCallbackRegistered;
    private volatile boolean networkAvailable;
    private long lastOnlineDispatchMs;
    private volatile boolean pageLoaded;
    private volatile boolean destroyed;
    /** 只注入到本机页面，跨源 iframe 无法读取；用于拒绝伪造的快照请求。 */
    private final String mediaBridgeToken = randomHex(16);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        MediaPlaybackService.setListener(this);
        bootstrapExecutor = Executors.newSingleThreadExecutor(runnable -> new Thread(runnable, "ecoute-bootstrap"));

        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(debuggable);

        configureEdgeToEdge();
        setContentView(createContentView());
        // 系统栏图标外观需要 decor view 已创建，放在 setContentView 之后并做延迟重试。
        applySystemBarAppearance();
        bootstrap();
    }

    // ---------------------------------------------------------------- 启动流程

    private void bootstrap() {
        if (sessionStarted) {
            probeAsync();
            return;
        }
        setStatus(R.string.launch_preparing);
        bootstrapExecutor.execute(() -> {
            try {
                File dataDir = new File(getFilesDir(), "data");
                ensureDirectory(dataDir);
                ensureDirectory(new File(dataDir, "tmp"));

                File runtimeDir = AppAssets.ensureRuntime(this);
                String keyHex = LibraryKey.getOrCreateHex(getNoBackupFilesDir());
                synchronized (SESSION_LOCK) {
                    if (!sessionStarted) {
                        String token = randomHex(32);
                        sessionToken = token;
                        sessionTokenDigest = sha256Hex(token);
                        sessionStarted = true;
                        if (!NodeRuntime.launch(runtimeDir, dataDir, token, keyHex, this::onRuntimeExit)) {
                            throw new IllegalStateException("Node 运行时已被占用");
                        }
                    }
                }
                probeUntilReady();
            } catch (Throwable error) {
                if (destroyed) return;
                Log.e(TAG, "启动失败：" + error.getClass().getSimpleName());
                showError(getString(R.string.launch_error_assets) + "\n" + error.getClass().getSimpleName());
            }
        });
    }

    private void probeAsync() {
        setStatus(R.string.launch_starting);
        bootstrapExecutor.execute(() -> {
            try {
                probeUntilReady();
            } catch (Throwable error) {
                if (destroyed) return;
                showError(getString(R.string.launch_error_runtime) + "\n" + error.getClass().getSimpleName());
            }
        });
    }

    /** 轮询 /android/ready，只认同 SHA256(令牌) 的服务端；令牌绝不发给该端点。 */
    private void probeUntilReady() throws IOException {
        long deadline = System.currentTimeMillis() + READY_TIMEOUT_MS;
        while (System.currentTimeMillis() < deadline) {
            if (destroyed) return;
            if (!NodeRuntime.isAlive()) {
                throw new IOException("本地服务已停止（" + NodeRuntime.exitCode() + "）");
            }
            if (localServerReady()) {
                openSessionPage();
                return;
            }
            try {
                Thread.sleep(READY_POLL_MS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            }
        }
        throw new IOException("就绪检查超时");
    }

    private boolean localServerReady() {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(BuildConfig.LOCAL_ORIGIN + "/android/ready");
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(700);
            connection.setReadTimeout(1500);
            connection.setUseCaches(false);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("GET");
            if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) return false;
            try (InputStream input = connection.getInputStream()) {
                byte[] buffer = new byte[128];
                int read = input.read(buffer);
                if (read <= 0) return false;
                String body = new String(buffer, 0, read, StandardCharsets.US_ASCII)
                        .trim().toLowerCase(Locale.ROOT);
                String expected = sessionTokenDigest;
                return expected != null && body.equals(expected);
            }
        } catch (IOException error) {
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private void openSessionPage() {
        final String url = BuildConfig.LOCAL_ORIGIN + "/?androidSession=" + sessionToken;
        runOnUiThread(() -> {
            if (destroyed || webView == null) return;
            setStatus(R.string.launch_loading);
            webView.loadUrl(url);
        });
    }

    private void onRuntimeExit(int code) {
        if (destroyed) return;
        showError(getString(R.string.launch_error_runtime) + " (" + code + ")");
    }

    // ---------------------------------------------------------------- 界面搭建

    private View createContentView() {
        root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.launch_background));

        webView = createWebView();
        root.addView(webView, new FrameLayout.LayoutParams(MATCH, MATCH));

        launchOverlay = buildLaunchOverlay();
        root.addView(launchOverlay, new FrameLayout.LayoutParams(MATCH, MATCH));

        applyInsetsListener();
        return root;
    }

    private View buildLaunchOverlay() {
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER);
        panel.setBackgroundColor(getColor(R.color.launch_background));
        int padding = dp(28);
        panel.setPadding(padding, padding, padding, padding);

        titleView = new TextView(this);
        titleView.setText(R.string.launch_title);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f);
        titleView.setTextColor(getColor(R.color.launch_ink));
        titleView.setGravity(Gravity.CENTER);
        panel.addView(titleView, new LinearLayout.LayoutParams(WRAP, WRAP));

        progressView = new ProgressBar(this);
        LinearLayout.LayoutParams progressParams = new LinearLayout.LayoutParams(WRAP, WRAP);
        progressParams.topMargin = dp(22);
        panel.addView(progressView, progressParams);

        messageView = new TextView(this);
        messageView.setText(R.string.launch_preparing);
        messageView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        messageView.setTextColor(getColor(R.color.launch_muted));
        messageView.setGravity(Gravity.CENTER);
        messageView.setLineSpacing(dp(4), 1f);
        LinearLayout.LayoutParams messageParams = new LinearLayout.LayoutParams(WRAP, WRAP);
        messageParams.topMargin = dp(14);
        panel.addView(messageView, messageParams);

        retryButton = new Button(this);
        retryButton.setText(R.string.launch_retry);
        retryButton.setVisibility(View.GONE);
        retryButton.setOnClickListener(view -> retry());
        LinearLayout.LayoutParams retryParams = new LinearLayout.LayoutParams(WRAP, WRAP);
        retryParams.topMargin = dp(20);
        panel.addView(retryButton, retryParams);

        return panel;
    }

    private WebView createWebView() {
        WebView view = new WebView(this);
        view.setBackgroundColor(getColor(R.color.launch_background));
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(false);
        settings.setSaveFormData(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setGeolocationEnabled(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        view.setWebViewClient(new LocalWebViewClient());
        view.setWebChromeClient(new LocalChromeClient());
        view.setOverScrollMode(View.OVER_SCROLL_NEVER);
        return view;
    }

    private void retry() {
        if (bootstrapExecutor == null || bootstrapExecutor.isShutdown()) return;
        if (!sessionStarted) {
            bootstrap();
            return;
        }
        if (!NodeRuntime.isAlive()) {
            showError(getString(R.string.launch_error_runtime) + "\n" + getString(R.string.launch_restart_hint));
            return;
        }
        probeAsync();
    }

    private void setStatus(int messageRes) {
        runOnUiThread(() -> {
            if (destroyed) return;
            launchOverlay.animate().cancel();
            launchOverlay.setVisibility(View.VISIBLE);
            launchOverlay.setAlpha(1f);
            titleView.setText(R.string.launch_title);
            titleView.setTextColor(getColor(R.color.launch_ink));
            progressView.setVisibility(View.VISIBLE);
            messageView.setText(messageRes);
            messageView.setTextColor(getColor(R.color.launch_muted));
            retryButton.setVisibility(View.GONE);
        });
    }

    private void showError(String detail) {
        runOnUiThread(() -> {
            if (destroyed) return;
            pageLoaded = false;
            launchOverlay.animate().cancel();
            launchOverlay.setVisibility(View.VISIBLE);
            launchOverlay.setAlpha(1f);
            titleView.setText(R.string.launch_error_title);
            titleView.setTextColor(getColor(R.color.launch_accent));
            progressView.setVisibility(View.GONE);
            messageView.setText(detail + "\n" + getString(R.string.launch_restart_hint));
            messageView.setTextColor(getColor(R.color.launch_muted));
            retryButton.setVisibility(View.VISIBLE);
        });
    }

    private void hideLaunchOverlay() {
        runOnUiThread(() -> {
            if (destroyed) return;
            launchOverlay.animate().alpha(0f).setDuration(160).withEndAction(() -> {
                if (!destroyed) launchOverlay.setVisibility(View.GONE);
            });
        });
    }

    // ---------------------------------------------------------------- 网络状态

    /**
     * WebView 在切换 Wi‑Fi/蜂窝网络时不一定派发 JS online 事件，
     * 这里用 ConnectivityManager 补一条：只在离线→在线时向已加载的本机页面派发，
     * 其余 WebDAV 逻辑仍由共享页面代码处理。
     */
    private final ConnectivityManager.NetworkCallback networkCallback = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onAvailable(Network network) {
            markNetworkAvailable();
        }

        @Override
        public void onLost(Network network) {
            networkAvailable = false;
        }

        @Override
        public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
            if (capabilities != null && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                markNetworkAvailable();
            } else {
                networkAvailable = false;
            }
        }
    };

    private ConnectivityManager connectivity() {
        if (connectivityManager == null) {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        }
        return connectivityManager;
    }

    private boolean hasUsableNetwork() {
        ConnectivityManager manager = connectivity();
        if (manager == null) return false;
        Network network = manager.getActiveNetwork();
        if (network == null) return false;
        NetworkCapabilities capabilities = manager.getNetworkCapabilities(network);
        return capabilities != null && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    private void startNetworkMonitoring() {
        if (networkCallbackRegistered || destroyed) return;
        boolean wasAvailable = networkAvailable;
        boolean nowAvailable = hasUsableNetwork();
        networkAvailable = nowAvailable;
        if (nowAvailable && !wasAvailable) notifyPageOnline();

        ConnectivityManager manager = connectivity();
        if (manager == null) return;
        try {
            manager.registerDefaultNetworkCallback(networkCallback);
            networkCallbackRegistered = true;
        } catch (RuntimeException error) {
            // 缺少 ACCESS_NETWORK_STATE 或系统限制时静默降级，页面本身仍可用。
            Log.w(TAG, "网络状态回调注册失败：" + error.getClass().getSimpleName());
        }
    }

    private void stopNetworkMonitoring() {
        if (!networkCallbackRegistered) return;
        networkCallbackRegistered = false;
        ConnectivityManager manager = connectivity();
        if (manager == null) return;
        try {
            manager.unregisterNetworkCallback(networkCallback);
        } catch (IllegalArgumentException ignored) {
            // 已注销或进程正在退出。
        }
    }

    private void markNetworkAvailable() {
        if (networkAvailable) return;
        networkAvailable = true;
        notifyPageOnline();
    }

    /** 只对已加载的本机页面派发合成 online 事件。 */
    private void notifyPageOnline() {
        if (destroyed || !pageLoaded || !claimOnlineDispatch()) return;
        runOnUiThread(() -> {
            if (destroyed || webView == null || !pageLoaded) return;
            String current = webView.getUrl();
            if (current == null || !isLocal(Uri.parse(current))) return;
            webView.evaluateJavascript(ONLINE_EVENT_SCRIPT, null);
        });
    }

    private synchronized boolean claimOnlineDispatch() {
        long now = SystemClock.elapsedRealtime();
        if (now - lastOnlineDispatchMs < ONLINE_DISPATCH_DEBOUNCE_MS) return false;
        lastOnlineDispatchMs = now;
        return true;
    }

    // ---------------------------------------------------------------- 系统栏与返回

    /**
     * 边到边布局必须在 setContentView 之前设置；这里只碰 Window/decor 视图中
     * 一定存在的部分。InsetsController 在 decor 附加前不可用，见
     * {@link #applySystemBarAppearance()}。
     */
    private void configureEdgeToEdge() {
        Window window = getWindow();
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
        } else {
            int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            window.getDecorView().setSystemUiVisibility(flags);
        }
    }

    /**
     * 深色系统栏图标（页面是浅色纸面主题）。decor 尚未附加时 controller 为 null，
     * 推迟到下一帧重试，避免在 onCreate 早期触发 PhoneWindow NPE。
     */
    private void applySystemBarAppearance() {
        if (destroyed) return;
        View decor = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = decor.getWindowInsetsController();
            if (controller == null) {
                // decor 尚未附加：下一帧重试，最多数次，避免无限排队。
                if (appearanceAttempts++ < 3) decor.post(this::applySystemBarAppearance);
                return;
            }
            appearanceAttempts = 0;
            int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            controller.setSystemBarsAppearance(light, light);
        } else {
            int flags = decor.getSystemUiVisibility();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            decor.setSystemUiVisibility(flags);
        }
    }

    /** Android 15 强制边到边：用平台 insets 给内容留出系统栏与输入法空间。 */
    private void applyInsetsListener() {
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (fullscreenView != null) {
                view.setPadding(0, 0, 0, 0);
                return insets;
            }
            int left;
            int top;
            int right;
            int bottom;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                int safeArea = WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout();
                Insets bars = insets.getInsets(safeArea);
                Insets ime = insets.getInsets(WindowInsets.Type.ime());
                left = bars.left;
                top = bars.top;
                right = bars.right;
                bottom = Math.max(bars.bottom, ime.bottom);
                view.setPadding(left, top, right, bottom);
                return new WindowInsets.Builder(insets)
                        .setInsets(safeArea | WindowInsets.Type.ime(), Insets.NONE)
                        .setInsetsIgnoringVisibility(safeArea, Insets.NONE)
                        .setDisplayCutout(null)
                        .build();
            } else {
                left = insets.getSystemWindowInsetLeft();
                top = insets.getSystemWindowInsetTop();
                right = insets.getSystemWindowInsetRight();
                bottom = insets.getSystemWindowInsetBottom();
            }
            view.setPadding(left, top, right, bottom);
            return insets.consumeSystemWindowInsets();
        });
        root.requestApplyInsets();
    }

    private void setSystemBarsHidden(boolean hidden) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = getWindow().getDecorView().getWindowInsetsController();
            if (controller == null) return;
            if (hidden) {
                controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                controller.hide(WindowInsets.Type.systemBars());
            } else {
                controller.show(WindowInsets.Type.systemBars());
            }
        } else {
            int flags = getWindow().getDecorView().getSystemUiVisibility();
            if (hidden) {
                flags |= View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY;
            } else {
                flags &= ~(View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
            }
            getWindow().getDecorView().setSystemUiVisibility(flags);
        }
    }

    @Override
    public void onBackPressed() {
        if (fullscreenView != null) {
            if (fullscreenCallback != null) fullscreenCallback.onCustomViewHidden();
            exitFullscreen();
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    private void enterFullscreen(View view, WebChromeClient.CustomViewCallback callback) {
        if (fullscreenView != null) {
            callback.onCustomViewHidden();
            return;
        }
        fullscreenView = view;
        fullscreenCallback = callback;
        launchOverlay.setVisibility(View.GONE);
        root.addView(view, new FrameLayout.LayoutParams(MATCH, MATCH));
        root.setPadding(0, 0, 0, 0);
        setSystemBarsHidden(true);
    }

    private void exitFullscreen() {
        if (fullscreenView == null) return;
        root.removeView(fullscreenView);
        fullscreenView = null;
        fullscreenCallback = null;
        setSystemBarsHidden(false);
        root.requestApplyInsets();
    }

    // ---------------------------------------------------------------- WebView 行为

    private static boolean isLocal(Uri uri) {
        return "http".equals(uri.getScheme())
                && "127.0.0.1".equals(uri.getHost())
                && uri.getPort() == BuildConfig.LOCAL_PORT;
    }

    private void openExternally(Uri uri) {
        String scheme = uri.getScheme();
        if (!"http".equals(scheme) && !"https".equals(scheme)) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (ActivityNotFoundException | SecurityException error) {
            Toast.makeText(this, R.string.external_link_unavailable, Toast.LENGTH_SHORT).show();
        }
    }

    // ---------------------------------------------------------------- 系统媒体控制

    private void installMediaBridge(WebView view) {
        if (destroyed || view == null) return;
        String script = MEDIA_BRIDGE_SCRIPT.replace(MEDIA_BRIDGE_TOKEN_PLACEHOLDER, mediaBridgeToken);
        view.evaluateJavascript(script, null);
    }

    /**
     * 在 WebView 的请求线程解析页面快照。路径里的 JSON 已由注入脚本
     * encodeURIComponent，原生侧解码后仍按白名单取字段。
     */
    private void handleMediaBridge(String encodedPayload) {
        if (encodedPayload.isEmpty()) return;
        JSONObject snapshot;
        try {
            snapshot = new JSONObject(Uri.decode(encodedPayload));
        } catch (IllegalArgumentException | JSONException error) {
            return;
        }

        String state = snapshot.optString("playbackState", "none");
        if (!"playing".equals(state) && !"paused".equals(state) && !"none".equals(state)) return;
        String title = mediaText(snapshot, "title");
        String artist = mediaText(snapshot, "artist");
        long durationMs = Math.round(mediaNumber(snapshot, "duration") * 1000d);
        long positionMs = Math.round(mediaNumber(snapshot, "position") * 1000d);
        double rawRate = snapshot.optDouble("playbackRate", 1d);
        if (!Double.isFinite(rawRate) || rawRate <= 0d) rawRate = 1d;
        float rate = (float) Math.max(0.25d, Math.min(4d, rawRate));

        runOnUiThread(() -> applyMediaSnapshot(state, title, artist, durationMs, positionMs, rate));
    }

    /** 不带 CORS 许可的 403；预检、跨源 iframe 和伪造路径都拿不到可用响应。 */
    private static WebResourceResponse forbiddenMediaResponse() {
        return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden",
                java.util.Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    private static String mediaText(JSONObject snapshot, String key) {
        String value = snapshot.optString(key, "");
        if (value == null) return "";
        value = value.replace('\n', ' ').replace('\r', ' ').trim();
        return value.length() > 300 ? value.substring(0, 300) : value;
    }

    private static double mediaNumber(JSONObject snapshot, String key) {
        double value = snapshot.optDouble(key, 0d);
        if (!Double.isFinite(value) || value < 0d) return 0d;
        return Math.min(value, 86400d);
    }

    private void applyMediaSnapshot(String state, String title, String artist,
                                    long durationMs, long positionMs, float rate) {
        if (destroyed) return;
        if ("none".equals(state)) {
            MediaPlaybackService.stop(this);
            return;
        }
        if ("paused".equals(state) && !MediaPlaybackService.hasSession()) {
            // 从未播放过时不为一条暂停快照创建前台服务。
            return;
        }
        MediaPlaybackService.update(this, state, title, artist, durationMs, positionMs, rate);
    }

    @Override
    public void onMediaAction(String action, double seekTimeSeconds) {
        if (!"play".equals(action) && !"pause".equals(action) && !"seek".equals(action)
                && !"seek-forward".equals(action) && !"seek-backward".equals(action)) {
            return;
        }
        final String detail;
        try {
            JSONObject payload = new JSONObject().put("action", action);
            if ("seek".equals(action)) {
                double seconds = Double.isFinite(seekTimeSeconds)
                        ? Math.max(0d, Math.min(seekTimeSeconds, 86400d))
                        : 0d;
                payload.put("seekTime", seconds);
            }
            detail = payload.toString();
        } catch (JSONException error) {
            return;
        }
        runOnUiThread(() -> {
            if (destroyed || webView == null || !pageLoaded) return;
            String current = webView.getUrl();
            if (current == null || !isLocal(Uri.parse(current))) return;
            webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('ecoute:media-action',"
                    + "{detail:" + detail + "}));", null);
        });
    }

    private final class LocalWebViewClient extends WebViewClient {
        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            if (pageLoaded) {
                pageLoaded = false;
                MediaPlaybackService.stop(MainActivity.this);
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (isLocal(uri)) return false;
            boolean webScheme = "http".equals(uri.getScheme()) || "https".equals(uri.getScheme());
            if (!request.isForMainFrame()) {
                // iframe 内的 http(s) 导航（YouTube 播放器）保持可用，其余协议拦截。
                return !webScheme;
            }
            if (webScheme) openExternally(uri);
            return true;
        }

        @Override
        public void onPageCommitVisible(WebView view, String url) {
            // 页面开始可见时先装桥接脚本，避免第一次播放早于 onPageFinished。
            if (isLocal(Uri.parse(url))) installMediaBridge(view);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (!isLocal(Uri.parse(url))) return;
            installMediaBridge(view);
            if (pageLoaded) return;
            pageLoaded = true;
            hideLaunchOverlay();
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!isLocal(uri)) return null;
            String encodedPath = uri.getEncodedPath();
            if (encodedPath == null || !encodedPath.startsWith(MEDIA_BRIDGE_PATH)) return null;

            // 只接受页面脚本发出的 GET：桥接请求带自定义头，跨源 iframe 若照搬会先
            // 触发预检；预检、伪造路径和主框架导航都只得到无 CORS 头的 403。
            // 真正不可伪造的凭证是注入脚本里的每次进程随机令牌，跨源文档读不到它。
            if (uri.getUserInfo() != null || request.isForMainFrame()
                    || !"GET".equalsIgnoreCase(request.getMethod())) {
                return forbiddenMediaResponse();
            }
            String remainder = encodedPath.substring(MEDIA_BRIDGE_PATH.length());
            int separator = remainder.indexOf('/');
            if (separator <= 0 || !mediaBridgeToken.equals(remainder.substring(0, separator))) {
                return forbiddenMediaResponse();
            }
            handleMediaBridge(remainder.substring(separator + 1));
            return new WebResourceResponse("application/json", "utf-8",
                    new ByteArrayInputStream("{}".getBytes(StandardCharsets.UTF_8)));
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (!request.isForMainFrame()) return;
            showError(getString(R.string.launch_error_network) + " (" + error.getErrorCode() + ")");
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // 渲染进程崩溃时只重建 WebView，Node 运行时与页面数据都保留。
            Log.w(TAG, "WebView 渲染进程终止，重建视图");
            if (destroyed || root == null) return true;
            MediaPlaybackService.stop(MainActivity.this);
            root.removeView(view);
            view.destroy();
            pageLoaded = false;
            webView = createWebView();
            root.addView(webView, 0, new FrameLayout.LayoutParams(MATCH, MATCH));
            if (sessionStarted) {
                webView.loadUrl(BuildConfig.LOCAL_ORIGIN + "/?androidSession=" + sessionToken);
            }
            return true;
        }
    }

    private final class LocalChromeClient extends WebChromeClient {
        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                      android.os.Message resultMsg) {
            return false;
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                         FileChooserParams params) {
            if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
            fileChooserCallback = callback;

            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            List<String> types = new ArrayList<>();
            String[] accepted = params.getAcceptTypes();
            if (accepted != null) {
                for (String type : accepted) {
                    if (type == null) continue;
                    String trimmed = type.trim();
                    if (!trimmed.isEmpty() && trimmed.contains("/")) types.add(trimmed);
                }
            }
            if (types.size() == 1) {
                intent.setType(types.get(0));
            } else {
                intent.setType("*/*");
                if (!types.isEmpty()) {
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
                }
            }
            if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            }
            try {
                startActivityForResult(Intent.createChooser(intent, getString(R.string.pick_file)),
                        REQUEST_PICK_FILE);
                return true;
            } catch (ActivityNotFoundException error) {
                fileChooserCallback = null;
                callback.onReceiveValue(null);
                return false;
            }
        }

        @Override
        public void onShowCustomView(View view, CustomViewCallback callback) {
            enterFullscreen(view, callback);
        }

        @Override
        public void onHideCustomView() {
            exitFullscreen();
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            // 不申请麦克风/摄像头：Android 版没有本地转录。
            request.deny();
        }

        @Override
        public void onGeolocationPermissionsShowPrompt(String origin,
                                                       GeolocationPermissions.Callback callback) {
            callback.invoke(origin, false, false);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_PICK_FILE) return;
        ValueCallback<Uri[]> callback = fileChooserCallback;
        fileChooserCallback = null;
        if (callback != null) {
            callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
        }
    }

    // ---------------------------------------------------------------- 生命周期

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
        startNetworkMonitoring();
        // 后台期间回调未注册，可能已断网重连；回前台只要网络可用就补一条。
        // 冷启动时 pageLoaded 仍为 false，不会造成初始重复同步。
        if (networkAvailable) notifyPageOnline();
    }

    @Override
    protected void onPause() {
        stopNetworkMonitoring();
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        MediaPlaybackService.setListener(null);
        MediaPlaybackService.stop(this);
        stopNetworkMonitoring();
        if (bootstrapExecutor != null) bootstrapExecutor.shutdownNow();
        if (webView != null && root != null) {
            root.removeView(webView);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    // ---------------------------------------------------------------- 小工具

    private static void ensureDirectory(File directory) throws IOException {
        if (!directory.isDirectory() && !directory.mkdirs()) {
            throw new IOException("无法创建目录 " + directory.getName());
        }
    }

    private static String randomHex(int bytes) {
        byte[] material = new byte[bytes];
        new SecureRandom().nextBytes(material);
        return LibraryKey.hex(material);
    }

    private static String sha256Hex(String ascii) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return LibraryKey.hex(digest.digest(ascii.getBytes(StandardCharsets.US_ASCII)));
        } catch (Exception error) {
            throw new IllegalStateException("SHA-256 不可用");
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value,
                getResources().getDisplayMetrics()));
    }
}
