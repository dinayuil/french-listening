package app.ecoute.frenchlistening;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * 把 APK 内的 assets/app 树整棵复制到内部存储的版本目录，
 * 保持相对路径（mobile/host.mjs、public/index.html …）。
 */
final class AppAssets {
    private static final String ASSET_ROOT = "app";
    private static final String MARKER = ".complete";

    private AppAssets() {
    }

    /**
     * 运行时目录按 versionCode + versionName + 安装时间区分：同版本号的新构建
     * （versionCode 递增或本地 debug 重装）也会重新解包，不会继续使用旧 JS。
     */
    static String runtimeStamp(Context context) {
        String name = BuildConfig.VERSION_NAME == null
                ? "0"
                : BuildConfig.VERSION_NAME.replaceAll("[^0-9A-Za-z._-]", "_");
        long updated = 0L;
        try {
            PackageInfo info = context.getPackageManager()
                    .getPackageInfo(context.getPackageName(), 0);
            updated = info.lastUpdateTime;
        } catch (PackageManager.NameNotFoundException ignored) {
            // 退回纯版本号仍然可用。
        }
        return BuildConfig.VERSION_CODE + "-" + name + "-" + updated;
    }

    static File ensureRuntime(Context context) throws IOException {
        String stamp = runtimeStamp(context);
        File base = new File(context.getFilesDir(), "runtime");
        File target = new File(base, stamp);
        File marker = new File(target, MARKER);
        if (marker.isFile()) return target;

        if (!target.isDirectory() && !target.mkdirs()) {
            throw new IOException("无法创建运行时目录 " + target);
        }
        copyTree(context.getAssets(), ASSET_ROOT, target);
        try (OutputStream markerStream = new FileOutputStream(marker)) {
            markerStream.write(("ecoute " + stamp).getBytes("UTF-8"));
        }

        // 只在新的运行时目录完整后再清理旧目录，避免中断后没有可用运行时。
        File[] stale = base.listFiles();
        if (stale != null) {
            for (File entry : stale) {
                if (entry.isDirectory() && !entry.getName().equals(stamp)) deleteTree(entry);
            }
        }
        return target;
    }

    private static void copyTree(AssetManager assets, String assetPath, File destination) throws IOException {
        String[] children = assets.list(assetPath);
        if (children == null || children.length == 0) {
            copyFile(assets, assetPath, destination);
            return;
        }
        for (String child : children) {
            String nextAsset = assetPath + "/" + child;
            File next = new File(destination, child);
            String[] grandChildren = assets.list(nextAsset);
            if (grandChildren != null && grandChildren.length > 0) {
                if (!next.isDirectory() && !next.mkdirs()) {
                    throw new IOException("无法创建目录 " + next);
                }
                copyTree(assets, nextAsset, next);
            } else {
                copyFile(assets, nextAsset, next);
            }
        }
    }

    private static void copyFile(AssetManager assets, String assetPath, File destination) throws IOException {
        File parent = destination.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            throw new IOException("无法创建目录 " + parent);
        }
        byte[] buffer = new byte[64 * 1024];
        try (InputStream input = assets.open(assetPath);
             OutputStream output = new FileOutputStream(destination)) {
            int read;
            while ((read = input.read(buffer)) > 0) {
                output.write(buffer, 0, read);
            }
        }
    }

    private static void deleteTree(File target) {
        File[] children = target.listFiles();
        if (children != null) {
            for (File child : children) deleteTree(child);
        }
        // 清理失败不影响本次启动。
        target.delete();
    }
}
