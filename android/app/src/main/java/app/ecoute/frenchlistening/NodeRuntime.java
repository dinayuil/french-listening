package app.ecoute.frenchlistening;

import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.io.File;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 进程内唯一的 Node.js 运行时。
 *
 * <p>node::Start 会独占调用线程并运行事件循环，因此整个进程只能启动一次；
 * 第二次调用直接失败，由调用方展示「请重新打开应用」。</p>
 */
final class NodeRuntime {
    private static final String TAG = "EcouteNode";
    private static final long STACK_BYTES = 16L * 1024L * 1024L;

    private static final AtomicBoolean CLAIMED = new AtomicBoolean(false);
    private static volatile Thread thread;
    private static volatile int exitCode = Integer.MIN_VALUE;

    interface ExitListener {
        void onExit(int code);
    }

    static {
        System.loadLibrary("nodejni");
    }

    private NodeRuntime() {
    }

    private static native int nativeStart(String entryPath, String dataDirectory, String tokenHex, String keyHex);

    static boolean launch(File runtimeDir, File dataDir, String tokenHex, String keyHex, ExitListener listener) {
        if (!CLAIMED.compareAndSet(false, true)) return false;
        File entry = new File(runtimeDir, "mobile/host.mjs");
        Thread worker = new Thread(null, () -> {
            int code;
            try {
                code = nativeStart(entry.getAbsolutePath(), dataDir.getAbsolutePath(), tokenHex, keyHex);
            } catch (Throwable error) {
                // 不打印 token/密钥，只记录异常类型。
                Log.e(TAG, "原生运行时异常终止：" + error.getClass().getSimpleName());
                code = -1;
            }
            exitCode = code;
            final int finalCode = code;
            Log.i(TAG, "Node 运行时退出，代码 " + finalCode);
            if (listener != null) {
                new Handler(Looper.getMainLooper()).post(() -> listener.onExit(finalCode));
            }
        }, "ecoute-node", STACK_BYTES);
        worker.setDaemon(false);
        thread = worker;
        worker.start();
        Log.i(TAG, "Node 运行时已启动：" + entry.getName());
        return true;
    }

    static boolean isAlive() {
        Thread current = thread;
        return current != null && current.isAlive();
    }

    static int exitCode() {
        return exitCode;
    }
}
